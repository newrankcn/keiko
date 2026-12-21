import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { nextChannelSequence } from '../src/infrastructure/database/sqlite-channel-messages.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { SessionInputService } from '../src/infrastructure/session-input-service.js'
import { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { buildChannelSessionKey } from '@keiko/protocol'

const databases: Database.Database[] = []

function createStore() {
  const db = new Database(':memory:')
  databases.push(db)
  migrateStorage(db, 'agent')
  const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'account-1',
    peer: { kind: 'group', id: 'group-1' }, dmScope: 'main' })
  db.prepare('INSERT INTO sessions(id,session_key,agent_id,created_at) VALUES (?,?,?,?)')
    .run('session-1', sessionKey, 'main', '2026-12-17T00:00:00.000Z')
  const inputs = new SqliteSessionInputs(db)
  const store = new AgentChannelStore({ getDatabase: () => db } as never, 'main')
  return { db, inputs, store }
}

function enqueueChannelInput(
  db: Database.Database,
  inputs: SqliteSessionInputs,
  id: string,
  input: string,
  receivedAt: number,
  options: { senderId?: string; peerId?: string } = {},
): void {
  const timestamp = new Date(receivedAt).toISOString()
  db.transaction(() => {
    const eventId = inputs.enqueue('session-1', { input }, `key-${id}`, 20, timestamp)
    db.prepare(`INSERT INTO channel_inbox_messages(id,seq,message_kind,channel_type,account_id,message_id,
      peer_kind,peer_id,sender_id,session_id,event_id,received_at)
      VALUES(?,?,'text','wecom','account-1',?,'group',?,?, 'session-1',?,?)`)
      .run(id, nextChannelSequence(db, 'channel_inbox_messages'), `external-${id}`, options.peerId ?? 'group-1',
        options.senderId ?? 'sender-1', BigInt(eventId), timestamp)

  }).immediate()
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

describe('AgentChannelStore.claimNextQueued debounce boundary', () => {
  it('does not merge separate windows even when delayed polling sees both at once', async () => {
    const { db, inputs, store } = createStore()
    const firstAt = Date.parse('2026-12-17T00:00:00.000Z')
    enqueueChannelInput(db, inputs, 'one', 'first', firstAt)
    enqueueChannelInput(db, inputs, 'two', 'second', firstAt + 800)

    const claimed = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(firstAt + 10_000).toISOString() })

    expect(claimed).toMatchObject({ id: 'one', input: 'first', status: 'starting' })
    expect(await store.peekNextQueued('session-1')).toMatchObject({ id: 'two', input: 'second', status: 'queued' })
  })

  it('merges same-sender text in one window, but stops at a different sender', async () => {
    const { db, inputs, store } = createStore()
    const firstAt = Date.parse('2026-12-17T00:00:00.000Z')
    enqueueChannelInput(db, inputs, 'one', 'first', firstAt)
    enqueueChannelInput(db, inputs, 'two', 'second', firstAt + 300)
    enqueueChannelInput(db, inputs, 'three', 'other', firstAt + 500, { senderId: 'sender-2' })

    const claimed = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(firstAt + 1_100).toISOString() })

    expect(claimed).toMatchObject({ id: 'two', input: 'first\nsecond', status: 'starting' })
    expect(await store.peekNextQueued('session-1')).toMatchObject({ id: 'three', input: 'other', status: 'queued' })
  })

  it('enforces exact 800ms quiet window, 2500ms max wait, and control isolation', async () => {
    const { db, inputs, store } = createStore()
    const t0 = Date.parse('2026-12-17T00:00:00.000Z')
    enqueueChannelInput(db, inputs, 'm1', 'a', t0)
    enqueueChannelInput(db, inputs, 'm2', 'b', t0 + 300)
    enqueueChannelInput(db, inputs, 'm3', 'c', t0 + 600)

    expect(await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t0 + 1_399).toISOString() })).toBeNull()
    const claimed = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t0 + 1_400).toISOString() })
    expect(claimed).toMatchObject({ id: 'm3', input: 'a\nb\nc', status: 'starting' })

    expect(await store.findAcceptance('wecom', 'account-1', 'external-m1')).toMatchObject({
      record: { id: 'm1', status: 'ignored', resultCode: null },
    })
    const { eventId } = (await store.getInboundById('m1'))!
    expect(inputs.get(eventId!, 'session-1').record).toMatchObject({ state: 'cancelled', errorCode: 'CHANNEL_INPUT_MERGED' })

    // 连续输入触达 2500ms 上限，不早于 2499ms。
    await store.failBeforeRun({ agentId: 'main', messageId: 'm3', outcomeCode: 'MODEL_ERROR', updatedAt: new Date(t0 + 1_400).toISOString() })
    const t1 = t0 + 10_000
    enqueueChannelInput(db, inputs, 'c1', 'x1', t1)
    enqueueChannelInput(db, inputs, 'c2', 'x2', t1 + 700)
    enqueueChannelInput(db, inputs, 'c3', 'x3', t1 + 1_400)
    enqueueChannelInput(db, inputs, 'c4', 'x4', t1 + 2_100)
    expect(await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t1 + 2_499).toISOString() })).toBeNull()
    const capped = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t1 + 2_500).toISOString() })
    expect(capped).toMatchObject({ id: 'c4', input: 'x1\nx2\nx3\nx4', status: 'starting' })

    // 控制指令 /compact 不等待防抖且不与前后普通文本合并。
    await store.failBeforeRun({ agentId: 'main', messageId: 'c4', outcomeCode: 'MODEL_ERROR', updatedAt: new Date(t1 + 2_500).toISOString() })
    const t2 = t0 + 20_000
    enqueueChannelInput(db, inputs, 'ctrl', '/compact', t2)
    enqueueChannelInput(db, inputs, 'after-ctrl', 'next text', t2 + 10)
    const controlClaimed = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t2 + 10).toISOString() })
    expect(controlClaimed).toMatchObject({ id: 'ctrl', input: '/compact', status: 'starting' })
    expect(await store.peekNextQueued('session-1')).toMatchObject({ id: 'after-ctrl', input: 'next text', status: 'queued' })
  })

  it('caps merged text at 32 KiB UTF-8 without bypassing the debounce window', async () => {
    const { db, inputs, store } = createStore()
    const t0 = Date.parse('2026-12-17T00:00:00.000Z')
    const chunk = 'a'.repeat(20 * 1024)
    enqueueChannelInput(db, inputs, 'big1', chunk, t0)
    enqueueChannelInput(db, inputs, 'big2', chunk, t0 + 100)

    expect(await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t0 + 799).toISOString() })).toBeNull()
    const first = await store.claimNextQueued({ sessionId: 'session-1', channelType: 'wecom', accountId: 'account-1',
      updatedAt: new Date(t0 + 800).toISOString() })
    expect(first).toMatchObject({ id: 'big1', input: chunk, status: 'starting' })
    expect(await store.peekNextQueued('session-1')).toMatchObject({ id: 'big2', input: chunk, status: 'queued' })
  })

  it('keeps a claimed batch unchanged when capacity makes it return to the queue', async () => {
    const { db, inputs, store } = createStore()
    const at = Date.parse('2026-12-17T00:00:00.000Z')
    const time = (offset: number) => new Date(at + offset).toISOString()
    const claim = (offset: number) => store.claimNextQueued({ channelType: 'wecom', accountId: 'account-1', sessionId: 'session-1', updatedAt: time(offset) })
    enqueueChannelInput(db, inputs, 'one', 'first', at)
    enqueueChannelInput(db, inputs, 'two', 'second', at + 250)
    const first = await claim(1_050)
    expect(first).toMatchObject({ id: 'two', input: 'first\nsecond' })
    await store.requeueStarting('two', time(1_050))
    enqueueChannelInput(db, inputs, 'next', 'new', at + 750)
    expect(await claim(1_050)).toMatchObject({ id: 'two', input: 'first\nsecond' })
    expect(inputs.get(first!.eventId!).record.channelBatch?.readyAt).toBe(time(1_050))
    expect(await store.peekNextQueued('session-1')).toMatchObject({ id: 'next' })
  })

  it('round-robins queued sessions across multiple agent databases', async () => {
    const first = createStore()
    const second = createStore()
    const t0 = Date.parse('2026-12-17T00:00:00.000Z')
    const sessionKey2 = buildChannelSessionKey({ agentId: 'ops', channel: 'wecom', accountId: 'account-1',
      peer: { kind: 'group', id: 'group-2' }, dmScope: 'main' })
    second.db.prepare('INSERT INTO sessions(id,session_key,agent_id,created_at) VALUES (?,?,?,?)')
      .run('session-2', sessionKey2, 'ops', '2026-12-17T00:00:00.000Z')
    enqueueChannelInput(first.db, first.inputs, 'a1', 'hello', t0)
    second.db.transaction(() => {
      const eventId = second.inputs.enqueue('session-2', { input: 'world' }, 'key-b1', 20, new Date(t0).toISOString())
      second.db.prepare(`INSERT INTO channel_inbox_messages(id,seq,message_kind,channel_type,account_id,message_id,
        peer_kind,peer_id,sender_id,session_id,event_id,received_at)
        VALUES('b1',1,'text','wecom','account-1','external-b1','group','group-2','sender-2','session-2',?,?)`)
        .run(BigInt(eventId),new Date(t0).toISOString())

    }).immediate()

    const scheduler = new SessionInputService(
      {
        listDatabases: () => [{ agentId: 'main' }, { agentId: 'ops' }],
        getDatabase: (agentId: string) => agentId === 'main' ? first.db : second.db,
      } as never,
      { getSession: async (id: string) => id === 'session-1'
        ? { id, agentId: 'main', sessionKey: buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'account-1',
          peer: { kind: 'group', id: 'group-1' }, dmScope: 'main' }) }
        : { id, agentId: 'ops', sessionKey: sessionKey2 },
      subscribeEvents: () => () => undefined } as never,
      new StorageCoordinator(), {} as never, () => ({} as never), () => false, () => undefined,
    )
    const visits: string[] = []
    scheduler.installChannelDriver(async (session) => { visits.push(session.id) }, () => true)
    try {
      scheduler.start()
      await vi.waitFor(() => expect(visits).toEqual(['session-1', 'session-2']))
      visits.length = 0
      scheduler.capacityAvailable()
      await vi.waitFor(() => expect(visits).toEqual(['session-1', 'session-2']))
      visits.length = 0
      scheduler.capacityAvailable()
      await vi.waitFor(() => expect(visits).toEqual(['session-2', 'session-1']))
    } finally { await scheduler.stop() }
  })
})
