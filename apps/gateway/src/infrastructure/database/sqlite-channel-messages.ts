import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ChannelSentMessage, SaveChannelOutputInput } from '@keiko/protocol'
import { assertStorageEnum } from './sqlite-value-validation.js'
import { conversationRecordId } from '@keiko/protocol'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'

/** 从文本输入记录推导创建 Run；alias 仅接受调用处的静态表名，引导与取消事件不参与来源投影。 */
export function channelRunIdSql(alias: string): string {
  return `(SELECT json_extract(channel_input.data, '$.runId') FROM run_events channel_input
    WHERE channel_input.id = CAST(${alias}.event_id AS INTEGER) AND channel_input.session_id = ${alias}.session_id
      AND ${alias}.kind = 'text' AND channel_input.type = 'session.input.delivered'
      AND json_extract(channel_input.data, '$.delivery') = 'queue')`
}

/** 校验持久化行的收发组合及规范事件引用；非法状态抛出存储一致性错误。 */
export function assertChannelMessageRow(row: Record<string, unknown>): void {
  assertStorageEnum(row.peer_kind, ['direct', 'group', 'channel'], 'channel Peer kind')
  if (typeof row.message_id !== 'string' || row.message_id.trim().length === 0) throw consistencyError()
  const hasEvent = typeof row.event_id === 'string'
  if (hasEvent) conversationRecordId(row.event_id as string)
  else if (row.event_id !== null) throw consistencyError()
  if (row.direction === 1) {
    if (!['text', 'status', 'approval'].includes(String(row.kind)) || typeof row.reply_to_id !== 'string' ||
        row.sender_id !== null || row.session_id !== null || (row.kind !== 'text' && !hasEvent) ||
        !['pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled'].includes(String(row.status))) throw consistencyError()
    return
  }
  if (row.direction !== 0 || !['text', 'command'].includes(String(row.kind)) || row.reply_to_id !== null ||
      typeof row.sender_id !== 'string' ||
      !['queued', 'starting', 'processed', 'ignored', 'rejected', 'failed'].includes(String(row.status))) throw consistencyError()
  const hasSession = typeof row.session_id === 'string'
  if (row.event_id !== null && (!hasEvent || !hasSession)) throw consistencyError()
  if (['queued', 'starting'].includes(String(row.status)) &&
      (!hasSession || row.kind !== 'text' || !hasEvent)) throw consistencyError()
  if (row.status === 'processed' && row.kind === 'text' && (!hasSession || !hasEvent)) throw consistencyError()
  if (['ignored', 'rejected', 'failed'].includes(String(row.status)) && typeof row.result_code !== 'string') throw consistencyError()
  if (row.kind === 'command' && hasEvent &&
      (row.status !== 'processed' || row.result_code !== 'CHANNEL_RUN_STOP_REQUESTED')) throw consistencyError()
  if (row.result_code === 'CHANNEL_RUN_STOP_REQUESTED' && (row.kind !== 'command' || !hasEvent)) throw consistencyError()
}

/** 原会话仍存在时核验事件的类型、归属和处理状态；会话删除后仅保留有限期排重引用。 */
export function assertChannelEvent(db: Database.Database, row: Record<string, unknown>): void {
  if (row.direction === 1) {
    const source = db.prepare(`SELECT m.*, ${channelRunIdSql('m')} AS created_run_id
      FROM channel_messages m WHERE m.id = ? AND m.direction = 0`).get(row.reply_to_id) as Record<string, unknown> | undefined
    if (!source) throw consistencyError()
    if (source.session_id === null) {
      if (row.event_id !== null || row.kind !== 'text') throw consistencyError()
      return
    }
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(source.session_id)) return
    if (row.event_id === null) {
      if (row.kind !== 'text' || source.created_run_id !== null) throw consistencyError()
      return
    }
    const event = db.prepare(`SELECT seq, type, data FROM run_events
      WHERE id = ? AND session_id = ? AND run_id = ? AND seq IS NOT NULL`)
      .get(conversationRecordId(String(row.event_id)), source.session_id, source.created_run_id) as {
        seq: number; type: string; data: string
      } | undefined
    if (!event) throw consistencyError()
    const data = JSON.parse(event.data) as { approvalId?: string; to?: string }
    if (row.kind === 'approval' && (event.type !== 'approval.requested' || typeof data.approvalId !== 'string') ||
        row.kind === 'status' && (event.type !== 'run.status_changed' || data.to !== 'interrupted')) throw consistencyError()
    return
  }
  if (row.direction !== 0 || row.event_id === null ||
      !db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(row.session_id)) return
  if (row.kind === 'command') {
    if (!db.prepare(`SELECT 1 FROM run_events e JOIN runs r ON r.id = e.run_id AND r.session_id = e.session_id
      WHERE e.id = ? AND e.session_id = ? AND e.type = 'run.cancel_requested'`)
      .get(conversationRecordId(String(row.event_id)), row.session_id)) throw consistencyError()
    return
  }
  const input = new SqliteSessionInputs(db).get(String(row.event_id), String(row.session_id)).record
  if (row.status === 'processed' && input.state !== 'delivered' ||
      row.status === 'starting' && (!['queued', 'dispatching'].includes(input.state) || input.delivery !== 'queue') ||
      row.status === 'queued' && input.state !== 'queued' && !(input.state === 'dispatching' && input.delivery === 'steer')) throw consistencyError()
}

/** 执行内部条件 UPDATE 并逐行校验完整结果；校验失败回滚当前写入，外层事务存在时使用保存点。 */
export function updateChannelMessages(db: Database.Database, statement: string, ...parameters: unknown[]): number {
  return db.transaction(() => {
    const rows = db.prepare(`${statement} RETURNING *`).all(...parameters) as Record<string, unknown>[]
    for (const row of rows) {
      assertChannelMessageRow(row)
      syncChannelInput(db, row)
      assertChannelEvent(db, row)
    }
    return rows.length
  }).immediate()
}

/** 渠道队列状态只驱动统一输入的认领/释放；永久拒绝清空未交付载荷，与接收状态同事务提交。 */
function syncChannelInput(db: Database.Database, row: Record<string, unknown>): void {
  if (row.direction !== 0 || row.kind !== 'text' || typeof row.event_id !== 'string' ||
      !db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(row.session_id)) return
  const inputs = new SqliteSessionInputs(db)
  const record = inputs.get(row.event_id, String(row.session_id)).record
  if (row.status === 'starting' && record.state === 'queued') inputs.claim(row.event_id, record.revision)
  else if (row.status === 'queued' && record.state === 'dispatching' && record.delivery === 'queue') inputs.release(row.event_id)
  else if (row.status === 'failed' && ['queued', 'dispatching', 'failed'].includes(record.state)) {
    if (record.state === 'dispatching') inputs.release(row.event_id)
    inputs.cancel(String(row.session_id), row.event_id, inputs.get(row.event_id).record.revision)
  }
  if (row.status === 'processed' && record.state !== 'delivered') throw consistencyError()
}

/** 从父输入派生固定账号与 Peer，仅推进未终结输出的同 Run 事件水位，不保存正文或重开终态。 */
export function saveChannelOutput(db: Database.Database, input: SaveChannelOutputInput, isSessionDeleting: (sessionId: string) => boolean): ChannelSentMessage | null {
  if (!db.inTransaction) throw consistencyError()
  const source = db.prepare('SELECT * FROM channel_messages WHERE id = ? AND direction = 0').get(input.sourceId) as Record<string, unknown> | undefined
  if (!source) return null
  assertChannelMessageRow(source)
  assertChannelEvent(db, source)
  if (source.session_id && (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(source.session_id) ||
      isSessionDeleting(String(source.session_id)))) return null
  const candidate = { direction: 1, reply_to_id: input.sourceId, kind: input.kind, event_id: input.eventId }
  assertChannelEvent(db, candidate)
  if (input.eventId !== null) {
    const event = db.prepare('SELECT seq, data FROM run_events WHERE id = ?')
      .get(conversationRecordId(input.eventId)) as { seq: number; data: string }
    if (input.kind === 'approval' && (JSON.parse(event.data) as { approvalId: string }).approvalId !== input.key ||
        input.kind === 'status' && String(event.seq) !== input.key) throw consistencyError()
  }
  const id = `channel_output_${createHash('sha256').update(JSON.stringify([input.sourceId, input.kind, input.key])).digest('hex')}`
  // 主回复单例在调用方的写事务内维护；重复事实不能静默复用其中一行。
  const replies = input.kind === 'text'
    ? db.prepare("SELECT * FROM channel_messages WHERE reply_to_id = ? AND direction = 1 AND kind = 'text' LIMIT 2").all(input.sourceId)
    : []
  if (replies.length > 1) throw consistencyError()
  const prior = input.kind === 'text' ? replies[0] : db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id)
  if (prior) {
    const row = prior as Record<string, unknown>
    if (row.direction !== 1 || row.reply_to_id !== input.sourceId || row.kind !== input.kind ||
        row.channel_type !== source.channel_type || row.account_id !== source.account_id ||
        row.peer_kind !== source.peer_kind || row.peer_id !== source.peer_id) throw consistencyError()
    assertChannelMessageRow(row)
    assertChannelEvent(db, row)
    if (['pending', 'sending'].includes(String(row.status)) && row.event_id !== input.eventId &&
        (row.event_id === null || input.eventId !== null && conversationRecordId(input.eventId) > conversationRecordId(String(row.event_id)))) {
      updateChannelMessages(db, "UPDATE channel_messages SET event_id = ?, updated_at = ? WHERE id = ? AND status IN ('pending','sending')",
        input.eventId, input.updatedAt, row.id)
    }
    return mapChannelOutput(db, db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(row.id) as Record<string, unknown>)
  }
  db.prepare(`INSERT INTO channel_messages
    (id,direction,kind,reply_to_id,channel_type,account_id,message_id,peer_kind,peer_id,sender_id,session_id,event_id,status,result_code,created_at,updated_at)
    VALUES (?,1,?,?,?,?,?,?,?,NULL,NULL,?,'pending',NULL,?,?)`)
    .run(id, input.kind, input.sourceId, source.channel_type, source.account_id, id, source.peer_kind, source.peer_id,
      input.eventId, input.updatedAt, input.updatedAt)
  return mapChannelOutput(db, db.prepare('SELECT * FROM channel_messages WHERE id = ?').get(id) as Record<string, unknown>)
}

/** 出站行仅含事件水位与发送事实，执行归属始终从父输入解析，不附带正文副本。 */
export function mapChannelOutput(db: Database.Database, row: Record<string, unknown>): ChannelSentMessage {
  assertChannelMessageRow(row)
  assertChannelEvent(db, row)
  if (row.direction !== 1 || !Number.isSafeInteger(row.seq) || Number(row.seq) <= 0) throw consistencyError()
  return {
    seq: Number(row.seq), id: String(row.id), direction: 1, kind: row.kind as ChannelSentMessage['kind'],
    replyToId: String(row.reply_to_id), channelType: String(row.channel_type), accountId: String(row.account_id),
    messageId: String(row.message_id), peer: { kind: row.peer_kind as ChannelSentMessage['peer']['kind'], id: String(row.peer_id) },
    senderId: null, sessionId: null, eventId: row.event_id === null ? null : String(row.event_id),
    status: row.status as ChannelSentMessage['status'], resultCode: row.result_code == null ? null : String(row.result_code),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  }
}

function consistencyError(): Error & { code: string } {
  return Object.assign(new Error('Channel message content, identity or state is inconsistent'), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
