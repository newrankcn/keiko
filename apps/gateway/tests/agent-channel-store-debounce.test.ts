import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { ChannelStorageFacade } from '../src/channels/channel-storage-facade.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'
import { buildChannelSessionKey } from '@keiko/protocol'

const databases: Database.Database[] = []

function createStore() {
  const db = new Database(':memory:')
  databases.push(db)
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, agent_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE run_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER,
      type TEXT NOT NULL, data_id TEXT, timestamp TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE channel_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, direction INTEGER NOT NULL,
      kind TEXT NOT NULL, reply_to_id TEXT, channel_type TEXT NOT NULL, account_id TEXT NOT NULL, message_id TEXT NOT NULL,
      peer_kind TEXT NOT NULL, peer_id TEXT NOT NULL, sender_id TEXT, session_id TEXT, event_id TEXT, status TEXT NOT NULL,
      result_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`)
  const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'account-1',
    peer: { kind: 'group', id: 'group-1' } })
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
    db.prepare(`INSERT INTO channel_messages(id,direction,kind,reply_to_id,channel_type,account_id,message_id,
      peer_kind,peer_id,sender_id,session_id,event_id,status,result_code,created_at,updated_at)
      VALUES(?,0,'text',NULL,'wecom','account-1',?,'group',?,?, 'session-1',?,'queued',NULL,?,?)`)
      .run(id, `external-${id}`, options.peerId ?? 'group-1', options.senderId ?? 'sender-1', eventId, timestamp, timestamp)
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

    const mergedRows = db.prepare(`SELECT id, status, result_code AS resultCode, message_id AS messageId
      FROM channel_messages WHERE id IN ('m1','m2') ORDER BY id`).all()
    expect(mergedRows).toEqual([
      { id: 'm1', status: 'ignored', resultCode: 'CHANNEL_INPUT_MERGED', messageId: 'external-m1' },
      { id: 'm2', status: 'ignored', resultCode: 'CHANNEL_INPUT_MERGED', messageId: 'external-m2' },
    ])
    // 合并后的旧消息仍保留 external message_id 排重锚点。
    expect(await store.findAcceptance('wecom', 'account-1', 'external-m1')).toMatchObject({
      record: { id: 'm1', status: 'ignored', resultCode: 'CHANNEL_INPUT_MERGED' },
    })

    // 连续输入触达 2500ms 上限，不早于 2499ms。
    db.prepare(`UPDATE channel_messages SET status = 'delivered' WHERE id = 'm3'`).run()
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
    db.prepare(`UPDATE channel_messages SET status = 'delivered' WHERE id = 'c4'`).run()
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

  it('round-robins queued sessions across multiple agent databases', async () => {
    const first = createStore()
    const second = createStore()
    const t0 = Date.parse('2026-12-17T00:00:00.000Z')
    const sessionKey2 = buildChannelSessionKey({ agentId: 'ops', channel: 'wecom', accountId: 'account-1',
      peer: { kind: 'group', id: 'group-2' } })
    second.db.prepare('INSERT INTO sessions(id,session_key,agent_id,created_at) VALUES (?,?,?,?)')
      .run('session-2', sessionKey2, 'ops', '2026-12-17T00:00:00.000Z')
    enqueueChannelInput(first.db, first.inputs, 'a1', 'hello', t0)
    second.db.transaction(() => {
      const eventId = second.inputs.enqueue('session-2', { input: 'world' }, 'key-b1', 20, new Date(t0).toISOString())
      second.db.prepare(`INSERT INTO channel_messages(id,direction,kind,reply_to_id,channel_type,account_id,message_id,
        peer_kind,peer_id,sender_id,session_id,event_id,status,result_code,created_at,updated_at)
        VALUES('b1',0,'text',NULL,'wecom','account-1','external-b1','group','group-2','sender-2','session-2',?,'queued',NULL,?,?)`)
        .run(eventId, new Date(t0).toISOString(), new Date(t0).toISOString())
    }).immediate()

    const facade = new ChannelStorageFacade(
      {
        listDatabases: () => [{ agentId: 'main' }, { agentId: 'ops' }],
        getDatabase: (agentId: string) => agentId === 'main' ? first.db : second.db,
      } as never,
      { installChannelRunAdmission: () => undefined } as never,
      {} as never,
      {} as never,
    )

    expect(await facade.listQueuedSessionIds()).toEqual(['session-1', 'session-2'])
    expect(await facade.listQueuedSessionIds()).toEqual(['session-2', 'session-1'])
  })
})
