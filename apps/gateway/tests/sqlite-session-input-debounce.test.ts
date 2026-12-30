import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { buildAutomationSessionKey, buildKeikoSessionKey } from '@keiko/protocol'
import { SqliteSessionInputs } from '../src/infrastructure/database/sqlite-session-inputs.js'

function createRepository() {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, session_key TEXT NOT NULL);
  INSERT INTO sessions(id, session_key) VALUES ('session-1', '${buildKeikoSessionKey('main', 'session-1')}');
  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT, seq INTEGER,
    type TEXT NOT NULL, data_id TEXT, timestamp TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE TABLE runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running');
  CREATE TABLE channel_inbox_messages (id TEXT PRIMARY KEY, message_kind TEXT NOT NULL, event_id INTEGER, session_id TEXT);
  CREATE TABLE attachments (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL);`)
  return { db, repository: new SqliteSessionInputs(db) }
}

function insertRunCreatedEvent(db: Database.Database, runId: string, sessionId = 'session-1'): string {
  db.prepare('INSERT INTO runs(id,session_id) VALUES (?,?)').run(runId, sessionId)
  const inserted = db.prepare(`INSERT INTO run_events(session_id,run_id,seq,type,timestamp,data)
    VALUES (?,?,1,'run.created','2026-12-17T00:00:00.000Z','{}')`).run(sessionId, runId)
  return String(inserted.lastInsertRowid)
}

function enqueue(db: Database.Database, repository: SqliteSessionInputs, input: string, key: string, receivedAt: number): string {
  return db.transaction(() => repository.enqueue('session-1', { input }, key, 20, new Date(receivedAt).toISOString()))()
}

describe('SqliteSessionInputs.claimDebounced', () => {
  it('同键改位置冲突；队列编辑、重新读取与送达核对完整行内引用', () => {
    const { db, repository } = createRepository()
    try {
      const sessionId = 'session-1'
      const input = '改成每天一次。再补一句。'
      const first = { id: 'one', content: '执行频率', offset: 0 }
      const second = { id: 'two', content: '失败重试', comment: '最多三次。', offset: 7 }
      const add = (offset: number) => db.transaction(() => repository.enqueue(sessionId,
        { input, references: [first, { ...second, offset }] }, 'same-key', 20, '2026-12-17T00:00:00.000Z'))()
      const ref = add(7)
      expect(add(7)).toBe(ref)
      expect(() => add(0)).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }))
      expect(() => db.transaction(() => repository.edit(sessionId, ref, 1, { input, references: [{ id: 'one', content: first.content }] }))())
        .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENTS' }))
      const revised = { input: ` ${input}`, references: [first, { ...second, offset: 8 }] }
      db.transaction(() => repository.edit(sessionId, ref, 1, revised))()
      expect(add(7)).toBe(ref)
      const resumed = new SqliteSessionInputs(db)
      expect(resumed.snapshot(sessionId).inputs).toMatchObject([{ ...revised, id: ref, revision: 2 }])
      db.transaction(() => {
        resumed.claim(ref, 2)
        insertRunCreatedEvent(db, 'run-refs')
        const createdAt = '2026-12-17T00:00:02.000Z'
        const result = db.prepare(`INSERT INTO run_events(session_id,run_id,seq,type,data_id,timestamp,data)
          VALUES (?, 'run-refs', 2, 'message.committed', 'msg-refs', ?, ?)`).run(sessionId, createdAt,
          JSON.stringify({ inputRef: ref, messageCommit: { role: 'user', messageId: 'msg-refs' } }))
        const message = { id: 'msg-refs', recordId: String(result.lastInsertRowid), runId: 'run-refs', sessionId, createdAt,
          role: 'user' as const, content: revised.input, references: revised.references }
        expect(() => resumed.consume(ref, { ...message, references: [first, second] }, message.recordId)).toThrow('正式消息与已认领输入不一致')
        resumed.consume(ref, message, message.recordId)
      })()
      expect(resumed.get(ref, sessionId).record).toMatchObject({ state: 'delivered', input: null, references: [] })
    } finally { db.close() }
  })

  it('保留标签消息边界，恢复认领后原文、位置和幂等身份一致', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      const input = '  读 /skill:a文件\n  缩进 '
      const commandSpans = [{ start: 4, end: 12 }]
      const earlier = enqueue(db, repository, 'first', 'one', t0)
      const add = (spans: typeof commandSpans) => db.transaction(() => repository.enqueue('session-1', { input, commandSpans: spans }, 'two', 20,
        new Date(t0 + 300).toISOString()))()
      const tagged = add(commandSpans)
      expect(add(commandSpans)).toBe(tagged)
      expect(() => add([])).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }))
      const later = enqueue(db, repository, '/skill:b third', 'three', t0 + 400)
      const claim = (time: number) => db.transaction(() => repository.claimDebounced('session-1', new Date(time).toISOString()))()
      expect(claim(t0 + 800)).toMatchObject({ ref: earlier, record: { input: 'first' } })
      expect(claim(t0 + 1_100)).toMatchObject({ ref: tagged, record: { input, commandSpans } })
      expect(repository.get(later, 'session-1').record).toMatchObject({ state: 'queued', input: '/skill:b third' })
      db.transaction(() => repository.recover())()
      const resumed = new SqliteSessionInputs(db)
      expect(resumed.get(tagged, 'session-1').record).toMatchObject({ input, commandSpans, state: 'queued' })
      expect(resumed.snapshot('session-1').inputs).toEqual(expect.arrayContaining([expect.objectContaining({ id: tagged, input, commandSpans })]))
      const revision = resumed.get(tagged, 'session-1').record.revision
      expect(() => db.transaction(() => resumed.edit('session-1', tagged, revision, { input: '旧客户端改写' }))())
        .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENTS' }))
      db.transaction(() => resumed.claim(tagged, revision))()
      db.transaction(() => {
        insertRunCreatedEvent(db, 'run-tagged')
        const committed = db.prepare(`INSERT INTO run_events(session_id,run_id,seq,type,data_id,timestamp,data)
          VALUES ('session-1','run-tagged',2,'message.committed','msg-tagged',?,?)`)
          .run(new Date(t0 + 1_200).toISOString(), JSON.stringify({ inputRef: tagged,
            messageCommit: { role: 'user', messageId: 'msg-tagged' } }))
        const message = { id: 'msg-tagged', recordId: String(committed.lastInsertRowid), sessionId: 'session-1', runId: 'run-tagged',
          role: 'user' as const, content: input, createdAt: new Date(t0 + 1_200).toISOString() }
        expect(() => resumed.consume(tagged, message, message.recordId)).toThrow()
        resumed.consume(tagged, { ...message, commandSpans }, message.recordId)
      })()
      const delivered = resumed.get(tagged, 'session-1').record
      expect(delivered).toMatchObject({ input: null, state: 'delivered' })
      expect(delivered.commandSpans).toBeUndefined()
    } finally { db.close() }
  })

  it('waits for the persisted quiet window and merges only consecutive local text', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      const first = enqueue(db, repository, 'first', 'one', t0)
      const second = enqueue(db, repository, 'second', 'two', t0 + 300)
      const notReady = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 1_099).toISOString()))()
      expect(notReady).toBeNull()
      const ready = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 1_100).toISOString()))()
      expect(ready).toMatchObject({ ref: second, record: { input: 'first\nsecond', state: 'dispatching' } })
      expect(repository.get(first, 'session-1').record.state).toBe('cancelled')
    } finally { db.close() }
  })

  it('keeps the existing pause behavior for an undelivered local steer', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      const ref = enqueue(db, repository, 'follow-up', 'follow-up-key', t0)
      db.transaction(() => {
        const eventRef = insertRunCreatedEvent(db, 'run-a')
        repository.claim(ref, repository.get(ref, 'session-1').record.revision, { runId: 'run-a', eventRef })
      })()
      db.transaction(() => repository.releaseRun('run-a'))()
      expect(repository.get(ref, 'session-1').record).toMatchObject({ state: 'queued', delivery: 'queue' })
      expect(repository.queue('session-1')?.pausedReason).toBe('INPUT_FAILED')
    } finally { db.close() }
  })

  it('does not pause a shared queue for an undelivered channel steer on release or recovery', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      const ref = enqueue(db, repository, 'follow-up', 'channel-follow-up', t0)
      db.transaction(() => {
        const eventRef = insertRunCreatedEvent(db, 'run-channel')
        repository.claim(ref, repository.get(ref, 'session-1').record.revision, { runId: 'run-channel', eventRef })
        db.prepare(`INSERT INTO channel_inbox_messages(id,message_kind,event_id,session_id) VALUES ('channel-input','text',?,'session-1')`).run(ref)
      })()
      db.transaction(() => repository.releaseRun('run-channel'))()
      expect(repository.get(ref, 'session-1').record).toMatchObject({ state: 'failed', delivery: 'queue', runId: null })
      expect(repository.queue('session-1')?.pausedReason).toBeNull()

      const recoveryRef = enqueue(db, repository, 'recover-follow-up', 'channel-recover-follow-up', t0 + 1_000)
      db.transaction(() => {
        const eventRef = insertRunCreatedEvent(db, 'run-channel-2')
        repository.claim(recoveryRef, repository.get(recoveryRef, 'session-1').record.revision, { runId: 'run-channel-2', eventRef })
        db.prepare(`INSERT INTO channel_inbox_messages(id,message_kind,event_id,session_id) VALUES ('channel-input-2','text',?,'session-1')`).run(recoveryRef)
      })()
      db.transaction(() => repository.recover())()
      expect(repository.get(recoveryRef, 'session-1').record).toMatchObject({ state: 'failed', delivery: 'queue', runId: null })
      expect(repository.queue('session-1')?.pausedReason).toBeNull()
    } finally { db.close() }
  })

  it('leaves a legacy automation queue claim untouched on recovery', () => {
    const { db, repository } = createRepository()
    try {
      const sessionId = 'automation-history'
      db.prepare('INSERT INTO sessions(id, session_key) VALUES (?, ?)').run(sessionId, buildAutomationSessionKey('main', 'alog_history'))
      const ref = db.transaction(() => {
        const ref = repository.enqueue(sessionId, { input: '旧错误入队' }, 'legacy')
        repository.claim(ref, 1)
        return ref
      })()
      const before = repository.get(ref, sessionId).record
      db.transaction(() => repository.recover())()
      expect(before.state).toBe('dispatching')
      expect(repository.get(ref, sessionId).record).toEqual(before)
    } finally { db.close() }
  })

  it('preserves numeric FIFO after event IDs reach two digits', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      const refs = Array.from({ length: 12 }, (_, index) => enqueue(db, repository, String(index + 1), `key-${index + 1}`, t0 + index * 10))
      const ready = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 910).toISOString()))()
      expect(ready).toMatchObject({ ref: refs[11], record: { input: '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12' } })
    } finally { db.close() }
  })

  it('uses a fixed maximum window during continuous input and never merges control commands', () => {
    const { db, repository } = createRepository()
    try {
      const t0 = Date.parse('2026-12-17T00:00:00.000Z')
      enqueue(db, repository, 'a', 'one', t0)
      enqueue(db, repository, 'b', 'two', t0 + 700)
      enqueue(db, repository, 'c', 'three', t0 + 1_400)
      const last = enqueue(db, repository, 'd', 'four', t0 + 2_100)
      const ready = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 2_500).toISOString()))()
      expect(ready).toMatchObject({ ref: last, record: { input: 'a\nb\nc\nd', state: 'dispatching' } })

      const control = enqueue(db, repository, '/compact', 'compact', t0 + 3_000)
      const controlReady = db.transaction(() => repository.claimDebounced('session-1', new Date(t0 + 3_001).toISOString()))()
      expect(controlReady).toMatchObject({ ref: control, record: { input: '/compact', state: 'dispatching' } })
    } finally { db.close() }
  })
})
