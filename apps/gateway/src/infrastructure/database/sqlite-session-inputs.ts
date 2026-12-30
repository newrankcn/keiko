import { messageAttachments, releaseRemovedAttachments } from './sqlite-chat-attachments.js'
import { stringifyStorageJson } from './sqlite-value-validation.js'
import {
  appendSessionInputText,
  isMergeableSessionInput,
  isSessionInputControl,
  isSessionInputDebounceElapsed,
  isWithinSessionInputDebounceWindow,
  sessionInputDebounceDeadline,
} from '../session-input-debounce.js'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import {
  assertSessionRecord, assertSessionInputTransition, conversationRecordId,
  editCommandSpans, parseSessionKey, parseSessionInputPayload, parseSessionInputQueueState, parseSessionInputRecord, parseImageAttachmentIds,
  type ChatAttachment, type Message, type SessionInputRecord, type SessionInputQueueState,
  type SessionInputSnapshot, type SubmitSessionInput, type WebInputOrigin, type WebReplyStatus, type WebReplyTarget,
} from '@keiko/protocol'

interface InputRow { id: string; sessionId: string; runId: string | null; seq: number | null; type: string; timestamp: string; data: string }

/** 同一 Agent 连接上的队列事实；所有写入由调用方的业务事务包裹，不另开数据库。 */
export class SqliteSessionInputs {
  constructor(private readonly db: Database.Database) {}

  get(inputRef: string, sessionId?: string): { id: string; sessionId: string; record: SessionInputRecord } {
    const row = this.db.prepare("SELECT CAST(id AS TEXT) AS id, session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, data FROM run_events WHERE id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.delivered','session.input.cancelled','session.input.failed')")
      .get(conversationRecordId(inputRef)) as InputRow | undefined
    if (!row || sessionId !== undefined && row.sessionId !== sessionId) throw conflict('待发送消息不存在或会话已变化')
    const data: unknown = JSON.parse(row.data)
    assertSessionRecord({ ...row, data })
    const record = parseSessionInputRecord(data)
    if (record.runId && !this.db.prepare('SELECT 1 FROM runs WHERE id = ? AND session_id = ?').get(record.runId, row.sessionId)) throw corrupt('输入 Run 归属损坏')
    if (record.targetEventRef && !this.db.prepare("SELECT 1 FROM run_events WHERE id = ? AND session_id = ? AND run_id = ? AND type IN ('run.created','run.reopened') AND seq IS NOT NULL").get(conversationRecordId(record.targetEventRef), row.sessionId, record.runId)) throw corrupt('引导执行段引用损坏')
    if (record.commitEventRef && !this.db.prepare("SELECT 1 FROM run_events WHERE id = ? AND session_id = ? AND run_id = ? AND type = ? AND json_extract(data, '$.inputRef') = ? AND json_extract(data, '$.messageCommit.role') = 'user'").get(conversationRecordId(record.commitEventRef), row.sessionId, record.runId, 'message.committed', inputRef)) throw corrupt('输入正式提交引用损坏')
    return { id: row.id, sessionId: row.sessionId, record }
  }

  /** 统一读取待发送原文或已提交的用户正文；送达后仅沿正式提交引用读取，不保留载荷副本。 */
  readInput(inputRef: string, sessionId: string): string | null {
    const { record } = this.get(inputRef, sessionId)
    if (record.input !== null) return record.input
    if (record.state !== 'delivered') return null
    const row = this.db.prepare(`SELECT body.data FROM run_events committed JOIN run_events body
      ON body.id = CAST(json_extract(committed.data, '$.messageCommit.sourceRef') AS INTEGER)
        AND body.session_id = committed.session_id AND body.run_id = committed.run_id
      WHERE committed.id = ? AND committed.session_id = ? AND committed.run_id = ?
        AND body.type = 'custom.host_message'`).get(conversationRecordId(record.commitEventRef!), sessionId, record.runId) as { data: string } | undefined
    const entry = row ? JSON.parse(row.data) as { data?: { role?: string; content?: string } } : null
    if (entry?.data?.role !== 'user' || typeof entry.data.content !== 'string') throw corrupt('输入正式正文缺失或归属损坏')
    return entry.data.content
  }

  queue(sessionId: string): SessionInputQueueState | null {
    const rows = this.db.prepare("SELECT session_id AS sessionId, run_id AS runId, seq, type, timestamp, data FROM run_events WHERE session_id = ? AND type = 'session.input_queue' LIMIT 2").all(sessionId) as InputRow[]
    if (rows.length > 1) throw corrupt('会话队列控制记录重复')
    const row = rows[0]
    if (!row) return null
    const data: unknown = JSON.parse(row.data)
    assertSessionRecord({ ...row, data })
    return parseSessionInputQueueState(data)
  }

  snapshot(sessionId: string, external = false): SessionInputSnapshot {
    const queue = this.queue(sessionId)
    const statement = this.db.prepare(`SELECT CAST(id AS TEXT) AS id FROM run_events e WHERE session_id = ? AND type = ?
      AND NOT EXISTS(SELECT 1 FROM channel_inbox_messages c WHERE c.message_kind = 'text' AND c.event_id = e.id) ORDER BY id LIMIT 21`)
    const rows = ['queued', 'dispatching', 'failed'].flatMap((state) =>
      statement.all(sessionId, `session.input.${state}`) as { id: string }[])
      .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)

    if (rows.length > 20) throw Object.assign(new Error('会话输入队列超过存储上限'), { code: 'STORAGE_CONSISTENCY_ERROR' })
    const active = this.db.prepare("SELECT id FROM runs WHERE session_id = ? AND status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling')").get(sessionId) as { id: string } | undefined
    // 以创建事件的行号确定顺序，避免按 Run 标识符排序。
    const latest = external ? this.db.prepare("SELECT run_id AS id FROM run_events WHERE session_id = ? AND type = 'run.created' ORDER BY run_events.id DESC LIMIT 1")
      .get(sessionId) as { id: string } | undefined : undefined
    return { sessionId, revision: queue?.revision ?? 0, pausedReason: queue?.pausedReason ?? null, activeRunId: active?.id ?? null,
      ...(external ? { replies: this.replyStatuses(sessionId), latestRunId: latest?.id ?? null } : {}),
      inputs: rows.map(({ id }) => {
        const { record } = this.get(id, sessionId)
        const targetId = record.webOrigin?.targetInboxId
        const replyTarget = targetId ? this.replyTarget(sessionId, targetId) : undefined
        return { id, revision: record.revision, state: record.state, delivery: record.delivery,
          ...(record.webOrigin ? { webOrigin: record.webOrigin } : {}),
          ...(replyTarget ? { replyTarget } : {}),
          input: record.input ?? '', references: record.references, ...(record.commandSpans?.length ? { commandSpans: record.commandSpans } : {}), attachments: this.validateAttachments(sessionId, record.attachmentIds), errorCode: record.errorCode }
      }) }
  }

  /** 已选地址仅用于排队展示，网络发送时须按当前授权和路由另行验证。 */
  private replyTarget(sessionId: string, inboxId: string): WebReplyTarget | undefined {
    const row = this.db.prepare(`SELECT channel_type AS channelType, account_id AS accountId, peer_kind AS kind, peer_id AS id
      FROM channel_inbox_messages WHERE id = ? AND session_id = ? AND message_kind = 'text'`).get(inboxId, sessionId) as
      (Pick<WebReplyTarget, 'channelType' | 'accountId'> & WebReplyTarget['peer']) | undefined
    if (row) return { inboxId, channelType: row.channelType, accountId: row.accountId, peer: { kind: row.kind, id: row.id } }
  }

  /** 对话页按本页 Run 读取，队列订阅只检查最近 20 个完成事件。发件按唯一业务键查找。 */
  replyStatuses(sessionId: string, runIds?: readonly string[]): WebReplyStatus[] {
    const runs = runIds ? 'SELECT value AS run_id FROM json_each(?)'
      : "SELECT run_id FROM run_events WHERE session_id = ? AND type = 'run.completed' ORDER BY id DESC LIMIT 20"
    const rows = this.db.prepare(`SELECT r.run_id AS runId, o.status, i.id AS inboxId, i.channel_type AS channelType,
        i.account_id AS accountId, i.peer_kind AS kind, i.peer_id AS peerId
      FROM (${runs}) r
      JOIN channel_outbox_messages o ON o.delivery_key = 'web-final:' || r.run_id AND o.content_kind = 'web_final_text'
      JOIN channel_inbox_messages i ON i.id = o.inbox_id AND i.session_id = ? ORDER BY o.seq`)
      .all(runIds ? JSON.stringify(runIds) : sessionId, sessionId) as
      (Omit<WebReplyStatus, 'peer'> & { kind: WebReplyStatus['peer']['kind']; peerId: string })[]
    return rows.map(({ kind, peerId, ...row }) => ({ ...row, peer: { kind, id: peerId } }))
  }

  /** 重放时先查原请求，再由受理事务核对首次摘要，避免已移除的附件妨碍回执核实。 */
  hasSubmission(sessionId: string, key: string, operatorId?: string): boolean {
    const keyHash = hash(operatorId ? JSON.stringify(['web', operatorId, key]) : key)
    return !!this.db.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND data_id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.delivered','session.input.cancelled','session.input.failed')").get(sessionId, keyHash)
  }

  /** 已准备的输入共用现有队列；Web 目标与原有幂等指纹在同一写事务内核对。 */
  enqueue(sessionId: string, value: SubmitSessionInput, idempotencyKey: string, limit = 20,
    receivedAt = new Date().toISOString(), web?: { origin: WebInputOrigin; assertTarget(inboxId: string): void }): string {
    return this.enqueueRecord(sessionId, value, idempotencyKey, limit, receivedAt, web)
  }

  /** 仅以渠道收件事务预占位置；同一批文件发布前不要求预分配 ID 已经 ready。 */
  enqueueChannelImages(sessionId: string, input: string, attachmentIds: readonly string[], key: string, limit: number, receivedAt: string): string {
    return this.enqueueRecord(sessionId, { input, attachmentIds }, key, limit, receivedAt, undefined, true)
  }

  private enqueueRecord(sessionId: string, value: SubmitSessionInput, idempotencyKey: string, limit: number,
    receivedAt: string, web?: { origin: WebInputOrigin; assertTarget(inboxId: string): void }, channelImagesPending = false): string {
    this.assertTransaction()
    if (!idempotencyKey.trim()) throw conflict('发送消息需要幂等键')
    const { commandSpans, ...payload } = parseSessionInputPayload(value)
    if (web || channelImagesPending) parseImageAttachmentIds(payload.attachmentIds)
    const webOrigin = web?.origin
    const keyHash = hash(webOrigin ? JSON.stringify(['web', webOrigin.operatorId, idempotencyKey]) : idempotencyKey)
    const requestHash = hash(JSON.stringify([payload.input, payload.attachmentIds, payload.references, ...(commandSpans?.length ? [commandSpans] : []),
      ...(webOrigin ? [webOrigin.operatorId, webOrigin.targetInboxId ?? null] : [])]))
    const matches = this.db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.delivered','session.input.cancelled','session.input.failed') AND data_id = ?").all(sessionId, keyHash) as { id: string }[]
    if (matches.length > 1) throw corrupt('输入幂等身份重复')
    const previous = matches[0]
    if (previous) {
      if (this.get(previous.id, sessionId).record.requestHash !== requestHash) throw conflict('同一提交键对应了不同消息')
      return previous.id
    }
    // 重试已受理请求时仅返回原引用，当前路由只影响新请求和实际发送。
    if (web?.origin.targetInboxId) web.assertTarget(web.origin.targetInboxId)
    const count = this.db.prepare("SELECT count(*) AS count FROM run_events WHERE session_id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.failed')").get(sessionId) as { count: number }
    if (count.count >= limit) throw conflict(`每个会话最多保留 ${limit} 条待发送消息，请先处理队列`)
    this.ensureQueue(sessionId)
    const now = receivedAt
    const record: SessionInputRecord = { version: 1, revision: 1, state: 'queued', delivery: 'queue', keyHash, requestHash,
      ...payload, ...(commandSpans?.length ? { commandSpans } : {}), ...(webOrigin ? { webOrigin } : {}), ...(channelImagesPending ? { channelImagesPending: true } : {}),
      runId: null, targetEventRef: null, commitEventRef: null, errorCode: null, finishedAt: null, updatedAt: now }
    assertSessionRecord({ sessionId, runId: null, seq: null, type: 'session.input', timestamp: now, data: record })
    const row = this.db.prepare("INSERT INTO run_events(session_id, run_id, seq, type, data_id, timestamp, data) VALUES (?,NULL,NULL,'session.input.queued',?,?,?) RETURNING CAST(id AS TEXT) AS id").get(sessionId, keyHash, now, stringifyStorageJson(record)) as { id: string }
    if (!channelImagesPending) messageAttachments(this.db, sessionId, payload.attachmentIds, true)
    this.touch(sessionId)
    return conversationRecordId(row.id).toString()
  }

  /** 完整文件整批发布到同一事务后，才解锁原队首，不允许更改预分配的清单和正文。 */
  completeChannelImages(sessionId: string, inputRef: string, revision: number, now: string): void {
    this.assertTransaction()
    const { record } = this.get(inputRef, sessionId)
    if (!record.channelImagesPending || record.revision !== revision) throw conflict('渠道图片准备记录已变化')
    this.validateAttachments(sessionId, record.attachmentIds)
    const { channelImagesPending: _, ...ready } = record
    this.update(inputRef, { ...ready, revision: revision + 1, updatedAt: now })
  }

  edit(sessionId: string, inputRef: string, revision: number, value: SubmitSessionInput): void {
    const { record } = this.get(inputRef, sessionId)
    if (record.state !== 'queued' || record.channelImagesPending || record.revision !== revision) throw conflict('消息已经开始发送或已被编辑')
    const commandSpans = editCommandSpans(record, value.input, value.commandSpans)
    const { commandSpans: _validated, ...payload } = parseSessionInputPayload({ ...value, commandSpans })
    messageAttachments(this.db, sessionId, payload.attachmentIds, !isDeepStrictEqual(payload.attachmentIds, record.attachmentIds))
    const { commandSpans: _old, ...rest } = record
    this.update(inputRef, { ...rest, ...payload, ...(commandSpans.length ? { commandSpans } : {}), revision: record.revision + 1, updatedAt: new Date().toISOString() })
  }

  cancel(sessionId: string, inputRef: string, revision: number, errorCode: string | null = null, now = new Date().toISOString()): void {
    const { record } = this.get(inputRef, sessionId)
    if (record.state === 'cancelled' && record.revision === revision + 1) return
    if (!['queued', 'failed'].includes(record.state) || record.revision !== revision) throw conflict('消息已经开始发送或已变化')
    const { channelImagesPending: _, commandSpans: _spans, ...closed } = record
    this.update(inputRef, { ...closed, state: 'cancelled', input: null, attachmentIds: [], references: [], errorCode,
      finishedAt: now, updatedAt: now, revision: record.revision + 1 })
  }

  /** 渠道排队和 steer 共用一个认领入口。只合并连续队首同来源文本，持久化已确定的批次与截止时间。 */
  claimChannelHead(sessionId: string, inputRef: string, revision: number, now: string,
    target?: { runId: string; eventRef: string }): { ref: string; record: SessionInputRecord } | null {
    this.assertTransaction()
    if (this.queue(sessionId)?.pausedReason) return null
    type Candidate = { ref: string; timestamp: string; id: string | null; seq: number | null; channel_type: string | null;
      account_id: string | null; peer_kind: string | null; peer_id: string | null; sender_id: string | null }
    const rows = this.db.prepare(`SELECT CAST(e.id AS TEXT) AS ref, e.timestamp,
        i.id, i.seq, i.channel_type, i.account_id, i.peer_kind, i.peer_id, i.sender_id
      FROM run_events e LEFT JOIN channel_inbox_messages i ON i.event_id = e.id AND i.message_kind = 'text' AND i.session_id = e.session_id
      WHERE e.session_id = ? AND e.type = 'session.input.queued' ORDER BY e.id LIMIT 21`).all(sessionId) as Candidate[]
    if (rows.length > 20) throw corrupt('会话输入队列超过存储上限')
    const head = rows[0]
    if (!head?.id || head.ref !== inputRef) return null
    const first = this.get(head.ref, sessionId).record
    if (first.revision !== revision || first.input === null || first.channelImagesPending) return null
    if (isSessionInputControl(first.input, first.commandSpans)) return target ? null : { ref: head.ref, record: this.claim(head.ref, revision) }
    if (first.channelBatch) return Date.parse(now) >= Date.parse(first.channelBatch.readyAt)
      ? { ref: head.ref, record: this.claim(head.ref, revision, target) } : null

    const group = [{ row: head, record: first }]
    let mergedText = first.input
    if (isMergeableSessionInput(first)) for (const row of rows.slice(1)) {
      const previous = group.at(-1)!.row
      if (!row.id || row.channel_type !== head.channel_type || row.account_id !== head.account_id || row.peer_kind !== head.peer_kind ||
          row.peer_id !== head.peer_id || row.sender_id !== head.sender_id ||
          !isWithinSessionInputDebounceWindow(head.timestamp, previous.timestamp, row.timestamp) ||
          this.db.prepare(`SELECT 1 FROM channel_inbox_messages WHERE session_id = ? AND seq > ? AND seq < ?
            AND message_kind <> 'text' LIMIT 1`).get(sessionId, previous.seq, row.seq)) break
      const next = this.get(row.ref, sessionId).record
      if (next.channelBatch || !isMergeableSessionInput(next)) break
      const combined = appendSessionInputText(mergedText, next.input!)
      if (combined === null) break
      group.push({ row, record: next })
      mergedText = combined
    }
    const last = group.at(-1)!
    const deadline = sessionInputDebounceDeadline(head.timestamp, last.row.timestamp)
    if (!(Date.parse(now) >= deadline)) return null
    for (const item of group.slice(0, -1)) this.cancel(sessionId, item.row.ref, item.record.revision, 'CHANNEL_INPUT_MERGED', now)
    this.update(last.row.ref, { ...last.record, input: mergedText, revision: last.record.revision + 1, updatedAt: now,
      channelBatch: { firstInputRef: head.ref, readyAt: new Date(deadline).toISOString() } })
    return { ref: last.row.ref, record: this.claim(last.row.ref, last.record.revision + 1, target) }
  }

  /** 只有静音窗到期才认领；事务内同一普通文本组前项关闭，最后一项承载合并输入。 */
  claimDebounced(sessionId: string, now: string): { ref: string; record: SessionInputRecord } | null {
    this.assertTransaction()
    const rows = this.db.prepare(`SELECT CAST(id AS TEXT) AS id, timestamp FROM run_events
      WHERE session_id = ? AND type = 'session.input.queued' ORDER BY run_events.id LIMIT 21`)
      .all(sessionId) as { id: string; timestamp: string }[]
    if (rows.length > 20) throw Object.assign(new Error('会话输入队列超过存储上限'), { code: 'STORAGE_CONSISTENCY_ERROR' })
    const firstRow = rows[0]
    if (!firstRow) return null
    const first = this.get(firstRow.id, sessionId).record
    if (first.input === null) throw corrupt('排队输入正文缺失')
    if (isSessionInputControl(first.input, first.commandSpans)) return { ref: firstRow.id, record: this.claim(firstRow.id, first.revision) }

    const group = [{ ...firstRow, record: first }]
    let mergedText = first.input
    let previousTimestamp = firstRow.timestamp
    if (isMergeableSessionInput(first)) {
      for (const row of rows.slice(1)) {
        const next = this.get(row.id, sessionId).record
        if (!isMergeableSessionInput(next) ||
            !isWithinSessionInputDebounceWindow(firstRow.timestamp, previousTimestamp, row.timestamp)) break
        const combined = appendSessionInputText(mergedText, next.input!)
        if (combined === null) break
        group.push({ ...row, record: next })
        mergedText = combined
        previousTimestamp = row.timestamp
      }
    }
    const last = group[group.length - 1]!
    if (!isSessionInputDebounceElapsed(firstRow.timestamp, last.timestamp, now)) return null
    if (group.length > 1) {
      for (const item of group.slice(0, -1)) this.cancel(sessionId, item.id, item.record.revision)
      const edited = this.get(last.id, sessionId).record
      this.edit(sessionId, last.id, edited.revision, { input: mergedText })
    }
    const current = this.get(last.id, sessionId).record
    return { ref: last.id, record: this.claim(last.id, current.revision) }
  }

  claim(inputRef: string, revision: number, target?: { runId: string; eventRef: string }): SessionInputRecord {
    const { record } = this.get(inputRef)
    if (record.state !== 'queued' || record.channelImagesPending || record.revision !== revision) throw conflict('消息已经开始发送或已变化')
    const next: SessionInputRecord = { ...record, state: 'dispatching', delivery: target ? 'steer' : 'queue',
      runId: target?.runId ?? null, targetEventRef: target?.eventRef ?? null, revision: record.revision + 1, updatedAt: new Date().toISOString() }
    this.update(inputRef, next)
    return next
  }

  release(inputRef: string, reason: SessionInputQueueState['pausedReason'] = null): void {
    const { sessionId, record } = this.get(inputRef)
    if (record.state !== 'dispatching') return
    this.update(inputRef, { ...record, state: 'queued', delivery: 'queue', runId: null, targetEventRef: null,
      revision: record.revision + 1, updatedAt: new Date().toISOString() })
    if (reason) this.pause(sessionId, reason)
  }

  /** 准备失败保留载荷；明确恢复时才将失败项重新放回原 FIFO 位置。 */
  fail(inputRef: string, errorCode: string, pauseQueue = true): void {
    const { sessionId, record } = this.get(inputRef)
    if (record.state !== 'dispatching') return
    const now = new Date().toISOString()
    this.update(inputRef, { ...record, state: 'failed', delivery: 'queue', runId: null, targetEventRef: null,
      errorCode, finishedAt: now, updatedAt: now, revision: record.revision + 1 })
    if (pauseQueue) this.pause(sessionId, 'INPUT_FAILED')
  }

  resume(sessionId: string, operatorId?: string): void {
    const rows = this.db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND type = 'session.input.failed'").all(sessionId) as { id: string }[]
    for (const row of rows) {
      const { record } = this.get(row.id, sessionId)
      if (operatorId && record.webOrigin?.operatorId !== operatorId) continue
      this.update(row.id, { ...record, state: 'queued', errorCode: null, finishedAt: null,
        revision: record.revision + 1, updatedAt: new Date().toISOString() })
    }
    this.pause(sessionId, null)
  }

  /** 正文、Entry 与送达事实共用外层事务；附件仅校验 Session 和清单，不转移所有权。 */
  consume(inputRef: string, message: Message, eventRef: string): void {
    const { sessionId, record } = this.get(inputRef, message.sessionId)
    if (record.state !== 'dispatching' || record.runId !== null && record.runId !== message.runId ||
        message.role !== 'user' || message.content !== record.input ||
        JSON.stringify(message.references ?? []) !== JSON.stringify(record.references) ||
        JSON.stringify(message.commandSpans ?? []) !== JSON.stringify(record.commandSpans ?? []) ||
        JSON.stringify(message.attachments?.map((item) => item.id) ?? []) !== JSON.stringify(record.attachmentIds)) throw conflict('正式消息与已认领输入不一致')
    const event = this.db.prepare('SELECT session_id AS sessionId, run_id AS runId, type, data FROM run_events WHERE id = ?').get(conversationRecordId(eventRef)) as { sessionId: string; runId: string; type: string; data: string } | undefined
    const data = event ? JSON.parse(event.data) as { inputRef?: string; messageCommit?: { role?: string; messageId?: string } } : null
    if (!event || event.sessionId !== sessionId || event.runId !== message.runId || data?.inputRef !== inputRef ||
        data?.messageCommit?.role !== 'user' || data.messageCommit.messageId !== message.id ||
        event.type !== ('message.committed')) throw conflict('输入没有对应的正式提交')
    if (record.targetEventRef) {
      if (!this.db.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND run_id = ? AND type = 'custom.user_input' AND data_id = ?").get(sessionId, message.runId, inputRef)) throw corrupt('正式引导缺少原生上下文记录')
      const segment = this.db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND run_id = ? AND seq IS NOT NULL AND type IN ('run.created','run.reopened') ORDER BY seq DESC LIMIT 1").get(sessionId, message.runId) as { id: string } | undefined
      if (segment?.id !== record.targetEventRef) throw conflict('引导目标执行段已变化')
    }
    const attachments = this.validateAttachments(sessionId, record.attachmentIds)
    if (!isDeepStrictEqual(attachments, message.attachments ?? [])) throw conflict('队列附件清单已变化')
    const now = new Date().toISOString()
    const { commandSpans: _spans, ...delivered } = record
    this.update(inputRef, { ...delivered, state: 'delivered', input: null, references: [], attachmentIds: [], runId: message.runId,
      commitEventRef: eventRef, finishedAt: now, updatedAt: now, revision: record.revision + 1 })
  }

  hasPending(sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.failed') LIMIT 1").get(sessionId))
  }

  /** 失败项只在操作者恢复后重新参与调度，空闲时无需轮询这些会话。 */
  hasDispatchableInput(sessionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM run_events WHERE session_id = ?
      AND type IN ('session.input.queued','session.input.dispatching') LIMIT 1`).get(sessionId))
  }

  head(sessionId: string): string | null {
    return (this.db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND type = 'session.input.queued' ORDER BY run_events.id LIMIT 1").get(sessionId) as { id: string } | undefined)?.id ?? null
  }

  pause(sessionId: string, reason: SessionInputQueueState['pausedReason']): void {
    this.ensureQueue(sessionId)
    this.touch(sessionId, reason)
  }

  /** 统计当前 Agent 库中处于 queued 与 dispatching 的未完成待发输入总数。 */
  countPendingDispatchInputs(): number {
    const row = this.db.prepare("SELECT count(*) AS count FROM run_events WHERE session_id IS NOT NULL AND type IN ('session.input.queued','session.input.dispatching')").get() as { count: number }
    return row.count
  }

  /** 只在执行器退出后回收未送达认领；已送达记录永远不重新排队。 */
  releaseRun(runId: string, options?: { readonly shutdown?: boolean }): void {
    const run = this.db.prepare('SELECT session_id AS sessionId FROM runs WHERE id = ?').get(runId) as { sessionId: string } | undefined
    if (!run) return
    const rows = this.db.prepare("SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND type = 'session.input.dispatching' AND json_extract(data, '$.runId') = ?").all(run.sessionId, runId) as { id: string }[]
    for (const row of rows) {
      const record = this.get(row.id, run.sessionId).record
      const channelSource = record.delivery === 'steer' && this.db.prepare(`SELECT 1 FROM channel_inbox_messages
        WHERE message_kind = 'text' AND event_id = ? AND session_id = ? LIMIT 1`).get(conversationRecordId(row.id), run.sessionId)
      if (record.delivery === 'steer' && channelSource) {
        // SessionInputService 先将该渠道来源单独收口，再调用 releaseRun，避免其扩散为队列暂停。
        this.fail(row.id, 'INPUT_FAILED', false)
      } else {
        // 优雅停机/更新排空时确认尚未交付的本地输入（含未送达 steer）直接放回队首且不暂停队列，重启后自动续发。
        const pauseReason = options?.shutdown ? null : 'INPUT_FAILED'
        this.release(row.id, pauseReason)
      }
    }
  }

  /** 只回收正常对话已认领的输入；旧自动化队列记录保留原状，不恢复派发。 */
  recover(): void {
    const sessions = this.db.prepare('SELECT id, session_key AS sessionKey FROM sessions').all() as { id: string; sessionKey: string }[]
    const dispatching = this.db.prepare("SELECT CAST(id AS TEXT) AS id, session_id AS sessionId FROM run_events WHERE session_id = ? AND type = 'session.input.dispatching'")
    const rows = sessions.flatMap(({ id, sessionKey }) => parseSessionKey(sessionKey).kind === 'automation' ? [] :
      dispatching.all(id) as { id: string; sessionId: string }[])
    for (const row of rows) {
      const record = this.get(row.id, row.sessionId).record
      const channelSource = this.db.prepare(`SELECT 1 FROM channel_inbox_messages
        WHERE message_kind = 'text' AND event_id = ? AND session_id = ? LIMIT 1`).get(conversationRecordId(row.id), row.sessionId)
      // 无法确认交付的旧渠道引导隔离为 failed，禁止恢复成普通 queued 盲目重放。
      if (record.delivery === 'steer' && channelSource) this.fail(row.id, 'INPUT_FAILED', false)
      // 普通 queue 认领在尚未创建 Run 前中断，无重复执行风险，直接回队不暂停；崩溃后的本地 steer 保守暂停。
      else this.release(row.id, channelSource || record.webOrigin || record.delivery === 'queue' ? null : 'INPUT_FAILED')
    }
  }

  attachments(inputRef: string, ids: readonly string[]): readonly ChatAttachment[] {
    const { sessionId } = this.get(inputRef)
    return this.validateAttachments(sessionId, ids)
  }

  /** 队列载荷保存自己的附件清单；同 Session 的 ready 文件可被多项复用。 */
  private validateAttachments(sessionId: string, ids: readonly string[]): readonly ChatAttachment[] {
    return messageAttachments(this.db, sessionId, ids)
  }

  private update(inputRef: string, next: SessionInputRecord): void {
    this.assertTransaction()
    const { sessionId, record } = this.get(inputRef)
    assertSessionInputTransition(record, next)
    const result = this.db.prepare("UPDATE run_events SET type = ?, data = ? WHERE id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.delivered','session.input.cancelled','session.input.failed') AND json_extract(data, '$.revision') = ? AND json_extract(data, '$.state') = ?").run(`session.input.${next.state}`, stringifyStorageJson(next), conversationRecordId(inputRef), record.revision, record.state)
    if (result.changes !== 1) throw conflict('消息已变化')
    if (next.state === 'queued' || next.state === 'cancelled') releaseRemovedAttachments(this.db, sessionId, record.attachmentIds, next.attachmentIds)
    this.touch(sessionId)
  }

  private ensureQueue(sessionId: string): void {
    this.assertTransaction()
    if (this.queue(sessionId)) return
    const now = new Date().toISOString()
    const state: SessionInputQueueState = { version: 1, revision: 1, pausedReason: null, updatedAt: now }
    assertSessionRecord({ sessionId, runId: null, seq: null, type: 'session.input_queue', timestamp: now, data: state })
    this.db.prepare("INSERT INTO run_events(session_id, type, timestamp, data) VALUES (?,'session.input_queue',?,?)").run(sessionId, now, stringifyStorageJson(state))
  }

  private touch(sessionId: string, reason?: SessionInputQueueState['pausedReason']): void {
    this.assertTransaction()
    const previous = this.queue(sessionId)
    if (!previous) throw conflict('会话队列控制记录缺失')
    const next: SessionInputQueueState = { ...previous, revision: previous.revision + 1, updatedAt: new Date().toISOString(),
      ...(reason !== undefined ? { pausedReason: reason } : {}) }
    parseSessionInputQueueState(next)
    if (this.db.prepare("UPDATE run_events SET data = ? WHERE session_id = ? AND type = 'session.input_queue' AND json_extract(data, '$.revision') = ?").run(stringifyStorageJson(next), sessionId, previous.revision).changes !== 1) throw conflict('会话队列已变化')
  }

  private assertTransaction(): void {
    if (!this.db.inTransaction) throw Object.assign(new Error('输入队列写入必须在业务事务内'), { code: 'STORAGE_CONSISTENCY_ERROR' })
  }
}

function corrupt(message: string): Error { return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' }) }
function hash(value: string): string { return crypto.createHash('sha256').update(value).digest('hex') }
function conflict(message: string): Error { return Object.assign(new Error(message), { code: 'IDEMPOTENCY_CONFLICT' }) }
