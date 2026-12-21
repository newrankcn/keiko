import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  conversationRecordId, type ChannelDeliveryRecord, type ChannelInboxMessage, type ChannelOutboxMessage, type RunEvent,
  type SaveChannelOutboxInput, type WebInputOrigin,
} from '@keiko/protocol'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'

/** 收件的排队状态由原输入事实投影；alias 只接受调用处的固定 SQL 标识。 */
export function channelInputStateSql(alias: string, state: 'queued' | 'starting' | 'pending'): string {
  const predicate = state === 'starting'
    ? "e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'queue'"
    : state === 'queued' ? "e.type = 'session.input.queued'"
      : "e.type IN ('session.input.queued','session.input.dispatching')"
  return `(${alias}.message_kind = 'text' AND EXISTS(SELECT 1 FROM run_events e
    WHERE e.id = ${alias}.event_id AND e.session_id = ${alias}.session_id AND ${predicate}))`
}

/** 只从已送达普通输入推导创建 Run；引导、控制和历史会话墓碑都不参与。 */
export function channelRunIdSql(alias: string): string {
  return `(SELECT json_extract(e.data, '$.runId') FROM run_events e
    WHERE e.id = ${alias}.event_id AND e.session_id = ${alias}.session_id
      AND ${alias}.message_kind = 'text' AND e.type = 'session.input.delivered'
      AND json_extract(e.data, '$.delivery') = 'queue')`
}

/** 数据库中事件 ID 为 64 位整数；在 SQL 中转成十进制字符串再交给 JS。 */
export const inboxColumns = 'i.*, CAST(i.event_id AS TEXT) AS event_ref'
export interface InboxRow {
  id: string
  seq: number
  channel_type: string
  account_id: string
  message_id: string
  message_kind: ChannelInboxMessage['messageKind']
  peer_kind: ChannelInboxMessage['peer']['kind']
  peer_id: string
  sender_id: string | null
  session_id: string | null
  event_ref: string | null
  result_code: string | null
  received_at: string
}

/** 用首次收件事实核验身份与控制事件；已清理的会话只保留排重引用。 */
export function readChannelInbox(db: Database.Database, row: InboxRow): ChannelInboxMessage {
  const { id, seq, message_kind: messageKind, event_ref: eventId, session_id: sessionId, result_code: resultCode } = row
  if (!Number.isSafeInteger(seq) || seq <= 0 || !row.message_id.trim() || !row.sender_id ||
      !['direct', 'group', 'channel'].includes(row.peer_kind) || !['text', 'session_reset', 'run_stop'].includes(messageKind) ||
      (!eventId && !resultCode) || (eventId && !sessionId) ||
      (messageKind === 'session_reset' && (eventId || !sessionId || resultCode !== 'CHANNEL_NEW_SESSION_CREATED')) ||
      (messageKind === 'run_stop' && Boolean(eventId) !== (resultCode === 'CHANNEL_RUN_STOP_REQUESTED'))) throw channelConsistencyError()
  if (eventId && messageKind === 'run_stop' && db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId) &&
      !db.prepare(`SELECT 1 FROM run_events e JOIN runs r ON r.id = e.run_id AND r.session_id = e.session_id
        WHERE e.id = ? AND e.session_id = ? AND e.type = 'run.cancel_requested'`).get(conversationRecordId(eventId), sessionId)) throw channelConsistencyError()
  return { id, seq, messageKind, eventId, sessionId, resultCode, channelType: row.channel_type,
    accountId: row.account_id, messageId: row.message_id, peer: { kind: row.peer_kind, id: row.peer_id },
    senderId: row.sender_id, receivedAt: row.received_at }
}

/** 通过创建事件查找该 Run 的原收件；合并后只有承载正文的收件引用正式事件。 */
export function findRunChannelInbox(db: Database.Database, runId: string): InboxRow | null {
  const rows = db.prepare(`SELECT ${inboxColumns} FROM runs r
    JOIN run_events e ON e.session_id = r.session_id AND e.run_id = r.id AND e.type = 'run.created'
    JOIN channel_inbox_messages i ON i.message_kind = 'text' AND i.session_id = r.session_id
      AND i.event_id = CAST(json_extract(e.data, '$.inputRef') AS INTEGER)
    WHERE r.id = ? AND ${channelRunIdSql('i')} = r.id LIMIT 2`).all(runId) as InboxRow[]
  if (rows.length > 1) throw channelConsistencyError()
  return rows[0] ?? null
}

/** 结束未送达的原输入。Pi 已认领的引导只有在执行段退出时才由调用方显式收口。 */
export function closeChannelInput(db: Database.Database, row: InboxRow, code: string, now: string, allowSteer = false): boolean {
  if (row.message_kind !== 'text' || !row.event_ref || !row.session_id ||
      !db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(row.session_id)) return false
  const inputs = new SqliteSessionInputs(db)
  const { record } = inputs.get(row.event_ref, row.session_id)
  if (record.state !== 'queued' && record.state !== 'dispatching' && record.state !== 'failed') return false
  if (record.state === 'dispatching') {
    if (record.delivery === 'steer' && !allowSteer) return false
    inputs.release(row.event_ref)
  }
  inputs.cancel(row.session_id, row.event_ref, inputs.get(row.event_ref, row.session_id).record.revision, code, now)
  return true
}

/** 关闭会话尚未送达的输入及尚未尝试的发件，发送中的记录保留原尝试。 */
export function closeSessionChannelMessages(db: Database.Database, sessionId: string, code: string, now: string): void {
  for (const row of db.prepare(`SELECT ${inboxColumns} FROM channel_inbox_messages i
    WHERE i.session_id = ? AND ${channelInputStateSql('i', 'pending')}`).all(sessionId) as InboxRow[]) {
    closeChannelInput(db, row, code, now)
  }
  db.prepare(`UPDATE channel_outbox_messages SET status = 'cancelled', result_code = ?, updated_at = ?
    WHERE status = 'pending' AND inbox_id IN (SELECT id FROM channel_inbox_messages WHERE session_id = ?)`).run(code, now, sessionId)
}

/** 在写事务内分配当前表的队列序号；逻辑记录身份来自各自的业务键。 */
export function nextChannelSequence(db: Database.Database, table: 'channel_inbox_messages' | 'channel_outbox_messages'): number {
  if (!db.inTransaction) throw channelConsistencyError()
  const row = db.prepare('UPDATE channel_message_sequences SET last_seq = last_seq + 1 WHERE name = ? RETURNING last_seq AS seq')
    .get(table === 'channel_inbox_messages' ? 'inbox' : 'outbox') as { seq: number } | undefined
  if (!row || !Number.isSafeInteger(row.seq) || row.seq <= 0) throw channelConsistencyError()
  return row.seq
}

/** 按固定业务键登记一次正式发件。只有迁移来的未尝试草稿允许被正式内容替换。 */
export function saveChannelOutbox(db: Database.Database, input: SaveChannelOutboxInput): void {
  if (!db.inTransaction || !(input.contentRef || input.contentCode)) throw channelConsistencyError()
  const prior = db.prepare(`SELECT inbox_id, content_kind, content_code, content_ref, status
    FROM channel_outbox_messages WHERE delivery_key = ?`).get(input.deliveryKey) as {
    inbox_id: string; content_kind: string; content_code: string | null; content_ref: string | null; status: string
  } | undefined
  if (prior) {
    if (prior.inbox_id !== input.inboxId || prior.content_kind !== input.contentKind) throw channelConsistencyError()
    if (prior.status === 'pending' && prior.content_code === 'CHANNEL_LEGACY_AWAITING_FINAL') {
      db.prepare(`UPDATE channel_outbox_messages SET content_ref = ?, content_code = ?,
        content_version = content_version + 1, updated_at = ? WHERE delivery_key = ?`)
        .run(input.contentRef ?? null, input.contentCode ?? null, input.updatedAt, input.deliveryKey)
    }
    return
  }
  db.prepare(`INSERT INTO channel_outbox_messages
    (id, seq, delivery_key, inbox_id, content_kind, content_ref, content_code, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(`channel_output_${randomUUID()}`,
      nextChannelSequence(db, 'channel_outbox_messages'), input.deliveryKey, input.inboxId,
      input.contentKind, input.contentRef ?? null, input.contentCode ?? null, input.updatedAt, input.updatedAt)
}

/** 仅信任创建事件引用的同会话、已送达的 Web 队列输入。历史渠道收件的 Run 与此轮无关。 */
function webRunOrigin(db: Database.Database, runId: string): { sessionId: string; origin: WebInputOrigin } | null {
  const row = db.prepare(`SELECT r.session_id AS sessionId, CAST(q.id AS TEXT) AS ref FROM runs r
    JOIN run_events c ON c.run_id = r.id AND c.session_id = r.session_id AND c.type = 'run.created'
    JOIN run_events q ON q.id = CAST(json_extract(c.data, '$.inputRef') AS INTEGER) AND q.session_id = r.session_id
    WHERE r.id = ? AND r.status = 'completed' AND q.type = 'session.input.delivered'
      AND json_extract(q.data, '$.webOrigin.kind') = 'web'`).get(runId) as { sessionId: string; ref: string } | undefined
  if (!row) return null
  const { record } = new SqliteSessionInputs(db).get(row.ref, row.sessionId)
  if (record.runId !== runId || record.delivery !== 'queue' || !record.webOrigin) throw channelConsistencyError()
  return { sessionId: row.sessionId, origin: record.webOrigin }
}

/** 发送前从本次 Web Run 的完成事件读取正文，逐项核对投递键、原目标和会话。 */
export function readWebReply(db: Database.Database, sessionId: string, message: ChannelOutboxMessage): ChannelDeliveryRecord['webReply'] {
  if (message.contentKind !== 'web_final_text' || !message.contentRef || !message.deliveryKey.startsWith('web-final:')) return
  const runId = message.deliveryKey.slice('web-final:'.length)
  const web = webRunOrigin(db, runId)
  if (!web || web.sessionId !== sessionId || web.origin.targetInboxId !== message.inboxId) return
  const event = readRunDeliveryEvent(db, sessionId, runId, message.contentRef)
  const result = (event?.data as { result?: unknown } | undefined)?.result
  if (event?.type !== 'run.completed' || typeof result !== 'string' || !result.trim()) return
  return { runId, operatorId: web.origin.operatorId, result }
}

/** 同库事件调用此入口登记 Run 的正式回复、审批或中断提示，外层事务提交后才可发送。 */
export function saveChannelRunOutput(db: Database.Database, runId: string, eventRef: string, now: string,
  isSessionDeleting: (sessionId: string) => boolean): void {
  const source = findRunChannelInbox(db, runId)
  if (!source) {
    const web = webRunOrigin(db, runId)
    if (!web?.origin.targetInboxId || isSessionDeleting(web.sessionId)) return
    const target = db.prepare(`SELECT EXISTS(SELECT 1 FROM session_routes WHERE current_session_id = i.session_id) AS currentRoute
      FROM channel_inbox_messages i WHERE i.id = ? AND i.session_id = ? AND ${channelRunIdSql('i')} IS NOT NULL`)
      .get(web.origin.targetInboxId, web.sessionId) as { currentRoute: number } | undefined
    if (!target) return
    const event = readRunDeliveryEvent(db, web.sessionId, runId, eventRef)
    const result = (event?.data as { result?: unknown } | undefined)?.result
    if (event?.type === 'run.completed' && typeof result === 'string' && result.trim()) {
      const deliveryKey = `web-final:${runId}`
      saveChannelOutbox(db, { inboxId: web.origin.targetInboxId, deliveryKey,
        contentKind: 'web_final_text', contentRef: eventRef, updatedAt: now })
      // 任务执行中可能已重置会话。即使机器人离线，也应立即给 Web 返回取消状态。
      if (!target.currentRoute) db.prepare(`UPDATE channel_outbox_messages SET status = 'cancelled', result_code = 'CHANNEL_ROUTE_INVALID'
        WHERE delivery_key = ? AND status = 'pending'`).run(deliveryKey)
    }
    return
  }
  if (!source.session_id || isSessionDeleting(source.session_id)) return
  const event = db.prepare(`SELECT type, data FROM run_events WHERE id = ? AND run_id = ? AND session_id = ? AND seq IS NOT NULL`)
    .get(conversationRecordId(eventRef), runId, source.session_id) as { type: string; data: string } | undefined
  if (!event) throw channelConsistencyError()
  const base = { inboxId: source.id, updatedAt: now }
  if (['run.completed','run.failed','run.cancelled'].includes(event.type)) {
    saveChannelOutbox(db, { ...base, deliveryKey: `final:${runId}`, contentKind: 'final_text', contentRef: eventRef })
  } else if (event.type === 'approval.requested') {
    const { approvalId } = JSON.parse(event.data) as { approvalId?: string }
    if (!approvalId) throw channelConsistencyError()
    saveChannelOutbox(db, { ...base, deliveryKey: `approval:${approvalId}`, contentKind: 'approval_prompt', contentRef: approvalId })
  } else if (event.type === 'run.status_changed' && (JSON.parse(event.data) as { to?: string }).to === 'interrupted') {
    saveChannelOutbox(db, { ...base, deliveryKey: `interrupted:${eventRef}`, contentKind: 'interruption_notice', contentRef: eventRef })
  }
}

/** 只允许正式终态及当前中断事件作为引用内容；主键查找不重扫流式增量。 */
export function readRunDeliveryEvent(db: Database.Database, sessionId: string, runId: string, eventRef: string): RunEvent | null {
  let id: bigint
  try { id = conversationRecordId(eventRef) } catch { return null }
  const row = db.prepare(`SELECT e.type, e.data, e.seq, e.timestamp FROM run_events e
    WHERE e.id = ? AND e.session_id = ? AND e.run_id = ? AND e.seq IS NOT NULL
      AND (e.type IN ('run.completed','run.failed','run.cancelled') OR
        (e.type = 'run.status_changed' AND json_extract(e.data, '$.to') = 'interrupted'
          AND NOT EXISTS (SELECT 1 FROM run_events n WHERE n.session_id = e.session_id AND n.run_id = e.run_id
            AND n.seq > e.seq AND n.type = 'run.status_changed' AND json_extract(n.data, '$.to') = 'interrupted')))`)
    .get(id, sessionId, runId) as { type: RunEvent['type']; data: string; seq: number; timestamp: string } | undefined
  return row ? { ...row, data: JSON.parse(row.data) as unknown, runId, recordId: eventRef } : null
}

/** 正式发件不携带路由副本；发送方必须沿 inboxId 读取原收件。 */
export function readChannelOutbox(row: Record<string, unknown>): ChannelOutboxMessage {
  if (!Number.isSafeInteger(row.seq) || Number(row.seq) <= 0 || !Number.isSafeInteger(row.content_version) ||
      Number(row.content_version) <= 0 || (!row.content_ref && !row.content_code) ||
      !['final_text','web_final_text','control_notice','approval_prompt','input_failure','interruption_notice'].includes(String(row.content_kind)) ||
      !['pending','sending','sent','failed','unknown','cancelled'].includes(String(row.status))) throw channelConsistencyError()
  const nullable = (value: unknown) => value == null ? null : String(value)
  return { id: String(row.id), seq: Number(row.seq), deliveryKey: String(row.delivery_key), inboxId: String(row.inbox_id),
    contentKind: row.content_kind as ChannelOutboxMessage['contentKind'], contentRef: nullable(row.content_ref),
    contentCode: nullable(row.content_code), contentVersion: Number(row.content_version), status: row.status as ChannelOutboxMessage['status'],
    attemptId: nullable(row.attempt_id), attemptStartedAt: nullable(row.attempt_started_at), platformReceipt: nullable(row.platform_receipt),
    resultCode: nullable(row.result_code), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function channelConsistencyError(): Error & { code: string } {
  return Object.assign(new Error('Channel message content, identity or state is inconsistent'), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
