import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildChannelSessionKey,
  buildKeikoSessionKey,
  DEFAULT_AGENT_LIMITS,
  classifyInput,
  parseSessionKey,
  type Approval,
  type Message,
  type Run,
  type RunEvent,
  type RunExecutionConfig,
  type Session,
  type SessionDeleteArgs,
} from '@keiko/protocol'
import { PiConversationStore } from '@keiko/pi-runtime'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { SqliteConversationEntries } from '../src/infrastructure/database/sqlite-conversation-entries.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'
import type { SqliteGlobalStore } from '../src/infrastructure/database/sqlite-global-store.js'
import type { AgentStoreManager } from '../src/infrastructure/database/agent-store-manager.js'

const agentMigrations = readMigrationFiles({
  migrationsFolder: fileURLToPath(new URL('../drizzle/agent/', import.meta.url)),
})
const dbs: Database.Database[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function buildConfig(session: Session): RunExecutionConfig {
  const isLocal = parseSessionKey(session.sessionKey).kind === 'local'
  const execution = {
    version: 1 as const,
    baseSessionKey: session.sessionKey,
    runtimeKey: session.sessionKey,
    origin: isLocal ? { kind: 'local' as const } : { kind: 'web' as const, operatorId: 'admin' },
  }
  return {
    agentId: session.agentId,
    modelId: 'openai/gpt-5',
    modelConfigFingerprint: 'fp-perf',
    systemPrompt: '',
    accessPolicy: { mode: 'auto' },
    workingDirectory: {
      workDirectory: null,
      resolvedPath: '/agent',
      canonicalPath: '/agent',
      source: 'agent',
    },
    resourceAccess: { mode: 'auto', allowedRoots: ['/agent'] },
    toolVersions: {},
    execution,
    limits: DEFAULT_AGENT_LIMITS,
  } as unknown as RunExecutionConfig
}

function createMemoryStoreFixture() {
  const globalDb = new Database(':memory:')
  const agentDb = new Database(':memory:')
  dbs.push(globalDb, agentDb)
  migrateStorage(globalDb, 'global')
  migrateStorage(agentDb, 'agent')
  agentDb.pragma('foreign_keys = ON')

  const globalStore = {
    getDatabase: () => globalDb,
    getProject: async () => null,
  } as unknown as SqliteGlobalStore
  const manager = {
    listDatabases: () => [{ agentId: 'main' }],
    getDatabase: (agentId: string) => {
      if (agentId !== 'main') throw new Error(`Unknown agent: ${agentId}`)
      return agentDb
    },
    assertAvailable: (agentId: string) => {
      if (agentId !== 'main') throw new Error(`Unknown agent: ${agentId}`)
    },
    isOpen: (agentId: string) => agentId === 'main',
    isBlocked: () => false,
  } as unknown as AgentStoreManager

  const facadeRef: { current?: StorageFacade } = {}
  const entries = new SqliteConversationEntries(manager, (agentId, notice) => {
    facadeRef.current?.notifyEventsCommitted(agentId, notice)
  })
  const content = new PiConversationStore(entries)
  const facade = new StorageFacade(
    globalStore,
    manager,
    new StorageCoordinator(),
    () => false,
    undefined,
    () => false,
    content,
  )
  facadeRef.current = facade
  const deletions = new Map<string, SessionDeleteArgs>()
  facade.installSessionDeletions({
    find: (id) => deletions.get(id) ?? null,
    list: (agentId) => [...deletions.values()].filter((item) => item.agentId === agentId),
    prepare: (session, source, now) => {
      const args = {
        operationId: `del-${session.id}`,
        sessionId: session.id,
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        session: { sessionKey: session.sessionKey, createdAt: session.createdAt },
        creationKeyHashes: [],
        source,
        deletedAt: now,
      } as unknown as SessionDeleteArgs
      deletions.set(session.id, args)
      return args
    },
    assertCreationKeyUnused: () => undefined,
  })
  facade.installChannelRunAdmission(async () => undefined)

  return { agentDb, facade, content }
}

async function commitNativeAssistantToolCall(params: {
  content: PiConversationStore
  facade: StorageFacade
  session: Session
  run: Run
  messageId: string
  toolCallId: string
  name: string
  args: Record<string, unknown>
  timestamp: string
}) {
  const manager = await params.content.open(params.session, '/agent', params.run.id)
  try {
    manager.appendMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: params.toolCallId, name: params.name, arguments: params.args }],
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: Date.parse(params.timestamp),
    })
    await params.facade.saveMessageAtomic(
      {
        id: params.messageId,
        sessionId: params.session.id,
        runId: params.run.id,
        role: 'assistant',
        content: '',
        toolCalls: [{ toolCallId: params.toolCallId, name: params.name, arguments: JSON.stringify(params.args) }],
        createdAt: params.timestamp,
      },
      { runId: params.run.id, seq: 0, type: 'message.committed', timestamp: params.timestamp, data: { messageId: params.messageId } },
      { requireNative: true },
    )
  } finally {
    params.content.detach(params.session.id)
  }
}

async function createTestSession(facade: StorageFacade, id: string, sessionKey?: string): Promise<Session> {
  return facade.createSession({
    id,
    sessionKey: sessionKey ?? buildKeikoSessionKey('main', `route-${id}`),
    agentId: 'main',
    projectId: null,
    workDirectory: null,
    modelId: null,
    thinkingLevel: null,
    title: null,
    mode: 'normal',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    permissionMode: null,
    revision: '1',
  })
}

async function createRun(
  facade: StorageFacade,
  session: Session,
  runId: string,
  createdAt: string,
  input: string,
  agentDb?: Database.Database,
  commandSpans?: Run['commandSpans'],
): Promise<Run> {
  const config = { ...buildConfig(session), sessionMode: classifyInput(input, commandSpans).plan ? 'plan' as const : session.mode }
  const isWebOnChannel = config.execution.origin.kind === 'web'
  let inputRef: string | undefined
  let inputRevision: number | undefined
  if (isWebOnChannel) {
    const inputs = new SqliteSessionInputs(agentDb!)
    const claimed = agentDb!.transaction(() => {
      const id = inputs.enqueue(session.id, { input, commandSpans }, `key-${runId}`, 20, createdAt, {
        origin: config.execution.origin as { kind: 'web'; operatorId: string },
        assertTarget: () => undefined,
      })
      inputs.claim(id, 1)
      return { id, revision: inputs.get(id, session.id).record.revision }
    })()
    inputRef = claimed.id
    inputRevision = claimed.revision
  }
  const run: Run = {
    id: runId,
    sessionId: session.id,
    agentId: session.agentId,
    input, commandSpans,
    status: 'running',
    modelTurns: 0,
    execution: config.execution,
    createdAt,
    updatedAt: createdAt,
    result: null,
    errorReason: null,
  }
  const userMessage: Message = {
    id: `msg-u-${runId}`,
    sessionId: session.id,
    runId,
    role: 'user',
    content: input, commandSpans, recordId: '0',
    createdAt,
  }
  const createdEvent: RunEvent = {
    runId,
    seq: 1,
    type: 'run.created',
    timestamp: createdAt,
    data: inputRef ? { runId, sessionId: session.id, inputRef } : { runId, sessionId: session.id },
  }
  return facade.createRunAtomic({ run, config, userMessage, createdEvent, inputRevision })
}

describe('Agent 库查询索引迁移与长会话存储优化', () => {
  it('Agent 库从 v6 升级到 v7 保留既有数据，且历史分页与上下文读取命中新索引', () => {
    const db = new Database(':memory:')
    dbs.push(db)
    db.pragma('foreign_keys = OFF')
    db.transaction(() => {
      db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC NOT NULL)')
      agentMigrations.slice(0, 6).forEach((migration, index) => {
        for (const sql of migration.sql) if (sql.trim()) db.exec(sql)
        db.prepare('INSERT INTO __drizzle_migrations VALUES (?, ?, ?)').run(index + 1, migration.hash, migration.folderMillis)
      })
      db.pragma('user_version = 6')
    })()

    const now = '2026-01-01T00:00:00.000Z'
    db.prepare("INSERT INTO sessions (id, session_key, agent_id, created_at) VALUES ('sess-idx', 'agent:main:keiko:desktop:local:idx', 'main', ?)").run(now)
    db.prepare("INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES ('run-1', 'sess-idx', 'completed', ?, ?)").run(now, now)
    db.prepare("INSERT INTO run_events (session_id, run_id, seq, type, entry_id, timestamp, data) VALUES ('sess-idx', 'run-1', NULL, 'pi.message', 'entry-1', ?, '{}')").run(now)
    db.prepare("INSERT INTO run_events (session_id, run_id, seq, type, entry_id, timestamp, data) VALUES ('sess-idx', 'run-1', 1, 'model.text_delta', NULL, ?, '{\"delta\":\"hi\"}')").run(now)

    migrateStorage(db, 'agent')
    expect(db.pragma('user_version', { simple: true })).toBe(agentMigrations.length)
    expect(db.pragma('foreign_key_check')).toEqual([])

    const runsPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM runs WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT 20')
      .all('sess-idx') as { detail: string }[]
    expect(runsPlan.some((row) => row.detail.includes('idx_runs_session_created'))).toBe(true)

    const entriesPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id, entry_id FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL ORDER BY id ASC')
      .all('sess-idx') as { detail: string }[]
    expect(entriesPlan.some((row) => row.detail.includes('idx_run_events_pi_entries'))).toBe(true)

    const entryIds = db
      .prepare('SELECT entry_id FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL ORDER BY id ASC')
      .pluck()
      .all('sess-idx')
    expect(entryIds).toEqual(['entry-1'])
  })

  it('getSessionMessageIndex 增量水位缓存支持追加更新、编辑重开失效与删除会话失效', async () => {
    const { facade } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-msg-index')
    const run1 = await createRun(facade, session, 'run-1', '2026-01-01T00:01:00.000Z', 'first')

    // 写入包含 tool_1 的助手消息并验证冷读与热读一致
    await facade.saveMessageAtomic(
      {
        id: 'msg-a1',
        sessionId: session.id,
        runId: run1.id,
        role: 'assistant',
        content: 'calling read',
        toolCalls: [{ toolCallId: 'tc-1', name: 'read', arguments: '{}' }],
        createdAt: '2026-01-01T00:01:01.000Z',
      },
      { runId: run1.id, seq: 0, type: 'message.committed', timestamp: '2026-01-01T00:01:01.000Z', data: { messageId: 'msg-a1' } },
    )

    const first = await facade.getSessionMessageIndex(session.id)
    expect(first.toolNames).toEqual(['read'])
    expect(BigInt(first.latestRecordId)).toBeGreaterThan(0n)

    // 热读命中缓存返回一致结果
    const cachedHit = await facade.getSessionMessageIndex(session.id)
    expect(cachedHit).toEqual(first)

    // 追加 tool_2，验证增量扫描把新工具加入缓存而不漏掉旧工具
    await facade.saveMessageAtomic(
      {
        id: 'msg-a2',
        sessionId: session.id,
        runId: run1.id,
        role: 'assistant',
        content: 'calling bash',
        toolCalls: [{ toolCallId: 'tc-2', name: 'bash', arguments: '{}' }],
        createdAt: '2026-01-01T00:01:02.000Z',
      },
      { runId: run1.id, seq: 0, type: 'message.committed', timestamp: '2026-01-01T00:01:02.000Z', data: { messageId: 'msg-a2' } },
    )

    const second = await facade.getSessionMessageIndex(session.id)
    expect(second.toolNames).toEqual(['read', 'bash'])
    expect(BigInt(second.latestRecordId)).toBeGreaterThan(BigInt(first.latestRecordId))

    // 结束 Run 后通过 edit 重开，旧提交消息被清除，缓存必须失效并清除 tc-1 / tc-2
    await facade.transitionRunStatus({
      runId: run1.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run1.id, seq: 0, type: 'run.completed', timestamp: '2026-01-01T00:01:03.000Z', data: { output: 'done' } },
    })
    await facade.reopenRunAtomic({
      runId: run1.id,
      input: { kind: 'edit', input: 'edited prompt', idempotencyKey: 'idem-edit-1' },
      config: buildConfig(session),
    })

    const afterEdit = await facade.getSessionMessageIndex(session.id)
    expect(afterEdit.toolNames).toEqual([])

    // 完成并删除会话后，索引清空且不残留旧缓存
    await facade.transitionRunStatus({
      runId: run1.id,
      fromStatuses: ['pending', 'running'],
      toStatus: 'completed',
      event: { runId: run1.id, seq: 0, type: 'run.completed', timestamp: '2026-01-01T00:01:05.000Z', data: { output: 'ok' } },
    })
    await facade.deleteSession(session.id)
    const afterDelete = await facade.getSessionMessageIndex(session.id)
    expect(afterDelete.toolNames).toEqual([])
  })

  it('方案实施与模式同事务受理，刷新后没有初始用户提交，仍能继续但不能整轮编辑', async () => {
    const { agentDb, facade, content } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-plan-implementation')
    const planImplementation = { planId: 'plan_abcdef01-1234-4567-8abc-0123456789ab', revision: 'c'.repeat(64) }
    const config = { ...buildConfig(session), sessionMode: 'normal' as const }
    const runId = 'run_implement'
    const createdAt = '2026-02-01T00:00:00.000Z'
    const run: Run = {
      id: runId,
      sessionId: session.id,
      agentId: session.agentId,
      input: '', planImplementation,
      status: 'running',
      modelTurns: 0,
      execution: config.execution,
      createdAt,
      updatedAt: createdAt,
      result: null,
      errorReason: null,
    }
    const createdEvent: RunEvent = { runId, seq: 1, type: 'run.created', timestamp: createdAt,
      data: { runId, sessionId: session.id, planImplementation } }
    const create = () => facade.createRunAtomic({ run, config, createdEvent })
    const prior = await createRun(facade, session, 'run-plan', session.createdAt, '/plan')
    const before = await facade.getSession(session.id)
    await expect(create()).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' })
    expect(await facade.getSession(session.id)).toMatchObject({ mode: 'plan', revision: before!.revision })
    await facade.transitionRunStatus({ runId: prior.id, fromStatuses: ['running'], toStatus: 'completed',
      event: { runId: prior.id, seq: 0, type: 'run.completed', timestamp: prior.createdAt, data: { result: 'ok' } } })
    const baseline = await facade.captureHistoryBaseline(session.agentId)
    await expect(facade.createRunAtomic({ run, config, createdEvent: { ...createdEvent,
      data: { runId, sessionId: 'other-session', planImplementation } } }))
      .rejects.toMatchObject({ code: 'STORAGE_CONSISTENCY_ERROR' })
    expect(await facade.getSession(session.id)).toMatchObject({ mode: 'plan', revision: before!.revision })
    expect(await facade.getRun(run.id)).toBeNull()
    await create()
    expect(await facade.getSession(session.id)).toMatchObject({ mode: 'normal', title: null, revision: String(Number(before!.revision) + 1) })
    expect(await facade.getRun(run.id)).toMatchObject({ input: '', planImplementation })
    expect((await facade.getConversationSnapshot(session.id))?.runs.at(-1)).toMatchObject({ run: { input: '', planImplementation }, messages: [] })
    expect((await facade.getSessionEvents(session.id)).filter((event) => event.runId === run.id)).toEqual([
      expect.objectContaining({ type: 'run.created', data: expect.objectContaining({ planImplementation }) }),
    ])
    const manager = await content.open(session, '/agent', runId)
    try {
      manager.appendCustomEntry('keiko.run', { runId })
      manager.appendMessage({ role: 'user', content: '仅供模型的实施提示', timestamp: Date.parse(createdAt) })
      await facade.appendEvent({ runId, seq: 0, type: 'model.request_started', timestamp: createdAt,
        data: { modelAttemptId: 'attempt-implementation', turn: 1 } })
    } finally { content.detach(session.id) }
    expect(agentDb.prepare("SELECT 1 FROM run_events WHERE run_id = ? AND type = 'pi.message'").get(runId)).toBeTruthy()
    expect(await facade.getMessagesByRun(run.id)).toEqual([])
    await facade.transitionRunStatus({ runId, fromStatuses: ['running'], toStatus: 'cancelled',
      event: { runId, seq: 0, type: 'run.cancelled', timestamp: createdAt, data: { reason: 'USER_CANCELLED' } } })
    expect(await facade.historyNewUsers({ agentId: session.agentId, after: baseline.sessions, excludedRunIds: [], limit: 8 })).toEqual([])
    await expect(facade.reopenRunAtomic({ runId, config, input: { kind: 'edit', input: '覆盖', idempotencyKey: 'edit-1' } }))
      .rejects.toMatchObject({ code: 'MESSAGE_EDIT_CONFLICT' })
    await expect(facade.reopenRunAtomic({ runId, config, input: { kind: 'continue', idempotencyKey: 'continue-1' } }))
      .resolves.toMatchObject({ changed: true, run: { id: run.id, input: '', planImplementation } })
    expect(await facade.getMessagesByRun(run.id)).toEqual([])
  })

  it('从同一原文记录投影行内标签，支持位置编辑与清除', async () => {
    const { facade } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-inline')
    const input = '  排查 /plan登录 /skill:a\n  日志 /plan  '
    const commandSpans = [{ start: 5, end: 10 }, { start: 13, end: 21 }]
    const run = await createRun(facade, session, 'run-inline', '2026-01-01T00:01:00.000Z', input, undefined, commandSpans)
    expect(await facade.getSession(session.id)).toMatchObject({ mode: 'plan' })
    expect(await facade.getRun(run.id)).toMatchObject({ input, commandSpans })
    const user = { role: 'user', content: input, commandSpans }
    expect(await facade.getMessagesBySession(session.id)).toMatchObject([user])
    expect((await facade.getConversationSnapshot(session.id))?.runs).toMatchObject([{ run: { input, commandSpans }, messages: [user] }])
    expect(await facade.getSessionEvents(session.id)).toEqual(expect.arrayContaining([expect.objectContaining({
      type: 'message.committed', data: expect.objectContaining({ message: expect.objectContaining(user) }),
    })]))
    await facade.transitionRunStatus({ runId: run.id, fromStatuses: ['running'], toStatus: 'completed',
      event: { runId: run.id, seq: 0, type: 'run.completed', timestamp: run.createdAt, data: { result: 'done' } } })
    const edit = (input: string, commandSpans?: Run['commandSpans']) => facade.reopenRunAtomic({ runId: run.id,
      input: { kind: 'edit', input, commandSpans, idempotencyKey: 'edit-inline' }, config: buildConfig(session),
    })
    await expect(edit('旧客户端修改正文')).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    expect(await facade.getRun(run.id)).toMatchObject({ input, commandSpans, status: 'completed' })
    await edit(input, [])
    const [message] = await facade.getMessagesBySession(session.id)
    expect(message).toMatchObject({ content: input })
    expect(message?.commandSpans).toBeUndefined()
    await expect(edit(input, commandSpans)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
  })

  it('getConversationSnapshot 批量查询完整返回多轮消息、工具、审批、渠道回复与分页游标', async () => {
    const { agentDb, facade, content } = createMemoryStoreFixture()
    const channelSessionKey = buildChannelSessionKey({
      agentId: 'main',
      channel: 'wecom',
      accountId: 'acc-1',
      peer: { kind: 'direct', id: 'peer-1' },
      dmScope: 'per-account-channel-peer',
    })
    const session = await createTestSession(facade, 'sess-batch-snap', channelSessionKey)

    // 创建 4 轮已完成 Run，其中 run-3 带工具调用和渠道回复，再创建 1 轮 waiting_approval Run
    for (let i = 1; i <= 4; i += 1) {
      const ts = `2026-01-01T00:0${i}:00.000Z`
      const run = await createRun(facade, session, `run-${i}`, ts, `prompt-${i}`, agentDb)
      if (i === 3) {
        await commitNativeAssistantToolCall({
          content,
          facade,
          session,
          run,
          messageId: 'msg-a-3-call',
          toolCallId: 'tc-run-3',
          name: 'read',
          args: { path: 'README.md' },
          timestamp: ts,
        })
        await facade.recordToolInvocation(
          {
            runId: run.id,
            toolCallId: 'tc-run-3',
            name: 'read',
            arguments: JSON.stringify({ path: 'README.md' }),
            status: 'running',
          },
          { runId: run.id, seq: 0, type: 'tool.started', timestamp: ts, data: { toolCallId: 'tc-run-3', name: 'read', arguments: { path: 'README.md' } } },
        )
        await facade.saveToolResultAtomic({
          runId: run.id,
          toolCallId: 'tc-run-3',
          result: { toolCallId: 'tc-run-3', status: 'succeeded', output: 'hello readme', durationMs: 12, isTruncated: false },
          toolMessage: {
            id: 'msg-t-3',
            sessionId: session.id,
            runId: run.id,
            role: 'tool',
            content: 'hello readme',
            toolCallId: 'tc-run-3',
            createdAt: ts,
          },
          event: { runId: run.id, seq: 0, type: 'tool.finished', timestamp: ts, data: { toolCallId: 'tc-run-3', status: 'succeeded', result: { toolCallId: 'tc-run-3', status: 'succeeded', output: 'hello readme', durationMs: 12, isTruncated: false } } },
        })
      }
      await facade.saveMessageAtomic(
        {
          id: `msg-a-${i}`,
          sessionId: session.id,
          runId: run.id,
          role: 'assistant',
          content: `reply-${i}`,
          createdAt: ts,
        },
        { runId: run.id, seq: 0, type: 'message.committed', timestamp: ts, data: { messageId: `msg-a-${i}` } },
      )
      await facade.transitionRunStatus({
        runId: run.id,
        fromStatuses: ['running'],
        toStatus: 'completed',
        event: { runId: run.id, seq: 0, type: 'run.completed', timestamp: ts, data: { output: `reply-${i}` } },
      })
    }

    // 为 run-3 插入一条 Web 同步渠道回复记录
    const run3CompletedEventId = (agentDb
      .prepare("SELECT id FROM run_events WHERE run_id = 'run-3' AND type = 'run.completed' LIMIT 1")
      .pluck()
      .get() as number)
    agentDb.prepare(`
      INSERT INTO channel_inbox_messages (id, seq, channel_type, account_id, message_id, message_kind, peer_kind, peer_id, sender_id, session_id, event_id, received_at)
      VALUES ('in-3', 1, 'wecom', 'acc-1', 'ext-3', 'text', 'direct', 'peer-1', 'peer-1', ?, ?, '2026-01-01T00:03:00.000Z')
    `).run(session.id, run3CompletedEventId)
    agentDb.prepare(`
      INSERT INTO channel_outbox_messages (id, seq, inbox_id, delivery_key, content_kind, content_ref, content_version, status, created_at, updated_at)
      VALUES ('out-3', 1, 'in-3', 'web-final:run-3', 'web_final_text', ?, 1, 'sent', '2026-01-01T00:03:05.000Z', '2026-01-01T00:03:05.000Z')
    `).run(String(run3CompletedEventId))

    // 创建第 5 轮并进入 waiting_approval
    const ts5 = '2026-01-01T00:05:00.000Z'
    const run5 = await createRun(facade, session, 'run-5', ts5, 'prompt-5', agentDb)
    await commitNativeAssistantToolCall({
      content,
      facade,
      session,
      run: run5,
      messageId: 'msg-a-5-call',
      toolCallId: 'tc-run-5',
      name: 'bash',
      args: { command: 'ls' },
      timestamp: ts5,
    })
    await facade.recordToolInvocation(
      {
        runId: run5.id,
        toolCallId: 'tc-run-5',
        name: 'bash',
        toolVersion: 'builtin',
        arguments: JSON.stringify({ command: 'ls' }),
        status: 'waiting_approval',
      },
      { runId: run5.id, seq: 0, type: 'tool.started', timestamp: ts5, data: { toolCallId: 'tc-run-5', name: 'bash', arguments: { command: 'ls' } } },
    )
    const approval: Approval = {
      id: 'appr-5',
      runId: run5.id,
      toolCallId: 'tc-run-5',
      toolName: 'bash',
      toolVersion: 'builtin',
      argumentsSummary: 'ls',
      status: 'pending',
      createdAt: ts5,
      expiresAt: '2026-01-01T00:15:00.000Z',
      authorizationRequest: { mode: 'auto', action: 'execute', targets: ['/agent'] },
    }
    await facade.createApprovalAtomic(approval, {
      runId: run5.id,
      seq: 0,
      type: 'approval.requested',
      timestamp: ts5,
      data: {
        approvalId: approval.id,
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        toolVersion: approval.toolVersion,
        argumentsSummary: approval.argumentsSummary,
        expiresAt: approval.expiresAt,
        authorizationRequest: approval.authorizationRequest,
      },
    })
    await facade.transitionRunStatus({
      runId: run5.id,
      fromStatuses: ['running'],
      toStatus: 'waiting_approval',
    })

    // 增量首页（limit: 2）应返回 [run-4, run-5]，含 run-5 的 pendingApproval、activeRunId 及非空 nextCursor
    const page1 = await facade.getConversationSnapshot(session.id, undefined, 2)
    expect(page1).not.toBeNull()
    expect(page1!.runs.map((item) => item.run.id)).toEqual(['run-4', 'run-5'])
    expect(page1!.activeRunId).toBe('run-5')
    expect(page1!.runs[1]!.pendingApproval?.id).toBe('appr-5')
    expect(page1!.runs[0]!.messages.map((m) => m.content)).toEqual(['prompt-4', 'reply-4'])
    expect(page1!.nextCursor).not.toBeNull()
    expect(BigInt(page1!.latestRecordId)).toBeGreaterThan(0n)

    // 续读更早一页（limit: 2）应返回 [run-2, run-3]，含 run-3 的工具记录、工具结果与渠道回复状态
    const page2 = await facade.getConversationSnapshot(session.id, page1!.nextCursor!, 2)
    expect(page2).not.toBeNull()
    expect(page2!.runs.map((item) => item.run.id)).toEqual(['run-2', 'run-3'])
    expect(page2!.activeRunId).toBe('run-5')
    const run3Source = page2!.runs[1]!
    expect(run3Source.tools).toHaveLength(1)
    expect(run3Source.tools[0]!.toolCallId).toBe('tc-run-3')
    expect(run3Source.tools[0]!.result?.output).toBe('hello readme')
    expect(run3Source.reply).toEqual({
      runId: 'run-3',
      inboxId: 'in-3',
      channelType: 'wecom',
      accountId: 'acc-1',
      peer: { kind: 'direct', id: 'peer-1' },
      status: 'sent',
    })
    expect(page2!.nextCursor).not.toBeNull()

    // 最后一页返回 [run-1] 且 nextCursor 为 null
    const page3 = await facade.getConversationSnapshot(session.id, page2!.nextCursor!, 2)
    expect(page3!.runs.map((item) => item.run.id)).toEqual(['run-1'])
    expect(page3!.nextCursor).toBeNull()
  })
})
