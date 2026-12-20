import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildChannelSessionKey,
  buildKeikoSessionKey,
  EXECUTION_CAPACITY_FULL_CODE,
  restoreChannelRoute,
  type ChannelInboundRecord,
  type Message,
  type Run,
  type RunExecutionSnapshot,
  type Session,
  type StartRunInput,
} from '@keiko/protocol'
import { RunConcurrencyGate } from '../../../packages/pi-runtime/src/run-concurrency-gate.js'
import { SessionExecutionGate } from '../../../packages/pi-runtime/src/session-execution-gate.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { replaceSessionRoute, requestRunCancellation } from '../src/infrastructure/database/sqlite-session-controls.js'
import { insertStoredRecord } from '../src/infrastructure/database/sqlite-record-validation.js'
import { SqliteAgentStore } from '../src/infrastructure/database/sqlite-agent-store.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { nextChannelSequence } from '../src/infrastructure/database/sqlite-channel-messages.js'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { ChannelOrchestrator } from '../src/channels/channel-orchestrator.js'
import { SessionInputService } from '../src/infrastructure/session-input-service.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'

vi.mock('@keiko/pi-runtime', () => ({ createSessionId: () => 'unused-session' }))

const databases: Database.Database[] = []

function createAgentDb() {
  const db = new Database(':memory:')
  databases.push(db)
  migrateStorage(db, 'agent')
  const manager = { getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] }
  const content = {
    prepare: async () => undefined,
    persist: (session: Session, message: Message) => insertStoredRecord(db, {
      sessionId: session.id, runId: message.runId, seq: null, type: 'pi.entry', timestamp: message.createdAt,
      data: { type: 'custom', customType: 'keiko.host-message', id: message.id, parentId: null, timestamp: message.createdAt, data: message },
    }),
    readReferences: (session: Session, refs: readonly string[]) => refs.map((sourceRef) => {
      const row = db.prepare('SELECT data FROM run_events WHERE session_id = ? AND id = ?').get(session.id, sourceRef) as { data: string }
      return { ...(JSON.parse(row.data) as { data: Message }).data, sourceRef }
    }),
    transaction: (_agentId: string, fn: () => unknown) => db.transaction(fn).immediate(),
    write: () => { throw new Error('unused') },
    read: () => { throw new Error('unused') },
    readMany: () => new Map(),
    flush: () => undefined,
    delete: () => undefined,
  }
  const deletions = {
    find: () => null,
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
    queuedInput?: { id: string; text: string; senderId: string; peerKind: 'direct' | 'group'; peerId: string; receivedAt: string; local?: boolean; accountId?: string }
  },
) {
  const { sessionId, sessionKey, runId, createdAt } = options
  db.prepare(`INSERT INTO sessions (id, session_key, agent_id, created_at) VALUES (?, ?, 'main', ?)`)
    .run(sessionId, sessionKey, createdAt)
  const execution: RunExecutionSnapshot = options.queuedInput?.local
    ? { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey, origin: { kind: 'local' } }
    : { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey,
        origin: {
          kind: 'channel',
          channelType: 'wecom',
          accountId: 'acc-1',
          peer: { kind: options.queuedInput?.peerKind ?? 'direct', id: options.queuedInput?.peerId ?? 'user-a' },
          senderId: 'user-a', inboundMessageId: 'msg-a',
        } }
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
      db.transaction(() => db.prepare(`INSERT INTO channel_inbox_messages (id, seq, message_kind,
        channel_type, account_id, message_id, peer_kind, peer_id, sender_id, session_id, event_id, received_at)
        VALUES (?, ?, 'text', 'wecom', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(q.id, nextChannelSequence(db, 'channel_inbox_messages'), q.accountId ?? 'acc-1', `ext-${q.id}`, q.peerKind, q.peerId, q.senderId,
          sessionId, BigInt(queuedEventId!), q.receivedAt))()

    }
  }
  return { runCreatedEventId: String(createdEvent.lastInsertRowid), queuedEventId }
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('Shared channel queue continuation and isolation', () => {
  it('共享私聊按真实来源去重，Web 输入经重启仍只向原指定用户同步本轮回答', async () => {
    const { db, agentStore, channelStore, inputs } = createAgentDb()
    const now = '2026-12-17T00:00:00.000Z'
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'bot',
      peer: { kind: 'direct', id: 'a' }, dmScope: 'main' })
    const session: Session = { id: 'shared', sessionKey, agentId: 'main', status: 'active', createdAt: now,
      projectId: null, mode: 'normal' }
    db.transaction(() => replaceSessionRoute(db, null, session))()
    const start = async (runId: string, inputRef: string, execution: RunExecutionSnapshot) => {
      const { record } = inputs.get(inputRef, session.id)
      const run: Run = { id: runId, agentId: session.agentId, sessionId: session.id, input: record.input!, execution,
        modelTurns: 0, status: 'running', createdAt: now, updatedAt: now, result: null, errorReason: null }
      await agentStore.createRunAtomic({ run, config: { execution } as never, inputRevision: record.revision,
        userMessage: { id: `user-${runId}`, sessionId: session.id, runId, role: 'user', content: run.input, createdAt: now, recordId: '0' },
        createdEvent: { type: 'run.created', timestamp: now, runId, seq: 1, data: { runId, sessionId: session.id, inputRef } },
      }, { channel: execution.origin.kind === 'channel', mcp: false })
    }
    const complete = (runId: string, result: string) => agentStore.transitionRunStatus({ runId, fromStatuses: ['running'],
      toStatus: 'completed', event: { type: 'run.completed', timestamp: now, runId, seq: 0, data: { result } } })
    const receive = async (id: string, user: string) => {
      const peer = { kind: 'direct', id: user } as const
      const route = restoreChannelRoute('main', { channelType: 'wecom', accountId: 'bot', peer, sessionKey })
      channelStore.applyInbound({ recordId: id, receivedAt: now, route, newSession: session, queueLimit: 20,
        expectedCurrentSessionId: session.id, targetSessionId: session.id, admission: 'accepted',
        message: { kind: 'input', channelType: 'wecom', accountId: 'bot', peer, senderId: user, externalMessageId: id, input: id } })
      const claim = await channelStore.claimNextQueued({ sessionId: session.id, channelType: 'wecom', accountId: 'bot',
        updatedAt: '2026-12-17T00:00:01.000Z' })
      await start(id, claim!.eventId!, { version: 1, baseSessionKey: sessionKey, runtimeKey: route.runtimeKey, dmScope: 'main',
        origin: { kind: 'channel', channelType: 'wecom', accountId: 'bot', peer, senderId: user, inboundMessageId: id } })
      await complete(id, '历史回答')
    }
    await receive('a1', 'a')
    await receive('a2', 'a')
    await receive('b1', 'b')
    const targets = (inboxId?: string) => channelStore.webReplyTargets(session.id, () => true, inboxId)
    expect(targets().map((item) => item.inboxId)).toEqual(['b1', 'a2'])
    expect(channelStore.webReplyTargets(session.id, (_session, _target, sender) => sender === 'a')).toHaveLength(1)
    const scheduler = new SessionInputService({ getDatabase: () => db } as never,
      { assertSessionUsableWithinAdmission: async () => session, notifyEventsCommitted: () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({} as never), () => false, vi.fn(), {
        failBeforeRun: vi.fn(), webReplyTargets: (_agent, _session, _operator, inboxId) => targets(inboxId),
      })
    const origin = { kind: 'web', operatorId: 'operator', targetInboxId: 'a1' } as const
    const input = { input: 'Web 原文' }
    await expect(scheduler.submit(session.id, input, 'key', { ...origin, targetInboxId: 'other' }))
      .rejects.toMatchObject({ code: 'CHANNEL_ROUTE_INVALID' })
    const ref = await scheduler.submit(session.id, input, 'key', origin)
    expect(await scheduler.submit(session.id, input, 'key', origin)).toBe(ref)
    await expect(scheduler.submit(session.id, input, 'key', { ...origin, targetInboxId: 'b1' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    await expect(scheduler.cancel(session.id, ref, 1, 'other')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(inputs.snapshot(session.id, true).inputs[0]?.replyTarget?.peer.id).toBe('a')
    db.transaction(() => { inputs.claim(ref, 1); inputs.recover() })()
    expect(inputs.queue(session.id)?.pausedReason).toBeNull()
    db.transaction(() => inputs.claim(ref, inputs.get(ref).record.revision))()
    const execution = { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey, origin } as const
    await expect(start('web', ref, { ...execution, origin: { ...origin, targetInboxId: 'b1' } }))
      .rejects.toMatchObject({ code: 'CHANNEL_ROUTE_INVALID' })
    await start('web', ref, execution)
    expect((await agentStore.getRun('web'))?.execution).toEqual(execution)
    await complete('web', '新回答')
    const outputs = await channelStore.listPendingOutputs('a1')
    expect(outputs.map(({ message }) => message.deliveryKey)).toEqual(['final:a1', 'web-final:web'])
    expect(outputs[1]?.webReply).toEqual({ operatorId: 'operator', runId: 'web', result: '新回答' })
    expect(await channelStore.listPendingOutputs('a1', 1)).toEqual([outputs[0]])

    // 离线期间先后产生 a1、a2、b1 和回复 a1 的 Web 回答。后者须等待 a2，b1 可独立发送。
    const version = ({ message }: typeof outputs[number]) => ({ agentId: 'main', inboxId: message.inboxId,
      messageId: message.id, contentVersion: message.contentVersion })
    const first = version(outputs[0]!)
    const second = version((await channelStore.listPendingOutputs('a2'))[0]!)
    const independent = version((await channelStore.listPendingOutputs('b1'))[0]!)
    const web = version(outputs[1]!)
    expect(await channelStore.beginSending(second, now)).toBeNull()
    const attemptId = await channelStore.beginSending(first, now)
    expect(attemptId).toBeTruthy()
    expect(await channelStore.beginSending(second, now)).toBeNull()
    const independentAttempt = await channelStore.beginSending(independent, now)
    expect(independentAttempt).toBeTruthy()
    expect(await channelStore.completeDeliveryAttempt({ ...independent, attemptId: independentAttempt, updatedAt: now, status: 'sent' })).toBe(true)
    expect(await channelStore.completeDeliveryAttempt({ ...first, attemptId, updatedAt: now, status: 'sent' })).toBe(true)
    expect((await channelStore.listDeliverySources()).map(({ id }) => id)).toEqual(['a2', 'a1'])
    expect(await channelStore.beginSending(web, now)).toBeNull()
    const secondAttempt = await channelStore.beginSending(second, now)
    expect(await channelStore.completeDeliveryAttempt({ ...second, attemptId: secondAttempt, updatedAt: now, status: 'sent' })).toBe(true)
    expect((await channelStore.listDeliverySources()).map(({ id }) => id)).toEqual(['a1'])
    expect(inputs.snapshot(session.id, true).replies).toMatchObject([{ runId: 'web', status: 'pending', peer: { id: 'a' } }])
    const webOnly = { kind: 'web', operatorId: 'operator' } as const
    const noTarget = await scheduler.submit(session.id, input, 'no-target', webOnly)
    db.transaction(() => inputs.claim(noTarget, 1))()
    await start('web-only', noTarget, { ...execution, origin: webOnly })
    await complete('web-only', '只在 Web 显示')
    const failed = await scheduler.submit(session.id, input, 'failed', origin)
    db.transaction(() => inputs.claim(failed, 1))()
    await start('web-failed', failed, execution)
    await agentStore.transitionRunStatus({ runId: 'web-failed', fromStatuses: ['running'], toStatus: 'failed',
      event: { type: 'run.failed', runId: 'web-failed', seq: 0, timestamp: now, data: { errorReason: 'MODEL_TIMEOUT' } } })
    expect(inputs.replyStatuses(session.id, ['web-only', 'web-failed'])).toEqual([])
    expect(inputs.snapshot(session.id, true).latestRunId).toBe('web-failed')
    expect((await agentStore.listSessionSummaries())[0]?.channel).toBe('wecom')
    const inFlight = await scheduler.submit(session.id, input, 'in-flight', origin)
    db.transaction(() => inputs.claim(inFlight, 1))()
    await start('in-flight', inFlight, execution)
    db.transaction(() => replaceSessionRoute(db, session.id, { ...session, id: 'next' }))()
    await complete('in-flight', '重置后才完成')
    expect(inputs.replyStatuses(session.id, ['in-flight'])[0]?.status).toBe('cancelled')
    expect(targets()).toEqual([])
    expect(await scheduler.submit(session.id, input, 'key', origin)).toBe(ref)
    await expect(scheduler.submit(session.id, input, 'new-key', origin)).rejects.toMatchObject({ code: 'CHANNEL_ROUTE_INVALID' })
    expect(inputs.replyStatuses(session.id, ['web'])[0]?.status).toBe('cancelled')
    expect(await channelStore.listPendingOutputs('a1')).toEqual([])
  })

  it('外部会话中未选择同步的 Web 输入逐条调度，不合并、不跨过渠道队首', async () => {
    const { db, inputs, channelStore } = createAgentDb()
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'bot',
      peer: { kind: 'direct', id: 'a' }, dmScope: 'main' })
    const session = { id: 'shared', agentId: 'main', sessionKey, status: 'active', createdAt: '2026-12-17T00:00:00.000Z' } as Session
    db.transaction(() => replaceSessionRoute(db, null, session))()
    const start = vi.fn(async (_input: StartRunInput) => { throw Object.assign(new Error('model missing'), { code: 'MODEL_NOT_FOUND' }) })
    const scheduler = new SessionInputService({ getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] } as never,
      { getSession: async () => session, assertSessionUsableWithinAdmission: async () => session,
        subscribeEvents: () => () => undefined, notifyEventsCommitted: () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({ start }) as never, () => false, vi.fn())
    const origin = { kind: 'web', operatorId: 'operator' } as const
    const first = await scheduler.submit(session.id, { input: 'first' }, 'one', origin)
    const peer = { kind: 'direct', id: 'a' } as const
    const { record } = channelStore.applyInbound({ recordId: 'inbound', receivedAt: session.createdAt, newSession: session,
      route: restoreChannelRoute('main', { channelType: 'wecom', accountId: 'bot', peer, sessionKey }),
      queueLimit: 20, expectedCurrentSessionId: session.id, targetSessionId: session.id, admission: 'accepted',
      message: { kind: 'input', channelType: 'wecom', accountId: 'bot', peer, senderId: 'a', externalMessageId: 'ext', input: '企微' } })
    const second = await scheduler.submit(session.id, { input: 'second' }, 'two', origin)
    scheduler.installChannelDriver(async () => {
      await channelStore.failBeforeRun({ agentId: 'main', messageId: record.id, outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: session.createdAt })
    }, () => true)
    vi.useFakeTimers()
    try {
      scheduler.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(start.mock.calls[0]?.[0]).toMatchObject({ inputRef: first, input: 'first', execution: { origin } })
      expect(inputs.head(session.id)).toBe(record.eventId)
      expect(inputs.queue(session.id)?.pausedReason).toBeNull()
      await vi.advanceTimersByTimeAsync(250)
      expect(inputs.head(session.id)).toBe(second)
      await vi.advanceTimersByTimeAsync(250)
      expect(start.mock.calls[1]?.[0]).toMatchObject({ inputRef: second, input: 'second', execution: { origin } })
    } finally {
      await scheduler.stop()
      vi.useRealTimers()
    }
  })

  it('渠道启动遇到背压时合并释放通知，下一轮才重试原队首', async () => {
    const { db, agentStore, channelStore } = createAgentDb()
    const receivedAt = '2026-12-17T00:00:00.000Z'
    const peer = { kind: 'direct', id: 'user-a' } as const
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1', peer, dmScope: 'main' })
    const session: Session = { id: 'session-a', agentId: 'main', sessionKey, createdAt: receivedAt,
      status: 'active', projectId: null, mode: 'normal' }
    const route = restoreChannelRoute('main', { channelType: 'wecom', accountId: 'acc-1', peer, sessionKey })
    const { record } = channelStore.applyInbound({
      message: { kind: 'input', channelType: 'wecom', accountId: 'acc-1', peer, senderId: peer.id, externalMessageId: 'ext-1', input: 'hello' },
      recordId: 'msg-a', receivedAt, route, newSession: session, queueLimit: 20, admission: 'accepted',
      expectedCurrentSessionId: null, targetSessionId: session.id,
    })
    const requeueError = Object.assign(new Error('requeue failed'), { code: 'STORAGE_WRITE_FAILED' })
    const onError = vi.fn()
    const scheduler = new SessionInputService({ getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] } as never,
      { getSession: async () => session, assertSessionUsableWithinAdmission: async () => session,
        subscribeEvents: () => () => undefined, notifyEventsCommitted: () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({} as never), () => false, onError)
    const attempts: StartRunInput[] = []
    const orchestrator = new ChannelOrchestrator(agentStore as never, {
      peekNextQueued: (_agentId: string, id: string) => channelStore.peekNextQueued(id),
      claimNextQueued: (input: Parameters<AgentChannelStore['claimNextQueued']>[0]) => channelStore.claimNextQueued(input),
      getInboundById: (_agentId: string, id: string) => channelStore.getInboundById(id),
      requeueStarting: async (_agentId: string, id: string, now: string) => {
        if (attempts.length === 2) throw requeueError
        return channelStore.requeueStarting(id, now)
      },
    } as never, {
      start: async (input: StartRunInput) => {
        attempts.push(input)
        // 模拟 Runtime 在失败时释放准备占用，限制通知次数以便回归时测试也能结束。
        if (attempts.length <= 3) scheduler.available(input.sessionId)
        throw Object.assign(new Error('backpressure'), { code: 'STORAGE_BACKPRESSURE' })
      },
    } as never, {} as never,
    new Map([['wecom\u0000acc-1', { identity: route, accessPolicy: { allows: () => true } } as never]]),
    { now: () => '2026-12-17T00:00:01.000Z' })
    scheduler.installChannelDriver((current) => orchestrator.driveSession(current), () => true)

    vi.useFakeTimers()
    try {
      scheduler.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toHaveLength(1)
      expect(await channelStore.peekNextQueued(session.id)).toMatchObject({ id: record.id, status: 'queued' })
      scheduler.capacityAvailable()
      await vi.advanceTimersByTimeAsync(249)
      expect(attempts).toHaveLength(1)

      // 第二次回队失败保留认领，下一轮回收后继续处理同一输入。
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toHaveLength(2)
      expect(onError).toHaveBeenCalledWith(requeueError)
      expect(await channelStore.getInboundById(record.id)).toMatchObject({ status: 'starting' })
      await vi.advanceTimersByTimeAsync(250)
      expect(attempts).toHaveLength(3)
      expect(attempts[2]).toMatchObject({ inputRef: record.eventId, input: 'hello', idempotencyKey: attempts[0]!.idempotencyKey })
      expect(await channelStore.peekNextQueued(session.id)).toMatchObject({ id: record.id, status: 'queued' })
      expect(onError).toHaveBeenCalledTimes(1)
    } finally {
      await scheduler.stop()
      vi.useRealTimers()
    }
  })

  it('从持久队列补扫时，回收孤立认领且不等待另一 Session 的调度退出', async () => {
    const { db, inputs } = createAgentDb()
    const now = '2026-12-17T00:00:00.000Z'
    const sessions = new Map(['a','b'].map((id) => {
      const session = { id: 'session-' + id, agentId: 'main', createdAt: now, status: 'active',
        sessionKey: buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
          peer: { kind: 'direct', id }, dmScope: 'per-channel-peer' }) } as Session
      const { queuedEventId } = seedSessionAndRun(db, inputs, { sessionId: session.id, sessionKey: session.sessionKey,
        runId: 'run-' + id, createdAt: now,
        queuedInput: { id: 'message-' + id, text: 'text-' + id, peerKind: 'direct', peerId: id, senderId: id, receivedAt: now } })
      if (id === 'a') db.transaction(() => inputs.claim(queuedEventId!, inputs.get(queuedEventId!).record.revision))()
      return [session.id, { session, ref: queuedEventId! }]
    }))
    const findSession = async (id: string) => sessions.get(id)?.session
    const scheduler = new SessionInputService({ getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] } as never,
      { getSession: findSession, assertSessionUsableWithinAdmission: findSession,
        subscribeEvents: () => () => undefined, notifyEventsCommitted: () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({} as never), () => false, () => undefined)
    let release!: () => void
    const holdFirst = new Promise<void>((resolve) => { release = resolve })
    const entered: string[] = []
    scheduler.installChannelDriver(async (session) => {
      entered.push(session.id)
      if (session.id === 'session-a') await holdFirst
    }, () => true)
    try {
      scheduler.start()
      await vi.waitFor(() => expect(entered).toEqual(expect.arrayContaining(['session-a', 'session-b'])))
      expect(scheduler.isSessionActive('session-a')).toBe(true)
      expect(inputs.get(sessions.get('session-a')!.ref).record.state).toBe('queued')
    } finally { release(); await scheduler.stop() }
  })

  it('同群同发送者换机器人后仍排队，来源完整匹配的群消息才可引导', async () => {
    const { db, inputs } = createAgentDb()
    const now = '2026-12-17T00:00:00.000Z'
    const peer = { kind: 'group', id: 'group-1' } as const
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1', peer, dmScope: 'main' })
    const session = { id: 'sess-group', agentId: 'main', sessionKey, createdAt: now, status: 'active' } as Session
    const { queuedEventId } = seedSessionAndRun(db, inputs, { sessionId: session.id, sessionKey, runId: 'run-a', createdAt: now,
      queuedInput: { id: 'msg-other-bot', text: '来自同群的另一个机器人', senderId: 'user-a',
        peerKind: 'group', peerId: peer.id, receivedAt: now, accountId: 'acc-2' } })
    const run = { id: 'run-a', status: 'running', sessionId: session.id, input: 'hello',
      execution: { origin: { kind: 'channel', channelType: 'wecom', accountId: 'acc-1', peer, senderId: 'user-a' } } }
    const scheduler = new SessionInputService({ getDatabase: () => db } as never,
      { getRun: async () => run, assertSessionUsableWithinAdmission: async () => session,
        notifyEventsCommitted: () => undefined } as never, new StorageCoordinator(), {} as never, () => ({} as never),
      () => true, () => undefined)

    const ref = queuedEventId!
    await expect(scheduler.claimSteer(run.id, ref, inputs.get(ref, session.id).record.revision)).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' })
    expect(inputs.get(ref, session.id).record.state).toBe('queued')

    // 消息保持原顺序；模拟另一个由本 Run 发起账号处理的会话边界。
    const own = { ...run.execution.origin, accountId: 'acc-2' }
    run.execution.origin = own
    await expect(scheduler.claimSteer(run.id, ref, inputs.get(ref, session.id).record.revision))
      .resolves.toMatchObject({ inputRef: ref, record: { state: 'dispatching', delivery: 'steer', runId: run.id } })
  })

  it('自动接续只更新中断状态，显式中断事件才登记渠道通知', async () => {
    const { db, agentStore, channelStore, inputs } = createAgentDb()
    const sessionId = 'session-a', runId = 'run-a', now = '2026-12-17T00:00:00.000Z'
    const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'direct', id: 'user-a' }, dmScope: 'main' })
    const { queuedEventId } = seedSessionAndRun(db, inputs, { sessionId, sessionKey, runId, createdAt: now,
      queuedInput: { id: 'msg-a', text: 'hello', senderId: 'user-a', peerKind: 'direct', peerId: 'user-a', receivedAt: now } })
    const inputRef = queuedEventId!
    db.transaction(() => {
      inputs.claim(inputRef, 1)
      db.prepare("UPDATE run_events SET data = ? WHERE run_id = ? AND type = 'run.created'")
        .run(JSON.stringify({ runId, sessionId, inputRef }), runId)
      const message = { id: 'user-message', sessionId, runId, role: 'user' as const, content: 'hello', createdAt: now }
      const append = db.prepare('INSERT INTO run_events (session_id,run_id,seq,type,timestamp,data) VALUES (?,?,?,?,?,?)')
      const sourceRef = String(append.run(sessionId, runId, null, 'custom.host_message', now, JSON.stringify({ data: message })).lastInsertRowid)
      const commitRef = String(append.run(sessionId, runId, 2, 'message.committed', now, JSON.stringify({ inputRef,
        messageCommit: { role: 'user', messageId: message.id, sourceRef } })).lastInsertRowid)
      inputs.consume(inputRef, { ...message, recordId: sourceRef }, commitRef)
    })()

    expect(await agentStore.transitionRunStatus({ runId, fromStatuses: ['running'], toStatus: 'interrupted' })).toBe(true)
    expect(await agentStore.getLastEventSeq(runId)).toBe(2)
    expect(await channelStore.listPendingOutputs('msg-a')).toEqual([])

    await agentStore.transitionRunStatus({ runId, fromStatuses: ['interrupted'], toStatus: 'running',
      event: { runId, seq: 0, type: 'run.status_changed', timestamp: now, data: { from: 'interrupted', to: 'running' } } })
    await agentStore.transitionRunStatus({ runId, fromStatuses: ['running'], toStatus: 'interrupted',
      event: { runId, seq: 0, type: 'run.status_changed', timestamp: now, data: { from: 'running', to: 'interrupted' } } })
    expect(await channelStore.listPendingOutputs('msg-a')).toMatchObject([{ message: { contentKind: 'interruption_notice' } }])
  })

  it('never pauses shared main/group sessions on stop or fail, while local and per-channel-peer sessions keep pausing', async () => {
    const { db, agentStore, inputs } = createAgentDb()
    const t0 = '2026-12-17T00:00:00.000Z'

    const sharedMainKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'direct', id: 'user-a' }, dmScope: 'main' })
    const sharedGroupKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'acc-1',
      peer: { kind: 'group', id: 'group-1' }, dmScope: 'main' })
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
    const { db, agentStore, channelStore, inputs } = createAgentDb()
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
      db.prepare(`INSERT INTO channel_inbox_messages (id, seq, message_kind, channel_type, account_id, message_id,
        peer_kind, peer_id, sender_id, session_id, event_id, received_at)
        VALUES ('msg-a-steer', ?, 'text', 'wecom', 'acc-1', 'ext-steer-a', 'direct', 'user-a', 'user-a', 'sess-shared', ?, ?)`)
        .run(nextChannelSequence(db, 'channel_inbox_messages'), BigInt(ref), new Date(nowMs + 100).toISOString())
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
      {
        peekNextQueued: (_agentId: string, id: string) => channelStore.peekNextQueued(id),
        claimNextQueued: (input: Parameters<AgentChannelStore['claimNextQueued']>[0]) => channelStore.claimNextQueued(input),
        bindRunAtomic: (input: Parameters<AgentChannelStore['bindRunAtomic']>[0]) => channelStore.bindRunAtomic(input),
        getInboundById: (_agentId: string, id: string) => channelStore.getInboundById(id),
      } as never,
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
            db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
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
      },
    )

    // 经过 5 秒后 A 取消并落终态，但物理执行器尚未退出（sessionGate 仍被 run-a 占用）。
    nowMs += 5_000
    db.transaction(() => {
      requestRunCancellation(db, 'run-a', new Date(nowMs).toISOString(), 'USER_CANCELLED')
      db.prepare(`UPDATE runs SET status = 'cancelled', updated_at = ? WHERE id = 'run-a'`).run(new Date(nowMs).toISOString())
    })()
    // 模拟 settled 回收未送达渠道 steer（原渠道消息标记失败、底层输入取消、队列不暂停）。
    await channelStore.failBeforeRun({ agentId: 'main', messageId: 'msg-a-steer', outcomeCode: 'CHANNEL_ROUTE_INVALID', updatedAt: new Date(nowMs).toISOString() })
    db.transaction(() => inputs.releaseRun('run-a'))()
    expect(await channelStore.getInboundById('msg-a-steer')).toMatchObject({ status: 'failed', resultCode: null })
    expect(inputs.get(steerEventId, 'sess-shared').record.state).toBe('cancelled')
    expect(inputs.queue('sess-shared')?.pausedReason).toBeNull()

    const scheduler = new SessionInputService({ getDatabase: () => db, listDatabases: () => [{ agentId: 'main' }] } as never,
      { getSession: async (id: string) => ({ id, sessionKey, agentId: 'main' }), subscribeEvents: () => () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({} as never), () => false, () => undefined)
    scheduler.installChannelDriver((session) => orchestrator.driveSession(session), () => true)
    try {
      // 槽位可用但旧执行器尚未退出，B 仍不得启动。
      capacityBlocked = false
      scheduler.start()
      await scheduler.wakeSession('main', 'sess-shared')
      expect(started).toHaveLength(0)

      // 物理执行器已退出但没有可用的并发槽，保留 B 的原输入。
      capacityBlocked = true
      sessionGate.release('run-a', 'sess-shared')
      concurrencyGate.release('run-a')
      await scheduler.wakeSession('main', 'sess-shared')
      expect(started).toHaveLength(0)
      expect((await channelStore.peekNextQueued('sess-shared'))?.id).toBe('msg-b')

      // 容量通知唤醒 B；同 Session 无需等上一条回复的 ACK。
      capacityBlocked = false
      scheduler.capacityAvailable()
      await vi.waitFor(() => expect(started).toHaveLength(1))
    } finally { await scheduler.stop() }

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
    expect(await channelStore.listPendingOutputs('msg-b')).toHaveLength(0)
    expect(await agentStore.transitionRunStatus({ runId: 'run-b', fromStatuses: ['running'], toStatus: 'completed',
      event: { runId: 'run-b', seq: 0, type: 'run.completed', timestamp: new Date(nowMs).toISOString(), data: { result: '给 B 的正式答复' } } })).toBe(true)
    const [delivery] = await channelStore.listPendingOutputs('msg-b')
    expect(delivery).toMatchObject({ source: { id: 'msg-b', senderId: 'user-b' }, message: { contentKind: 'final_text', deliveryKey: 'final:run-b', contentVersion: 1 } })
    expect(channelStore.getRunDeliveryEvent('sess-shared', 'run-b', delivery!.message.contentRef!)).toMatchObject({ data: { result: '给 B 的正式答复' } })
  })
})
