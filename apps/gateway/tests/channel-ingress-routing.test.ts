import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildChannelRuntimeKey, buildChannelSessionKey, type AcceptChannelInboundInput, type ChannelInboundMessage, type DmScope } from '@keiko/protocol'
import { ChannelIngressCoordinator } from '../src/channels/channel-ingress-coordinator.js'
import { ChannelStorageFacade } from '../src/channels/channel-storage-facade.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { StorageFacade } from '../src/infrastructure/database/storage-facade.js'

const dbs: Database.Database[] = []
const now = '2026-12-19T00:00:00.000Z'
const from: ChannelInboundMessage = { kind: 'input', channelType: 'wecom', accountId: 'acc-a', externalMessageId: 'event-a',
  peer: { kind: 'direct', id: 'user-a' }, senderId: 'user-a', input: 'hello' }

function fixture() {
  const databases = new Map(['agent-a', 'agent-b'].map((id) => {
    const db = new Database(':memory:')
    dbs.push(db)
    migrateStorage(db, 'agent')
    return [id, db]
  }))
  const coordinator = new ChannelIngressCoordinator({
    getDatabase: (id: string) => databases.get(id),
    listDatabases: () => [...databases.keys()].map((agentId) => ({ agentId })),
  } as never, { assertAgentAvailable: vi.fn(), assertSessionIdUnusedWithinAdmission: vi.fn(), getSessionDeletion: () => null } as never,
  new StorageCoordinator())
  const count = (agentId: string) => databases.get(agentId)!.prepare('SELECT count(*) FROM channel_inbox_messages').pluck().get()
  return { coordinator, databases, count }
}

function receipt(agentId: string, id: string, message: ChannelInboundMessage = from, dmScope: DmScope = 'main'): AcceptChannelInboundInput {
  const key = { agentId, channel: message.channelType, accountId: message.accountId, peer: message.peer, dmScope }
  return { message, recordId: id, receivedAt: now, newSessionId: 'sess-' + id,
    limits: { maxQueuedPerSession: 10, maxQueuedGlobal: 20, maxNoRunTerminalPerAccount: 20, maxNoRunTerminalGlobal: 20 },
    resolveRoute: () => ({ agentId, channelType: message.channelType, accountId: message.accountId, peer: message.peer,
      baseSessionKey: buildChannelSessionKey(key), runtimeKey: buildChannelRuntimeKey(key), dmScope }) }
}

/** 构造已提交正式输入的执行段，确保停止指令按真实的原收件和事件定位。 */
function bindActiveRun(db: Database.Database, sessionId: string, inputRef: string, runId: string) {
  const inputs = new SqliteSessionInputs(db)
  db.transaction(() => {
    const { record } = inputs.get(inputRef, sessionId)
    inputs.claim(inputRef, record.revision)
    db.prepare("INSERT INTO runs (id,session_id,status,created_at,updated_at) VALUES (?,?,'running',?,?)").run(runId, sessionId, now, now)
    const append = db.prepare('INSERT INTO run_events (session_id,run_id,seq,type,timestamp,data) VALUES (?,?,?,?,?,?)')
    append.run(sessionId, runId, 1, 'run.created', now, JSON.stringify({ inputRef }))
    const message = { id: 'message-' + runId, sessionId, runId, role: 'user' as const, content: record.input!, createdAt: now }
    const sourceRef = String(append.run(sessionId, runId, null, 'custom.host_message', now, JSON.stringify({ data: message })).lastInsertRowid)
    const commitRef = String(append.run(sessionId, runId, 2, 'message.committed', now,
      JSON.stringify({ inputRef, messageCommit: { role: 'user', messageId: message.id, sourceRef } })).lastInsertRowid)
    inputs.consume(inputRef, { ...message, recordId: sourceRef }, commitRef)
  }).immediate()
}

afterEach(() => { for (const db of dbs.splice(0)) if (db.open) db.close() })

describe('渠道先排重再选择 Agent', () => {
  it('并发重复跨路由只产生一个收件；同一用户的新消息可以路由另一 Agent', async () => {
    const { coordinator, count } = fixture()
    const resolveRoute = vi.fn(receipt('agent-b', 'in-b').resolveRoute)
    const [a, duplicate] = await Promise.all([
      coordinator.accept(receipt('agent-a', 'in-a')),
      coordinator.accept({ ...receipt('agent-b', 'in-b'), resolveRoute }),
    ])
    expect(a).toMatchObject({ kind: 'persisted', created: true, record: { id: 'in-a', agentId: 'agent-a', sessionId: 'sess-in-a' } })
    expect(duplicate).toMatchObject({ kind: 'persisted', created: false, record: { id: 'in-a', agentId: 'agent-a', sessionId: 'sess-in-a' } })
    expect(resolveRoute).not.toHaveBeenCalled()
    expect(count('agent-b')).toBe(0)

    const routed = await coordinator.accept(receipt('agent-b', 'in-c', { ...from, externalMessageId: 'event-b' }))
    expect(routed).toMatchObject({ kind: 'persisted', created: true, record: { agentId: 'agent-b', sessionId: 'sess-in-c' } })
    expect(count('agent-a')).toBe(1)
    expect(count('agent-b')).toBe(1)
  })

  it('历史库不可读时拒绝在新 Agent 写入；被隔离的旧连接也不能提交', async () => {
    const { coordinator, databases, count } = fixture()
    await coordinator.accept(receipt('agent-a', 'in-a'))
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    await expect(coordinator.accept({ ...receipt('agent-b', 'in-b'), isCurrent: current })).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    databases.get('agent-a')!.close()
    await expect(coordinator.accept(receipt('agent-b', 'in-c'))).rejects.toThrow()
    expect(count('agent-b')).toBe(0)
  })

  it('已知归属的会话检查、队首读取和认领不遍历其他 Agent 库', async () => {
    const { coordinator, databases } = fixture()
    await coordinator.accept(receipt('agent-a', 'in-a'))
    const listDatabases = vi.fn(() => [...databases.keys()].map((agentId) => ({ agentId })))
    const manager = { getDatabase: (id: string) => databases.get(id), listDatabases,
      assertAvailable: () => undefined, isOpen: (id: string) => databases.has(id), isBlocked: () => false } as never
    const admission = new StorageCoordinator()
    const storage = new StorageFacade({} as never, manager, admission, () => false, undefined, undefined, {} as never)
    storage.installSessionDeletions({ find: () => null } as never)
    const messages = new ChannelStorageFacade(manager, storage, admission, coordinator, {} as never)
    listDatabases.mockClear()
    databases.get('agent-b')!.close()

    expect(await storage.getSession('sess-in-a', 'agent-a')).toMatchObject({ id: 'sess-in-a' })
    expect(await messages.peekNextQueued('agent-a', 'sess-in-a')).toMatchObject({ id: 'in-a' })
    expect(await messages.claimNextQueued({ agentId: 'agent-a', sessionId: 'sess-in-a', channelType: 'wecom', accountId: 'acc-a',
      updatedAt: new Date(Date.parse(now) + 3_000).toISOString() })).toMatchObject({ id: 'in-a', status: 'starting' })
    expect(listDatabases).not.toHaveBeenCalled()
  })

  it('切换私信范围和重置指针仅影响新消息，重投仍返回首次会话', async () => {
    const { coordinator } = fixture()
    await coordinator.accept(receipt('agent-a', 'shared'))
    const scoped = (id: string, message: ChannelInboundMessage = { ...from, externalMessageId: id }) =>
      receipt('agent-a', id, message, 'per-account-channel-peer')
    expect(await coordinator.accept(scoped('duplicate', from))).toMatchObject({
      created: false, record: { id: 'shared', sessionId: 'sess-shared', dmScope: 'main' },
    })
    const original = await coordinator.accept(scoped('private-turn'))
    expect(original).toMatchObject({ created: true, record: { sessionId: 'sess-private-turn', dmScope: 'per-account-channel-peer' } })
    expect(await coordinator.accept(scoped('reset', { ...from, kind: 'command', command: 'clear', externalMessageId: 'reset' })))
      .toMatchObject({ created: true, record: { sessionId: 'sess-reset', messageKind: 'session_reset', eventId: null } })
    expect(await coordinator.accept(scoped('following'))).toMatchObject({ created: true, record: { sessionId: 'sess-reset' } })
    expect(await coordinator.accept(scoped('private-turn'))).toMatchObject({
      created: false, record: { sessionId: 'sess-private-turn', status: 'queued' },
    })
  })

  it('重复停止保留首次取消目标和无活动 Run 的结果，不作用于后续 Run', async () => {
    const { coordinator, databases } = fixture()
    const db = databases.get('agent-a')!
    const stop: ChannelInboundMessage = { ...from, kind: 'command', command: 'stop', externalMessageId: 'stop-no-target' }
    expect(await coordinator.accept(receipt('agent-a', 'in-stop-empty', stop))).toMatchObject({
      kind: 'persisted', created: true, record: { resultCode: 'CHANNEL_NO_ACTIVE_RUN', sessionId: null, eventId: null },
    })

    const a = await coordinator.accept(receipt('agent-a', 'in-a'))
    if (a.kind !== 'persisted') throw new Error('expected first receipt')
    bindActiveRun(db, a.record.sessionId!, a.record.eventId!, 'run-a')
    expect(await coordinator.accept(receipt('agent-a', 'in-duplicate-empty', stop))).toMatchObject({
      created: false, record: { id: 'in-stop-empty', resultCode: 'CHANNEL_NO_ACTIVE_RUN', eventId: null },
    })
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-a'").pluck().get()).toBe('running')

    const targeted = { ...stop, externalMessageId: 'stop-run-a' }
    const first = await coordinator.accept(receipt('agent-a', 'in-stop-a', targeted))
    if (first.kind !== 'persisted') throw new Error('expected stop receipt')
    expect(first).toMatchObject({ created: true, commandRunId: 'run-a', record: { resultCode: 'CHANNEL_RUN_STOP_REQUESTED' } })
    expect(first.record.eventId).toBeTruthy()
    db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = 'run-a'").run()
    const b = await coordinator.accept(receipt('agent-a', 'in-b', { ...from, externalMessageId: 'event-b' }))
    if (b.kind !== 'persisted') throw new Error('expected second receipt')
    bindActiveRun(db, b.record.sessionId!, b.record.eventId!, 'run-b')
    expect(await coordinator.accept(receipt('agent-b', 'in-duplicate-a', targeted))).toMatchObject({
      created: false, commandRunId: 'run-a', record: { id: 'in-stop-a', eventId: first.record.eventId },
    })
    expect(db.prepare("SELECT status FROM runs WHERE id = 'run-b'").pluck().get()).toBe('running')
    expect(db.prepare("SELECT run_id FROM run_events WHERE type = 'run.cancel_requested'").pluck().all()).toEqual(['run-a'])
    expect(db.prepare("SELECT delivery_key FROM channel_outbox_messages WHERE content_kind = 'control_notice' ORDER BY seq").pluck().all())
      .toEqual(['control:in-stop-empty', 'control:in-stop-a'])
  })

  it('同一 ID 的 Agent 重建后，已知归属读取只访问当前数据库连接', async () => {
    const { coordinator, databases } = fixture()
    await coordinator.accept(receipt('agent-a', 'in-old'))
    const store = new ChannelStorageFacade({ getDatabase: (agentId: string) => databases.get(agentId),
      isOpen: (agentId: string) => databases.get(agentId)?.open === true, isBlocked: () => false } as never,
    { installChannelRunAdmission: () => undefined, getSessionDeletion: () => null } as never, new StorageCoordinator(), coordinator, {} as never)
    expect(await store.getInboundById('agent-a', 'in-old')).toMatchObject({ id: 'in-old' })

    databases.get('agent-a')!.close()
    const newDb = new Database(':memory:')
    dbs.push(newDb)
    migrateStorage(newDb, 'agent')
    databases.set('agent-a', newDb)
    await coordinator.accept(receipt('agent-a', 'in-new'))
    expect(await store.getInboundById('agent-a', 'in-old')).toBeNull()
    expect(await store.getInboundById('agent-a', 'in-new')).toMatchObject({ id: 'in-new', agentId: 'agent-a' })
  })
})
