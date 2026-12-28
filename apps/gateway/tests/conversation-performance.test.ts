import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  CONVERSATION_CONTEXT_ANCESTOR_TYPE,
  CONVERSATION_CONTEXT_PREFIX_ID_PREFIX,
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

  return { agentDb, facade, content, entries }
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

  it('长会话基于 conversation.context_anchor 实现 O(K) 有界窗口截断，拒绝伪造前缀落库', async () => {
    const { agentDb, facade, content, entries } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-windowed-long')
    const run1 = await createRun(facade, session, 'run-1', '2026-01-01T00:01:00.000Z', 'start', agentDb)
    const usage = {
      input: 800,
      output: 120,
      cacheRead: 200,
      cacheWrite: 50,
      totalTokens: 1170,
      cost: { input: 0.01, output: 0.01, cacheRead: 0.001, cacheWrite: 0.001, total: 0.022 },
    }

    // 写入 600 条历史 Entry（模拟大量旧轮次），再追加模型/思考/codemode-store 与安全压缩检查点
    const m1 = await content.open(session, '/agent', run1.id)
    m1.appendMessage({ role: 'system', content: 'System prompt v1', timestamp: 1000 })
    m1.appendModelChange('openai', 'gpt-5')
    m1.appendThinkingLevelChange('high')
    m1.appendCustomEntry('codemode-store', { set: { token: 'alive-before-compact', oldKey: 'gone' }, delete: [] })
    m1.appendCustomEntry('codemode-store', { set: {}, delete: ['oldKey'] })
    for (let i = 0; i < 600; i += 1) {
      m1.appendMessage({ role: 'user', content: `old user turn ${i}`, timestamp: 1001 + i })
    }
    const keptUserId = m1.appendMessage({ role: 'user', content: 'kept recent prompt', timestamp: 5000 })
    const keptAssistantId = m1.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'kept recent reply' }],
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      usage,
      stopReason: 'stop',
      timestamp: 5001,
    })
    const compactionId = m1.appendCompaction('Compacted 600 old turns', keptUserId, 90000)
    content.transaction('main', () => {
      content.flush(session, true)
    })
    content.detach(session.id)

    // 锚点已同事务落盘在 run_events
    const anchorCount = agentDb.prepare(
      'SELECT COUNT(*) FROM run_events WHERE session_id = ? AND type = ? AND data_id = ?',
    ).pluck().get(session.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, compactionId)
    expect(anchorCount).toBe(1)

    // 新 Run 启动冷读（清空缓存验证 SQLite 早停查询本身严格 O(K)）
    content.invalidateSession(session.id)
    const window = entries.readContextWindow(session, 'run-next')
    expect(window.truncated).toBe(true)
    expect(window.entries.map((item) => item.entry.id)).toEqual([keptUserId, keptAssistantId, compactionId])
    expect(window.entries.some((item) => item.entry.customType === CONVERSATION_CONTEXT_ANCESTOR_TYPE)).toBe(false)
    expect(window.prefixEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
      expect.objectContaining({ kind: 'thinking_level_change', thinkingLevel: 'high' }),
      expect.objectContaining({ kind: 'codemode_store', set: { token: 'alive-before-compact' } }),
    ]))

    // 校验核心点查命中既有索引
    const anchorPlan = agentDb.prepare(
      'EXPLAIN QUERY PLAN SELECT data FROM run_events WHERE session_id = ? AND type = ? AND data_id = ? ORDER BY id DESC LIMIT 1',
    ).all(session.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, compactionId) as { detail: string }[]
    expect(anchorPlan.some((row) => row.detail.includes('idx_run_events_data_record'))).toBe(true)

    // 校验存储层拒绝合成前缀 ID 与旧祖先占位落库
    expect(() => entries.transaction('main', () => {
      entries.append(session, run1.id, [{
        id: `${CONVERSATION_CONTEXT_PREFIX_ID_PREFIX}0`,
        parentId: compactionId,
        type: 'custom',
        customType: 'keiko.run',
        timestamp: '2026-01-01T00:02:00.000Z',
        data: { runId: run1.id },
      }])
    })).toThrow(/cannot be persisted/)
    expect(() => entries.transaction('main', () => {
      entries.append(session, run1.id, [{
        id: 'fake-ancestor-1',
        parentId: compactionId,
        type: 'custom',
        customType: CONVERSATION_CONTEXT_ANCESTOR_TYPE,
        timestamp: '2026-01-01T00:02:00.000Z',
      }])
    })).toThrow(/cannot be persisted/)
  })

  it('原生支持多分支独立压缩窗口隔离、根节点空窗口与按需分支区间读取', async () => {
    const { agentDb, facade, content, entries } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-branches')
    const run1 = await createRun(facade, session, 'run-1', '2026-01-01T00:01:00.000Z', 'root prompt', agentDb)
    const rootEntry = entries.read(session, { latest: true })[0]!.entry

    // 构造共同分叉点，再分叉出 Branch A（openai + anchor A）和 Branch B（anthropic + anchor B）
    const ts = '2026-01-01T00:01:10.000Z'
    entries.transaction('main', () => {
      entries.append(session, run1.id, [
        { id: 'sys-root', parentId: rootEntry.id, type: 'message', timestamp: ts, message: { role: 'system', content: 'Root Sys', timestamp: 1 } },
        { id: 'fork-point', parentId: 'sys-root', type: 'message', timestamp: ts, message: { role: 'user', content: 'fork point', timestamp: 2 } },
        // Branch A
        { id: 'a-model', parentId: 'fork-point', type: 'model_change', timestamp: ts, provider: 'openai', modelId: 'gpt-5' },
        { id: 'a-old', parentId: 'a-model', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch A old', timestamp: 3 } },
        { id: 'a-kept', parentId: 'a-old', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch A kept', timestamp: 4 } },
        {
          id: 'a-compact', parentId: 'a-kept', type: 'compaction', timestamp: ts,
          summary: 'Branch A summary', firstKeptEntryId: 'a-kept', tokensBefore: 5000,
          systemMessage: { role: 'system', content: 'Sys A', timestamp: 5 },
        },
        { id: 'a-leaf', parentId: 'a-compact', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch A leaf', timestamp: 6 } },
        // Branch B（在 SQLite 行 ID 上更晚，但父链独立于 Branch A）
        { id: 'b-model', parentId: 'fork-point', type: 'model_change', timestamp: ts, provider: 'anthropic', modelId: 'claude-4' },
        { id: 'b-old', parentId: 'b-model', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch B old', timestamp: 7 } },
        { id: 'b-kept', parentId: 'b-old', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch B kept', timestamp: 8 } },
        {
          id: 'b-compact', parentId: 'b-kept', type: 'compaction', timestamp: ts,
          summary: 'Branch B summary', firstKeptEntryId: 'b-kept', tokensBefore: 6000,
          systemMessage: { role: 'system', content: 'Sys B', timestamp: 9 },
        },
        { id: 'b-leaf', parentId: 'b-compact', type: 'message', timestamp: ts, message: { role: 'user', content: 'branch B leaf', timestamp: 10 } },
      ])
      entries.saveContextAnchor(session, run1.id, {
        version: 1,
        compactionEntryId: 'a-compact',
        firstKeptEntryId: 'a-kept',
        prefixEntries: [{ kind: 'model_change', timestamp: ts, provider: 'openai', modelId: 'gpt-5' }],
      })
      entries.saveContextAnchor(session, run1.id, {
        version: 1,
        compactionEntryId: 'b-compact',
        firstKeptEntryId: 'b-kept',
        prefixEntries: [{ kind: 'model_change', timestamp: ts, provider: 'anthropic', modelId: 'claude-4' }],
      })
    })

    // 1. 分别读取 Branch A 与 Branch B：各自严格隔离、不互串
    const winA = entries.readContextWindow(session, 'run-next', { leafEntryId: 'a-leaf' })
    expect(winA.truncated).toBe(true)
    expect(winA.entries.map((item) => item.entry.id)).toEqual(['a-kept', 'a-compact', 'a-leaf'])
    expect(winA.prefixEntries).toEqual([{ kind: 'model_change', timestamp: ts, provider: 'openai', modelId: 'gpt-5' }])

    const winB = entries.readContextWindow(session, 'run-next', { leafEntryId: 'b-leaf' })
    expect(winB.truncated).toBe(true)
    expect(winB.entries.map((item) => item.entry.id)).toEqual(['b-kept', 'b-compact', 'b-leaf'])
    expect(winB.prefixEntries).toEqual([{ kind: 'model_change', timestamp: ts, provider: 'anthropic', modelId: 'claude-4' }])

    // 2. 显式切到根节点 null 返回空窗口
    const winRoot = entries.readContextWindow(session, 'run-next', { leafEntryId: null })
    expect(winRoot.entries).toEqual([])
    expect(winRoot.leafEntryId).toBeNull()

    // 3. readBranchRange 仅读取 b-leaf 到 fork-point（不含）之间的分支区间
    const range = entries.readBranchRange(session, 'b-leaf', 'fork-point')
    expect(range.map((item) => item.entry.id)).toEqual(['b-model', 'b-old', 'b-kept', 'b-compact', 'b-leaf'])

    // 4. 通过 PiConversationStore.open 指定分支叶子可独立装配对应模型上下文
    const managerA = await content.open(session, '/agent', 'run-next', { leafEntryId: 'a-leaf' })
    expect(managerA.buildSessionContext().model).toEqual({ provider: 'openai', modelId: 'gpt-5' })
    content.detach(session.id)
    const managerB = await content.open(session, '/agent', 'run-next', { leafEntryId: 'b-leaf' })
    expect(managerB.buildSessionContext().model).toEqual({ provider: 'anthropic', modelId: 'claude-4' })
    content.detach(session.id)
  })

  it('当前 Run 中途压缩后重启恢复自动回退到更早安全锚点，且兼容存量无锚点老压缩点', async () => {
    const { agentDb, facade, entries } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-recovery-boundary')
    const ts = '2026-01-01T00:01:00.000Z'
    const run1 = await createRun(facade, session, 'run-1', ts, 'first', agentDb)
    await facade.transitionRunStatus({
      runId: run1.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run1.id, seq: 0, type: 'run.completed', timestamp: ts, data: { result: 'r1' } },
    })
    const rootId = entries.read(session, { latest: true })[0]!.entry.id

    // run-1 留下老压缩点 c0（故意不写 anchor，验证存量无锚点骨架折叠兼容）
    entries.transaction('main', () => {
      entries.append(session, run1.id, [
        { id: 'r1-think', parentId: rootId, type: 'thinking_level_change', timestamp: ts, thinkingLevel: 'low' },
        { id: 'r1-old', parentId: 'r1-think', type: 'message', timestamp: ts, message: { role: 'user', content: 'old body', timestamp: 1 } },
        { id: 'r1-kept', parentId: 'r1-old', type: 'message', timestamp: ts, message: { role: 'user', content: 'r1 kept', timestamp: 2 } },
        {
          id: 'c0', parentId: 'r1-kept', type: 'compaction', timestamp: ts,
          summary: 'legacy compaction without anchor', firstKeptEntryId: 'r1-kept', tokensBefore: 3000,
          systemMessage: { role: 'system', content: 'Sys 0', timestamp: 3 },
        },
      ])
    })

    // run-2 开始后中途又触发压缩 c1（带 anchor，但 c1.firstKept 晚于 run-2 起始标记）
    const run2 = await createRun(facade, session, 'run-2', '2026-01-01T00:02:00.000Z', 'second', agentDb)
    const run2HostId = entries.read(session, { latest: true })[0]!.entry.id
    entries.transaction('main', () => {
      entries.append(session, run2.id, [
        { id: 'r2-marker', parentId: run2HostId, type: 'custom', customType: 'keiko.run', timestamp: ts, data: { runId: run2.id } },
        { id: 'r2-think', parentId: 'r2-marker', type: 'thinking_level_change', timestamp: ts, thinkingLevel: 'high' },
        { id: 'r2-kept', parentId: 'r2-think', type: 'message', timestamp: ts, message: { role: 'user', content: 'r2 kept', timestamp: 4 } },
        {
          id: 'c1', parentId: 'r2-kept', type: 'compaction', timestamp: ts,
          summary: 'mid-run compaction', firstKeptEntryId: 'r2-kept', tokensBefore: 8000,
          systemMessage: { role: 'system', content: 'Sys 1', timestamp: 5 },
        },
      ])
      entries.saveContextAnchor(session, run2.id, {
        version: 1,
        compactionEntryId: 'c1',
        firstKeptEntryId: 'r2-kept',
        prefixEntries: [
          { kind: 'thinking_level_change', timestamp: ts, thinkingLevel: 'high' },
          { kind: 'run_marker', timestamp: ts, runId: run2.id },
        ],
      })
    })

    // 恢复 run-2：不能截断在 c1（会丢 run2HostId/r2-marker），应自动回退到 c0 并通过骨架折叠恢复 r1-think
    const recoveryWindow = entries.readContextWindow(session, run2.id)
    expect(recoveryWindow.truncated).toBe(true)
    expect(recoveryWindow.entries[0]?.entry.id).toBe('r1-kept')
    expect(recoveryWindow.entries.some((item) => item.entry.id === 'r2-marker')).toBe(true)
    expect(recoveryWindow.prefixEntries).toEqual([
      expect.objectContaining({ kind: 'thinking_level_change', thinkingLevel: 'low' }),
    ])
    // 确认存量兼容纯只读，没有隐式写库
    expect(agentDb.prepare(
      'SELECT COUNT(*) FROM run_events WHERE session_id = ? AND type = ? AND data_id = ?',
    ).pluck().get(session.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, 'c0')).toBe(0)

    // 开启全新 run-3：直接命中最新 c1 锚点，严格 O(K)
    const nextRunWindow = entries.readContextWindow(session, 'run-3')
    expect(nextRunWindow.truncated).toBe(true)
    expect(nextRunWindow.entries.map((item) => item.entry.id)).toEqual(['r2-kept', 'c1'])
    expect(nextRunWindow.prefixEntries).toEqual([
      { kind: 'thinking_level_change', timestamp: ts, thinkingLevel: 'high' },
      { kind: 'run_marker', timestamp: ts, runId: run2.id },
    ])
  })

  it('编辑最后一轮仅修剪尾部、同事务清理对应上下文锚点并失效热缓存', async () => {
    const { agentDb, facade, content } = createMemoryStoreFixture()
    const session = await createTestSession(facade, 'sess-edit-anchor')
    const ts = '2026-01-01T00:01:00.000Z'
    const run1 = await createRun(facade, session, 'run-1', ts, 'original prompt', agentDb)

    const manager = await content.open(session, '/agent', run1.id)
    manager.appendCustomEntry('keiko.run', { runId: run1.id })
    manager.appendMessage({ role: 'system', content: 'Sys', timestamp: 1 })
    const keptId = manager.appendMessage({ role: 'user', content: 'original prompt', timestamp: 2 })
    const compId = manager.appendCompaction('to be removed on edit', keptId, 2000)
    content.transaction('main', () => {
      content.flush(session, true)
    })
    content.detach(session.id)
    expect(content.getCacheStats().sessions).toBe(1)
    expect(agentDb.prepare(
      'SELECT COUNT(*) FROM run_events WHERE session_id = ? AND type = ? AND data_id = ?',
    ).pluck().get(session.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, compId)).toBe(1)

    await facade.transitionRunStatus({
      runId: run1.id,
      fromStatuses: ['running'],
      toStatus: 'completed',
      event: { runId: run1.id, seq: 0, type: 'run.completed', timestamp: ts, data: { result: 'ok' } },
    })

    await facade.reopenRunAtomic({
      runId: run1.id,
      input: { kind: 'edit', input: 'edited prompt', idempotencyKey: 'edit-anchor-1' },
      config: buildConfig(session),
    })

    // 锚点已被级联清理且热缓存已被失效
    expect(agentDb.prepare(
      'SELECT COUNT(*) FROM run_events WHERE session_id = ? AND type = ?',
    ).pluck().get(session.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE)).toBe(0)
    expect(content.getCacheStats().sessions).toBe(0)

    const reopenedManager = await content.open(session, '/agent', run1.id)
    expect(reopenedManager.getEntry(compId)).toBeUndefined()
    content.detach(session.id)
  })
})
