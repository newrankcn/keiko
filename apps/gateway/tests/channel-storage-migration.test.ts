import { fileURLToPath } from 'node:url'
import { buildChannelSessionKey } from '@keiko/protocol'
import Database from 'better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { describe, expect, it } from 'vitest'
import { AgentChannelStore } from '../src/channels/agent-channel-store.js'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { nextChannelSequence, readRunDeliveryEvent, saveChannelOutbox } from '../src/infrastructure/database/sqlite-channel-messages.js'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'

const now = '2026-12-19T00:00:00.000Z'
const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL('../drizzle/agent/', import.meta.url)) })

/** 按指定结构版本重放真实迁移账本，仅操作内存库。 */
function previousAgentDb(version: 4 | 5 = 4): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = OFF')
  db.transaction(() => {
    db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC NOT NULL)')
    migrations.slice(0, version).forEach((migration, index) => {
      for (const sql of migration.sql) if (sql.trim()) db.exec(sql)
      db.prepare('INSERT INTO __drizzle_migrations VALUES (?, ?, ?)').run(index + 1, migration.hash, migration.folderMillis)
    })
    db.pragma(`user_version = ${version}`)
  })()
  return db
}

function seedStop(db: Database.Database) {
  db.exec(`INSERT INTO sessions (id,session_key,agent_id,created_at) VALUES ('sess-1','agent:main:test','main','${now}');
    INSERT INTO runs (id,session_id,status,created_at,updated_at) VALUES ('run-a','sess-1','cancelling','${now}','${now}');
    INSERT INTO run_events (id,session_id,run_id,seq,type,timestamp,data)
      VALUES (9007199254740993,'sess-1','run-a',1,'run.cancel_requested','${now}','{"reason":"USER_CANCELLED"}');
    INSERT INTO channel_messages (seq,id,direction,kind,channel_type,account_id,message_id,peer_kind,peer_id,
      sender_id,session_id,event_id,status,result_code,created_at,updated_at)
      VALUES (3,'in-1',0,'command','wecom','account-a','remote-1','direct','peer-a','peer-a','sess-1',
        '9007199254740993','processed','CHANNEL_RUN_STOP_REQUESTED','${now}','${now}');
    INSERT INTO channel_messages (seq,id,direction,kind,reply_to_id,channel_type,account_id,message_id,peer_kind,peer_id,
      status,created_at,updated_at)
      VALUES (4,'out-1',1,'text','in-1','wecom','account-a','out-1','direct','peer-a','sending','${now}','${now}');`)
}

describe('渠道消息迁移与正式发件尝试', () => {
  it('从已分表的 Agent 库升级后，补扫索引覆盖存量排队及认领记录', () => {
    const db = previousAgentDb(5)
    try {
      db.prepare("INSERT INTO sessions (id,session_key,agent_id,created_at) VALUES ('sess-a','agent:main:test','main',?)").run(now)
      const inputs = new SqliteSessionInputs(db)
      const { first, second } = db.transaction(() => {
        const first = inputs.enqueue('sess-a', { input: 'first' }, 'first', 20, now)
        const second = inputs.enqueue('sess-a', { input: 'second' }, 'second', 20, now)
        inputs.claim(first, 1)
        return { first, second }
      })()

      migrateStorage(db, 'agent')
      expect(db.pragma('user_version', { simple: true })).toBe(migrations.length)
      const pending = db.prepare(`SELECT CAST(id AS TEXT) FROM run_events INDEXED BY idx_run_events_pending_inputs
        WHERE session_id IS NOT NULL AND type IN ('session.input.queued', 'session.input.dispatching')
        ORDER BY session_id, id`).pluck()
      expect(pending.all()).toEqual([first, second])
      db.transaction(() => inputs.cancel('sess-a', second, 1))()
      expect(pending.all()).toEqual([first])
    } finally { db.close() }
  })

  it('保留已选停止目标和原记录 ID，将历史网络尝试收口为 unknown', () => {
    const db = previousAgentDb()
    try {
      seedStop(db)
      migrateStorage(db, 'agent')
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'channel_messages'").get()).toBeUndefined()
      expect(db.prepare(`SELECT id, seq, message_id, message_kind, CAST(event_id AS TEXT) AS event_id,
        result_code FROM channel_inbox_messages`).get()).toEqual({ id: 'in-1', seq: 3, message_id: 'remote-1', message_kind: 'run_stop',
        event_id: '9007199254740993', result_code: 'CHANNEL_RUN_STOP_REQUESTED' })
      expect(db.prepare('SELECT id, seq, inbox_id, delivery_key, content_ref, status FROM channel_outbox_messages').get()).toEqual({
        id: 'out-1', seq: 4, inbox_id: 'in-1', delivery_key: 'control:in-1', content_ref: '9007199254740993', status: 'unknown',
      })
      expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get('run-a')).toBe('cancelling')
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(db.transaction(() => nextChannelSequence(db, 'channel_inbox_messages'))()).toBe(4)
      expect(db.transaction(() => nextChannelSequence(db, 'channel_outbox_messages'))()).toBe(5)
    } finally { db.close() }
  })

  it('迁移发现收发身份不一致时保留旧表、消息和 schema 版本', () => {
    const db = previousAgentDb()
    try {
      seedStop(db)
      db.prepare("UPDATE channel_messages SET account_id = 'wrong-account' WHERE id = 'out-1'").run()
      expect(() => migrateStorage(db, 'agent')).toThrow()
      expect(db.pragma('user_version', { simple: true })).toBe(4)
      expect(db.prepare('SELECT count(*) FROM channel_messages').pluck().get()).toBe(2)
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'channel_inbox_messages'").get()).toBeUndefined()
    } finally { db.close() }
  })

  it('从旧 Run 的输入引用恢复原来源和正式待发回复', async () => {
    const db = previousAgentDb()
    try {
      const peer = { kind: 'direct', id: 'peer-a' } as const
      const sessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: 'account-a', peer, dmScope: 'main' })
      const { inputRef, finalRef } = db.transaction(() => {
        db.prepare("INSERT INTO sessions (id,session_key,agent_id,created_at) VALUES ('sess-a',?,'main',?)").run(sessionKey, now)
        db.prepare("INSERT INTO runs (id,session_id,status,created_at,updated_at) VALUES ('run-a','sess-a','completed',?,?)").run(now, now)
        const inputs = new SqliteSessionInputs(db)
        const inputRef = inputs.enqueue('sess-a', { input: '旧渠道正文' }, 'channel:in-legacy', 20, now)
        inputs.claim(inputRef, 1)
        const append = db.prepare("INSERT INTO run_events (session_id,run_id,seq,type,timestamp,data) VALUES ('sess-a','run-a',?,?,?,?)")
        const createdRef = String(append.run(1, 'run.created', now, JSON.stringify({ inputRef })).lastInsertRowid)
        const message = { id: 'user-msg', sessionId: 'sess-a', runId: 'run-a', role: 'user' as const, content: '旧渠道正文', createdAt: now }
        const sourceRef = String(append.run(null, 'custom.host_message', now, JSON.stringify({ data: message })).lastInsertRowid)
        const commitRef = String(append.run(2, 'message.committed', now, JSON.stringify({ inputRef,
          messageCommit: { role: 'user', messageId: message.id, sourceRef } })).lastInsertRowid)
        inputs.consume(inputRef, { ...message, recordId: sourceRef }, commitRef)
        const finalRef = String(append.run(3, 'run.completed', now, '{"result":"旧 Run 的答复"}').lastInsertRowid)
        db.prepare(`INSERT INTO channel_messages (id,direction,kind,channel_type,account_id,message_id,peer_kind,peer_id,
          sender_id,session_id,event_id,status,created_at,updated_at)
          VALUES ('in-legacy',0,'text','wecom','account-a','platform-msg','direct','peer-a','peer-a','sess-a',?,'processed',?,?)`)
          .run(inputRef, now, now)
        db.prepare(`INSERT INTO channel_messages (id,direction,kind,reply_to_id,channel_type,account_id,message_id,peer_kind,peer_id,
          event_id,status,created_at,updated_at)
          VALUES ('out-legacy',1,'text','in-legacy','wecom','account-a','out-legacy','direct','peer-a',?,'pending',?,?)`)
          .run(createdRef, now, now)
        return { inputRef, finalRef }
      })()

      migrateStorage(db, 'agent')
      const store = new AgentChannelStore({ getDatabase: () => db } as never, 'main')
      expect(await store.getInboundByRunId('run-a')).toMatchObject({
        id: 'in-legacy', messageId: 'platform-msg', sessionId: 'sess-a', eventId: inputRef, peer, input: '旧渠道正文',
      })
      expect(await store.listPendingOutputs('in-legacy')).toMatchObject([{ message: {
        id: 'out-legacy', inboxId: 'in-legacy', deliveryKey: 'final:run-a', contentKind: 'final_text', contentRef: finalRef,
      } }])
      expect(store.getRunDeliveryEvent('sess-a', 'run-a', finalRef)).toMatchObject({ data: { result: '旧 Run 的答复' } })
    } finally { db.close() }
  })

  it('逻辑发件键保持单例；只接受同版本和同一次尝试的回执', async () => {
    const db = new Database(':memory:')
    try {
      migrateStorage(db, 'agent')
      db.prepare(`INSERT INTO channel_inbox_messages (id,seq,channel_type,account_id,message_id,message_kind,
        peer_kind,peer_id,sender_id,result_code,received_at) VALUES ('in',1,'wecom','acc','ext','text','direct','peer','peer','CHANNEL_QUEUE_FULL',?)`).run(now)
      const store = new AgentChannelStore({ getDatabase: () => db } as never, 'main')
      db.transaction(() => {
        const item = { inboxId: 'in', deliveryKey: 'input-failure:in', contentKind: 'input_failure' as const,
          contentCode: 'CHANNEL_QUEUE_FULL', updatedAt: now }
        saveChannelOutbox(db, item)
        saveChannelOutbox(db, item)
      })()
      const outputs = await store.listPendingOutputs('in')
      expect(outputs).toHaveLength(1)
      const identity = { agentId: 'main', inboxId: 'in', messageId: outputs[0]!.message.id, contentVersion: 1 }
      expect(await store.beginSending({ ...identity, contentVersion: 2 }, now)).toBeNull()
      const attemptId = await store.beginSending(identity, now)
      expect(attemptId).toBeTruthy()
      expect(await store.beginSending(identity, now)).toBeNull()
      expect(await store.completeDeliveryAttempt({ ...identity, attemptId: 'old', updatedAt: now, status: 'sent' })).toBe(false)
      await store.recoverDeliveryAttempts(now)
      expect(await store.completeDeliveryAttempt({ ...identity, attemptId, updatedAt: now, status: 'sent' })).toBe(false)
      expect(await store.listPendingOutputs('in')).toEqual([])
      expect(db.prepare('SELECT status, attempt_id FROM channel_outbox_messages').get()).toEqual({ status: 'unknown', attempt_id: attemptId })
      db.prepare('DELETE FROM channel_outbox_messages WHERE id = ?').run(identity.messageId)
      db.transaction(() => saveChannelOutbox(db, { inboxId: 'in', deliveryKey: 'failure:other', contentKind: 'input_failure',
        contentCode: 'CHANNEL_QUEUE_FULL', updatedAt: now }))()
      expect((await store.listPendingOutputs('in'))[0]?.message.seq).toBe(outputs[0]!.message.seq + 1)
    } finally { db.close() }
  })

  it('正式发件只读取同 Session 和 Run 的权威事件，旧中断提示不可再发', () => {
    const db = new Database(':memory:')
    try {
      migrateStorage(db, 'agent')
      db.prepare("INSERT INTO sessions (id,session_key,agent_id,created_at) VALUES ('sess-a','agent:main:test','main',?)").run(now)
      db.prepare("INSERT INTO runs (id,session_id,status,created_at,updated_at) VALUES ('run-a','sess-a','completed',?,?)").run(now, now)
      const append = db.prepare(`INSERT INTO run_events (id,session_id,run_id,seq,type,timestamp,data)
        VALUES (?, 'sess-a', 'run-a', ?, ?, ?, ?)`)
      append.run(9007199254740993n, 1, 'run.status_changed', now, '{"from":"running","to":"interrupted"}')
      append.run(9007199254740994n, 2, 'run.status_changed', now, '{"from":"running","to":"interrupted"}')
      append.run(9007199254740995n, 3, 'run.completed', now, '{"result":"正式结果"}')
      expect(readRunDeliveryEvent(db, 'sess-a', 'run-a', '9007199254740995')).toMatchObject({
        recordId: '9007199254740995', type: 'run.completed', data: { result: '正式结果' },
      })
      expect(readRunDeliveryEvent(db, 'sess-b', 'run-a', '9007199254740995')).toBeNull()
      expect(readRunDeliveryEvent(db, 'sess-a', 'run-b', '9007199254740995')).toBeNull()
      expect(readRunDeliveryEvent(db, 'sess-a', 'run-a', '9007199254740993')).toBeNull()
    } finally { db.close() }
  })
})
