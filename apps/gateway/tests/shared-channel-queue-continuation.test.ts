import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildChannelSessionKey,
  buildKeikoSessionKey,
  EXECUTION_CAPACITY_FULL_CODE,
  type ChannelInboundRecord,
  type Run,
  type RunExecutionSnapshot,
  type Session,
  type StartRunInput,
} from '@keiko/protocol'
import { RunConcurrencyGate } from '../../../packages/pi-runtime/src/run-concurrency-gate.js'
import { SessionExecutionGate } from '../../../packages/pi-runtime/src/session-execution-gate.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { requestRunCancellation } from '../src/infrastructure/database/sqlite-session-controls.js'
import { SqliteAgentStore } from '../src/infrastructure/database/sqlite-agent-store.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { ChannelOrchestrator } from '../src/channels/channel-orchestrator.js'

const databases: Database.Database[] = []

function createAgentDb() {
  const db = new Database(':memory:')
  databases.push(db)
  migrateStorage(db, 'agent')
  const manager = { getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] }
  const content = {
    prepare: async () => undefined,
    transaction: (_agentId: string, fn: () => unknown) => db.transaction(fn).immediate(),
    write: () => { throw new Error('unused') },
    read: () => { throw new Error('unused') },
    readMany: () => new Map(),
    delete: () => undefined,
  }
  const deletions = {
    getSessionDeletion: () => null,
    isDeleting: () => false,
    markDeleting: () => undefined,
    clearDeleting: () => undefined,
  }
  const agentStore = new SqliteAgentStore(
    manager as never,
    'main',
    undefined,
    content as never,
    () => undefined,
    deletions as never,
  )
  const channelStore = new AgentChannelStore(manager as never, 'main')
  const inputs = new SqliteSessionInputs(db)
  return { db, agentStore, channelStore, inputs }
}

function seedSessionAndRun(
  db: Database.Database,
  inputs: SqliteSessionInputs,
  options: {
    sessionId: string
    sessionKey: string
    runId: string
    createdAt: string
    queuedInput?: { id: string; text: string; senderId: string; peerKind: 'direct' | 'group'; peerId: string; receivedAt: string; local?: boolean }
  },
) {
  const { sessionId, sessionKey, runId, createdAt } = options
  db.prepare(`INSERT INTO sessions (id, session_key, agent_id, created_at) VALUES (?, ?, 'main', ?)`)
    .run(sessionId, sessionKey, createdAt)
  const execution: RunExecutionSnapshot = {
    version: 1,
    runtimeKey: sessionKey,
    baseSessionKey: sessionKey,
    origin: options.queuedInput?.local
      ? { kind: 'local' }
      : {
          kind: 'channel',
          channelType: 'wecom',
          accountId: 'acc-1',
          peer: { kind: options.queuedInput?.peerKind ?? 'direct', id: options.queuedInput?.peerId ?? 'user-a' },
          senderId: 'user-a',
        },
  }
  db.prepare(`INSERT INTO runs (id, session_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)`)
    .run(runId, sessionId, 'running', createdAt, createdAt)
  const createdEvent = db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
    VALUES (?, ?, 1, 'run.created', ?, ?)`)
    .run(sessionId, runId, createdAt, JSON.stringify({ input: 'task from A', execution }))

  let queuedEventId: string | null = null
  if (options.queuedInput) {
    const q = options.queuedInput
    queuedEventId = db.transaction(() => inputs.enqueue(sessionId, { input: q.text }, `key-${q.id}`, 20, q.receivedAt))()
    if (!q.local) {
      db.prepare(`INSERT INTO channel_messages (id, direction, kind, reply_to_id, channel_type, account_id, message_id,
        peer_kind, peer_id, sender_id, session_id, event_id, status, result_code, created_at, updated_at)
        VALUES (?, 0, 'text', NULL, 'wecom', 'acc-1', ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`)
        .run(q.id, `ext-${q.id}`, q.peerKind, q.peerId, q.senderId, sessionId, queuedEventId, q.receivedAt, q.receivedAt)
    }
  }
  return { runCreatedEventId: String(createdEvent.lastInsertRowid), queuedEventId }
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('Shared channel queue continuation and isolation', () => {
  it('never pauses shared main/group sessions on stop or fail, while local and per-channel-peer sessions keep pausing', async () => {
    const { db, agentStore, inputs } = createAgentDb()
    const t0 = '2026-12-17T00:00:00.000Z'

    const sharedMainKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'direct', id: 'user-a' }, dmScope: 'main' })
    const sharedGroupKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'group', id: 'group-1' } })
    const isolatedDmKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'direct', id: 'user-c' }, dmScope: 'per-channel-peer' })
    const localKey = buildKeikoSessionKey('main', 'route-local-1')

    seedSessionAndRun(db, inputs, {
      sessionId: 'sess-main', sessionKey: sharedMainKey, runId: 'run-main', createdAt: t0,
      queuedInput: { id: 'msg-b-main', text: 'B asks in main', senderId: 'user-b', peerKind: 'direct', peerId: 'user-b', receivedAt: t0 },
    })
    seedSessionAndRun(db, inputs, {
      sessionId: 'sess-group', sessionKey: sharedGroupKey, runId: 'run-group', createdAt: t0,
      queuedInput: { id: 'msg-b-group', text: 'B asks in group', senderId: 'user-b', peerKind: 'group', peerId: 'group-1', receivedAt: t0 },
    })
    seedSessionAndRun(db, inputs, {
      sessionId: 'sess-dm', sessionKey: isolatedDmKey, runId: 'run-dm', createdAt: t0,
      queuedInput: { id: 'msg-c-dm', text: 'C follow up', senderId: 'user-c', peerKind: 'direct', peerId: 'user-c', receivedAt: t0 },
    })
    seedSessionAndRun(db, inputs, {
      sessionId: 'sess-local', sessionKey: localKey, runId: 'run-local', createdAt: t0,
      queuedInput: { id: 'msg-local', text: 'local queued', senderId: 'local', peerKind: 'direct', peerId: 'local', receivedAt: t0, local: true },
    })

    // 1. 共享 main 取消（模拟 /stop 或 Web 停止）不暂停队列。
    expect(db.transaction(() => requestRunCancellation(db, 'run-main', '2026-12-17T00:00:05.000Z', 'USER_CANCELLED'))()).toBe(true)
    expect(inputs.queue('sess-main')?.pausedReason).toBeNull()

    // 2. 共享 group 失败不暂停队列。
    expect(await agentStore.transitionRunStatus({
      runId: 'run-group', fromStatuses: ['running'], toStatus: 'failed', patch: { errorReason: 'MODEL_ERROR' },
    })).toBe(true)
    expect(inputs.queue('sess-group')?.pausedReason).toBeNull()

    // 3. 隔离单人私聊（per-channel-peer）失败仍暂停队列。
    expect(await agentStore.transitionRunStatus({
      runId: 'run-dm', fromStatuses: ['running'], toStatus: 'failed', patch: { errorReason: 'MODEL_ERROR' },
    })).toBe(true)
    expect(inputs.queue('sess-dm')?.pausedReason).toBe('RUN_FAILED')

    // 4. 本地 Web 会话取消仍暂停队列。
    expect(db.transaction(() => requestRunCancellation(db, 'run-local', '2026-12-17T00:00:05.000Z', 'USER_CANCELLED'))()).toBe(true)
    expect(inputs.queue('sess-local')?.pausedReason).toBe('USER_CANCELLED')
  })

  it('auto-starts B immediately after A stops and settles, respecting physical exit, undelivered steer, and capacity', async () => {
    const { db, channelStore, inputs } = createAgentDb()
    let nowMs = Date.parse('2026-12-17T00:00:00.000Z')
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'direct', id: 'user-a' }, dmScope: 'main' })

    const { runCreatedEventId } = seedSessionAndRun(db, inputs, {
      sessionId: 'sess-shared', sessionKey, runId: 'run-a', createdAt: new Date(nowMs).toISOString(),
      queuedInput: {
        id: 'msg-b', text: 'B independent request', senderId: 'user-b',
        peerKind: 'direct', peerId: 'user-b', receivedAt: new Date(nowMs).toISOString(),
      },
    })

    // 模拟 A 还有一条未送达的渠道 steer 留在 dispatching 状态。
    const steerEventId = db.transaction(() => {
      const ref = inputs.enqueue('sess-shared', { input: 'A late steer' }, 'key-steer-a', 20, new Date(nowMs + 100).toISOString())
      db.prepare(`INSERT INTO channel_messages (id, direction, kind, reply_to_id, channel_type, account_id, message_id,
        peer_kind, peer_id, sender_id, session_id, event_id, status, result_code, created_at, updated_at)
        VALUES ('msg-a-steer', 0, 'text', NULL, 'wecom', 'acc-1', 'ext-steer-a', 'direct', 'user-a', 'user-a', 'sess-shared', ?, 'queued', NULL, ?, ?)`)
        .run(ref, new Date(nowMs + 100).toISOString(), new Date(nowMs + 100).toISOString())
      const current = inputs.get(ref, 'sess-shared').record
      inputs.claim(ref, current.revision, { runId: 'run-a', eventRef: runCreatedEventId })
      return ref
    })()

    const sessionGate = new SessionExecutionGate()
    const concurrencyGate = new RunConcurrencyGate({ maxGlobal: 1, maxPerAgent: 1 })
    expect(concurrencyGate.tryReserve('res-a', 'main', 'sess-shared')).toBe(true)
    concurrencyGate.promoteReservation('res-a', 'run-a', 'sess-shared')
    await sessionGate.reserve('run-a', 'sess-shared', new AbortController().signal)
    // 模拟 A 曾进入 waiting_approval 释放过 Run 槽，之后被取消。
    concurrencyGate.pause('run-a')

    const started: StartRunInput[] = []
    let capacityBlocked = true

    const activeRunQuery = (): Run | null => {
      const row = db.prepare(`SELECT r.id, r.session_id AS sessionId, r.status, r.created_at AS createdAt, r.updated_at AS updatedAt,
          e.data AS createdData
        FROM runs r
        LEFT JOIN run_events e ON e.run_id = r.id AND e.type = 'run.created'
        WHERE r.session_id = 'sess-shared' AND r.status NOT IN ('completed','failed','cancelled') LIMIT 1`).get() as
        | { id: string; sessionId: string; status: Run['status']; createdAt: string; updatedAt: string; createdData: string | null }
        | undefined
      if (!row) return null
      const created = row.createdData ? JSON.parse(row.createdData) as { input?: string; execution?: RunExecutionSnapshot } : {}
      return {
        id: row.id, sessionId: row.sessionId, agentId: 'main', status: row.status,
        input: created.input ?? '', execution: created.execution, createdAt: row.createdAt, updatedAt: row.updatedAt,
      } as Run
    }

    const orchestrator = new ChannelOrchestrator(
      {
        assertSessionUsable: async (id: string) => ({ id, sessionKey, agentId: 'main', createdAt: new Date(nowMs).toISOString(), status: 'active' }) as Session,
        getActiveRunBySession: async () => activeRunQuery(),
        getSession: async (id: string) => ({ id, sessionKey, agentId: 'main', createdAt: new Date(nowMs).toISOString(), status: 'active' }) as Session,
      } as never,
      channelStore as never,
      {
        hasExecutionCapacity: (agentId: string, sessionId?: string) => !capacityBlocked && concurrencyGate.hasCapacity(agentId) && (!sessionId || sessionGate.hasCapacity(sessionId)),
        start: async (input: StartRunInput) => {
          if (capacityBlocked || !sessionGate.hasCapacity(input.sessionId)) {
            throw Object.assign(new Error('busy'), { code: EXECUTION_CAPACITY_FULL_CODE })
          }
          started.push(input)
          const runId = 'run-b'
          const ts = new Date(nowMs).toISOString()
          db.transaction(() => {
            db.prepare(`INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES (?, ?, 'running', ?, ?)`)
              .run(runId, input.sessionId, ts, ts)
            const createdRow = db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
              VALUES (?, ?, 1, 'run.created', ?, ?)`)
              .run(input.sessionId, runId, ts, JSON.stringify({ input: input.input, inputRef: input.inputRef, execution: input.execution }))
            if (input.inputRef) {
              const current = inputs.get(input.inputRef, input.sessionId).record
              const bodyRow = db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
                VALUES (?, ?, NULL, 'custom.host_message', ?, ?)`)
                .run(input.sessionId, runId, ts, JSON.stringify({ data: { role: 'user', content: input.input } }))
              const commitRow = db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
                VALUES (?, ?, 2, 'message.committed', ?, ?)`)
                .run(input.sessionId, runId, ts, JSON.stringify({
                  inputRef: input.inputRef,
                  messageCommit: { role: 'user', messageId: 'msg-user-b', sourceRef: String(bodyRow.lastInsertRowid) },
                }))
              db.prepare(`UPDATE run_events SET type = 'session.input.delivered', data = ? WHERE id = ?`)
                .run(JSON.stringify({
                  ...current, runId, state: 'delivered', delivery: 'queue', input: null,
                  commitEventRef: String(commitRow.lastInsertRowid), revision: current.revision + 1, updatedAt: ts, finishedAt: ts,
                }), Number(input.inputRef))
              db.prepare(`UPDATE channel_messages SET status = 'processed', updated_at = ? WHERE direction = 0 AND event_id = ?`)
                .run(ts, input.inputRef)
              const inbound = db.prepare(`SELECT id, channel_type, account_id, peer_kind, peer_id FROM channel_messages WHERE direction = 0 AND event_id = ?`)
                .get(input.inputRef) as { id: string; channel_type: string; account_id: string; peer_kind: string; peer_id: string }
              db.prepare(`INSERT INTO channel_messages (id, direction, kind, reply_to_id, channel_type, account_id, message_id,
                peer_kind, peer_id, sender_id, session_id, event_id, status, result_code, created_at, updated_at)
                VALUES ('out-b', 1, 'text', ?, ?, ?, 'stream-out-b', ?, ?, NULL, NULL, ?, 'pending', NULL, ?, ?)`)
                .run(inbound.id, inbound.channel_type, inbound.account_id, inbound.peer_kind, inbound.peer_id, String(createdRow.lastInsertRowid), ts, ts)
            }
          })()
          return { runId, sessionId: input.sessionId, agentId: 'main', status: 'running' as const }
        },
        cancel: vi.fn(),
      } as never,
      {
        resolveInbound: () => { throw new Error('unused') },
      } as never,
      new Map([['wecom\u0000acc-1', { identity: { channelType: 'wecom', accountId: 'acc-1' }, accessPolicy: { allows: () => true } } as never]]),
      {
        now: () => new Date(nowMs).toISOString(),
        schedulingEnabled: true,
      },
    )

    // 经过 5 秒后 A 取消并落终态，但物理执行器尚未退出（sessionGate 仍被 run-a 占用）。
    nowMs += 5_000
    db.transaction(() => {
      requestRunCancellation(db, 'run-a', new Date(nowMs).toISOString(), 'USER_CANCELLED')
      db.prepare(`UPDATE runs SET status = 'cancelled', updated_at = ? WHERE id = 'run-a'`).run(new Date(nowMs).toISOString())
    })()
    // 模拟 settled 回收未送达渠道 steer（原渠道消息标记失败、底层输入取消、队列不暂停）。
    await channelStore.failBeforeRun({ messageId: 'msg-a-steer', outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: new Date(nowMs).toISOString() })
    db.transaction(() => inputs.releaseRun('run-a'))()
    expect(await channelStore.getInboundById('msg-a-steer')).toMatchObject({ status: 'failed', resultCode: 'CHANNEL_ROUTE_INVALID' })
    expect(inputs.get(steerEventId, 'sess-shared').record.state).toBe('cancelled')
    expect(inputs.queue('sess-shared')?.pausedReason).toBeNull()

    // 物理执行尚未释放且容量仍满时，B 不应提前启动。
    await orchestrator.notifyRunTerminal('sess-shared')
    expect(started).toHaveLength(0)

    // 物理执行器退出，但并发槽仍满 -> B 仍静默保持 queued。
    sessionGate.release('run-a', 'sess-shared')
    concurrencyGate.release('run-a')
    await orchestrator.notifyRunTerminal('sess-shared')
    expect(started).toHaveLength(0)
    expect((await channelStore.peekNextQueued('sess-shared'))?.id).toBe('msg-b')

    // 并发槽恢复后，B 无需再等 800ms 防抖、无需重发，立即单次启动并指向 B 的 peer。
    capacityBlocked = false
    await orchestrator.capacityAvailable()

    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({
      sessionId: 'sess-shared',
      input: 'B independent request',
      requireImmediateCapacity: true,
      execution: {
        origin: { kind: 'channel', channelType: 'wecom', accountId: 'acc-1', peer: { kind: 'direct', id: 'user-b' }, senderId: 'user-b' },
      },
    })
    const bound: ChannelInboundRecord | null = await channelStore.getInboundByRunId('run-b')
    expect(bound).toMatchObject({ id: 'msg-b', status: 'processed', runId: 'run-b', senderId: 'user-b', peer: { kind: 'direct', id: 'user-b' } })
  })
})
