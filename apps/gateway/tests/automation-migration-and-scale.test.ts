import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAutomationSessionKey, type Session, type SessionDeleteArgs } from '@keiko/protocol'
import { PiConversationStore } from '@keiko/pi-runtime'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import type { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import type { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'

const globalMigrations = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL('../drizzle/global/', import.meta.url)),
})
const dbs: Database.Database[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

describe('Automation DB migrations and 30-day long-session scale', () => {
  it('initializes fresh global DB to user_version 8 while keeping agent DB unchanged at user_version 7', () => {
    const globalDb = new Database(':memory:')
    const agentDb = new Database(':memory:')
    dbs.push(globalDb, agentDb)

    migrateStorage(globalDb, 'global')
    migrateStorage(agentDb, 'agent')

    expect(globalDb.pragma('user_version', { simple: true })).toBe(8)
    expect(agentDb.pragma('user_version', { simple: true })).toBe(7)
    expect(globalDb.pragma('foreign_key_check')).toEqual([])
    expect(globalDb.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])

    const tables = (globalDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((row) => row.name)
    expect(tables).toContain('automations')
    expect(tables).toContain('automation_logs')

    const agentTables = (agentDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((row) => row.name)
    expect(agentTables).not.toContain('automation_session_bindings')
    expect(agentTables).not.toContain('automation_run_bindings')
  })

  it('upgrades an existing 0006 global DB to 0007 preserving all existing projects, users, and channel_accounts', () => {
    const db = new Database(':memory:')
    dbs.push(db)

    // 先手动应用 0000–0006（模拟存量 0006 库，与运行时迁移表 DDL 完全一致）
    db.exec(`CREATE TABLE __drizzle_migrations (
  id INTEGER PRIMARY KEY NOT NULL,
  hash TEXT NOT NULL,
  created_at NUMERIC NOT NULL
)`)
    const priorMigrations = globalMigrations.slice(0, 7)
    expect(priorMigrations).toHaveLength(7)
    for (const [index, migration] of priorMigrations.entries()) {
      for (const sql of migration.sql) db.exec(sql)
      db.prepare('INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)').run(index + 1, migration.hash, migration.folderMillis)
    }
    db.pragma('user_version = 7')

    // 写入存量业务数据
    db.prepare(`INSERT INTO projects (id, name, directory, additional_directories, created_at, updated_at, version)
      VALUES ('prj_legacy', '存量项目', '/tmp/legacy', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`).run()
    db.prepare(`INSERT INTO channel_accounts (channel_type, account_id, status, created_at)
      VALUES ('wecom', 'acct_1', 'active', '2026-01-01T00:00:00.000Z')`).run()

    // 执行升级迁移至 0007
    migrateStorage(db, 'global')
    expect(db.pragma('user_version', { simple: true })).toBe(8)
    expect(db.pragma('foreign_key_check')).toEqual([])

    const project = db.prepare('SELECT id, name FROM projects WHERE id = ?').get('prj_legacy') as { id: string; name: string } | undefined
    const account = db.prepare('SELECT account_id, status FROM channel_accounts WHERE account_id = ?').get('acct_1') as { account_id: string; status: string } | undefined
    expect(project).toEqual({ id: 'prj_legacy', name: '存量项目' })
    expect(account).toEqual({ account_id: 'acct_1', status: 'active' })
  })

  it('supports indexed anchorRunId & after paging and O(run) getMessagesByRun on a 43,200-run (30-day 1/min) session', async () => {
    const globalDb = new Database(':memory:')
    const agentDb = new Database(':memory:')
    dbs.push(globalDb, agentDb)
    migrateStorage(globalDb, 'global')
    migrateStorage(agentDb, 'agent')
    agentDb.pragma('foreign_keys = ON')

    const sessionId = 'sess_scale_43200'
    const sessionKey = buildAutomationSessionKey('main', 'auto_scale')
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z')
    agentDb.prepare(`INSERT INTO sessions (id, session_key, agent_id, created_at, status, mode, title, version)
      VALUES (?, ?, 'main', ?, 'active', 'normal', '每分钟巡检', 1)`).run(sessionId, sessionKey, new Date(baseMs).toISOString())

    // 批量插入 43,200 条合成 Run（相当于每分钟执行持续 30 天）
    const totalRuns = 43_200
    const insertRun = agentDb.prepare(
      `INSERT INTO runs (id, session_id, status, created_at, updated_at, result_code) VALUES (?, ?, 'completed', ?, ?, 'OK')`,
    )

    const targetIndex = 21_600 // 正中位置（第 15 天）
    const targetRunId = `run_${String(targetIndex).padStart(5, '0')}`
    const runIdAt = (index: number) => `run_${String(index).padStart(5, '0')}`

    agentDb.transaction(() => {
      for (let i = 0; i < totalRuns; i++) {
        if ((i >= targetIndex - 15 && i <= targetIndex + 35) || i === totalRuns - 1) continue
        const ts = new Date(baseMs + i * 60_000).toISOString()
        insertRun.run(runIdAt(i), sessionId, ts, ts)
      }
    })()

    const globalStore = {
      getDatabase: () => globalDb,
      getProject: async () => null,
    } as unknown as SqliteGlobalStore
    const manager = {
      listDatabases: () => [{ agentId: 'main' }],
      getDatabase: () => agentDb,
      assertAvailable: () => undefined,
      isOpen: () => true,
      isBlocked: () => false,
    } as unknown as AgentStoreManager
    const entries = new SqliteConversationEntries(manager, () => undefined)
    const content = new PiConversationStore(entries)
    const facade = new StorageFacade(globalStore, manager, new StorageCoordinator(), () => false, undefined, () => false, content)
    const deletions = new Map<string, SessionDeleteArgs>()
    facade.installSessionDeletions({
      find: (id) => deletions.get(id) ?? null,
      list: () => [],
      prepare: (session: Session) => { throw new Error(`unexpected delete ${session.id}`) },
      discard: () => undefined,
      schedule: () => undefined,
    })

    // 用真实存储事务写入锚点及下一页附近 51 个以及最末 1 个完整 Run（包含 run.created、pi.message 与 message.committed）
    const fullRunIndices = [
      ...Array.from({ length: 51 }, (_, idx) => targetIndex - 15 + idx),
      totalRuns - 1,
    ]
    for (const i of fullRunIndices) {
      const rid = runIdAt(i)
      const ts = new Date(baseMs + i * 60_000).toISOString()
      const execution = {
        version: 1 as const,
        baseSessionKey: sessionKey,
        runtimeKey: sessionKey,
        origin: { kind: 'automation' as const, automationId: 'auto_scale', triggerId: `alog_${i}`, source: 'schedule' as const },
      }
      await facade.createRunAtomic({
        run: {
          id: rid,
          sessionId,
          agentId: 'main',
          status: 'completed',
          input: `轮次 #${i} 巡检指令`,
          execution,
          modelTurns: 1,
          createdAt: ts,
          updatedAt: ts,
          result: `ok-${i}`,
          errorReason: null,
        },
        config: {
          agentId: 'main',
          modelId: 'openai/gpt-5',
          modelConfigFingerprint: 'fp',
          systemPrompt: '',
          accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
          workingDirectory: { path: null, workDirectory: null },
          resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
          toolVersions: {},
          execution,
          limits: { maxModelTurns: 0, toolTimeoutMs: 30_000, approvalTimeoutMs: 60_000 },
        },
        userMessage: {
          id: `mu_${i}`,
          sessionId,
          runId: rid,
          recordId: '0',
          role: 'user',
          content: `轮次 #${i} 巡检指令`,
          createdAt: ts,
        },
        createdEvent: {
          runId: rid,
          seq: 1,
          type: 'run.created',
          timestamp: ts,
          data: {
            runId: rid,
            sessionId,
            automation: { automationId: 'auto_scale', triggerId: `alog_${i}`, source: 'schedule' },
          },
        },
      })
    }

    // 1. 定位第 21,600 轮窗口（应使用 idx_runs_session_created 索引快速定位）
    const anchorStart = performance.now()
    const anchored = await facade.getConversationSnapshot(sessionId, undefined, 20, { anchorRunId: targetRunId })
    const anchorElapsedMs = performance.now() - anchorStart

    expect(anchored).not.toBeNull()
    expect(anchored!.runs.some((entry) => entry.run.id === targetRunId)).toBe(true)
    expect(anchored!.isLatestPage).toBe(false)
    expect(anchored!.nextCursor).not.toBeNull()
    expect(anchored!.prevCursor).not.toBeNull()
    expect(anchorElapsedMs).toBeLessThan(500)

    // 2. 向更新方向翻页（after = prevCursor）应紧接锚点窗口之后且不重叠
    const newerPage = await facade.getConversationSnapshot(sessionId, undefined, 20, { after: anchored!.prevCursor! })
    expect(newerPage).not.toBeNull()
    expect(newerPage!.runs).toHaveLength(20)
    expect(newerPage!.runs[0]!.run.createdAt > anchored!.runs.at(-1)!.run.createdAt).toBe(true)

    // 3. 按单 Run 读取消息只返回目标 Run 的消息，避免全会话 43,200 轮扫描
    const runMsgStart = performance.now()
    const runMessages = await facade.getMessagesByRun(targetRunId)
    const runMsgElapsedMs = performance.now() - runMsgStart
    expect(runMessages).toHaveLength(1)
    expect(runMessages[0]!.runId).toBe(targetRunId)
    expect(runMessages[0]!.content).toBe(`轮次 #${targetIndex} 巡检指令`)
    expect(runMsgElapsedMs).toBeLessThan(100)
  })
})
