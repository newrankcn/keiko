import { randomUUID } from 'node:crypto'
import {
  channelInputStateSql, channelRunIdSql, closeChannelInput, findRunChannelInbox, inboxColumns, nextChannelSequence,
  readChannelInbox, readChannelOutbox, readRunDeliveryEvent, readWebReply, saveChannelOutbox, type InboxRow,
} from '../infrastructure/database/sqlite-channel-messages.js'
import type Database from 'better-sqlite3'
import { SqliteSessionInputs } from '../infrastructure/database/sqlite-session-inputs.js'
import { replaceSessionRoute, requestRunCancellation } from '../infrastructure/database/sqlite-session-controls.js'
import {
  buildChannelRuntimeKey,
  buildChannelSessionKey,
  assertRunExecutionSessionBinding,
  matchesChannelExecutionSnapshot,
  normalizeAgentId,
  parseSessionKey,
  restoreChannelRoute,
  conversationRecordId,
  type ApplyChannelInboundInput,
  type ChannelInboundAcceptance,
  type AbandonChannelPendingStoreInput,
  type BindChannelRunInput,
  type ChannelInboundRecord,
  type ClaimChannelQueuedInput,
  type ChannelAccountStatistics,
  type ChannelDeliveryAccountKey,
  type FailChannelInboundInput,
  type FailChannelQueuedInput,
  type RevokeChannelAccessInput,
  type ValidateChannelRunStartInput,
  type Session,
  type WebReplyTarget,
  type ChannelDeliveryVersion,
  type ChannelDeliveryRecord,
  type CompleteChannelDeliveryInput,
} from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'

/** 单 Agent 渠道存储：身份只在插入时固定，状态更新必须限定原状态，终态消息不可重开。 */
export class AgentChannelStore {
  private readonly sqlite: Database.Database
  readonly agentId: string

  constructor(manager: Pick<AgentStoreManager, 'getDatabase'>, agentId: string,
    private readonly isSessionDeleting: (sessionId: string) => boolean = () => false) {
    this.agentId = normalizeAgentId(agentId)
    this.sqlite = manager.getDatabase(this.agentId)
  }

  /** 本地序号在事务内分配；接收、会话指针和指令副作用在同一事务提交。 */
  applyInbound(input: ApplyChannelInboundInput): ChannelInboundAcceptance {
    this.assertInput(input)
    return this.sqlite.transaction(() => {
      const prior = this.readAcceptance(input.message.channelType, input.message.accountId, input.message.externalMessageId)
      if (prior) {
        if (prior.record.peer.kind !== input.message.peer.kind || prior.record.peer.id !== input.message.peer.id || prior.record.senderId !== input.message.senderId) {
          throw channelError('CHANNEL_MESSAGE_ID_CONFLICT', 'Inbound message source changed')
        }
        return prior
      }

      const route = this.sqlite.prepare(`
        SELECT current_session_id FROM session_routes WHERE session_key = ?
      `).get(input.route.baseSessionKey) as {
        current_session_id: string | null
      } | undefined
      if ((route?.current_session_id ?? null) !== input.expectedCurrentSessionId) {
        throw channelError('CHANNEL_ROUTE_INVALID', 'Receipt route pointer changed before local application')
      }
      let session = route?.current_session_id
        ? this.readSession(route.current_session_id) : null
      if (route?.current_session_id && (!session ||
          session.sessionKey !== input.route.baseSessionKey ||
          session.agentId !== this.agentId)) {
        throw channelError('CHANNEL_ROUTE_INVALID', 'Current Session route is invalid')
      }

      let status: ChannelInboundRecord['status']
      let outcomeCode: string | null = null
      let commandRunId: string | undefined
      let eventId: string | null = null
      if (input.message.kind === 'input') {
        status = input.admission === 'queue_full' ? 'rejected' : 'queued'
        if (status === 'rejected') outcomeCode = 'CHANNEL_QUEUE_FULL'
      } else if (input.message.kind === 'command') {
        status = 'processed'
        if (input.message.command === 'stop') {
          const active = session ? this.sqlite.prepare(`
            SELECT id FROM runs WHERE session_id = ?
              AND status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling')
          `).get(session.id) as { id: string } | undefined
            : undefined
          if (!active) outcomeCode = 'CHANNEL_NO_ACTIVE_RUN'
          else if (matchesStopOrigin(this.readInboundByRunId(active.id), input)) {
            commandRunId = active.id
            outcomeCode = 'CHANNEL_RUN_STOP_REQUESTED'
            requestRunCancellation(this.sqlite, active.id, input.receivedAt, 'USER_CANCELLED')
            const cancellation = this.sqlite.prepare(`SELECT CAST(id AS TEXT) AS id FROM run_events
              WHERE session_id = ? AND run_id = ? AND type = 'run.cancel_requested' ORDER BY seq DESC LIMIT 1`)
              .get(session!.id, active.id) as { id: string } | undefined
            if (!cancellation) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Stop target has no cancellation event')
            eventId = cancellation.id
          } else outcomeCode = 'CHANNEL_RUN_CONTROL_FORBIDDEN'
        } else {
          outcomeCode = 'CHANNEL_NEW_SESSION_CREATED'
        }
      } else {
        status = input.message.kind
        outcomeCode = input.message.reason
      }

      const resets = input.message.kind === 'command' &&
        (input.message.command === 'new' || input.message.command === 'clear')
      let createdSession: Session | null = null
      if (resets || (status === 'queued' && !session)) {
        createdSession = { ...input.newSession, sessionKey: input.route.baseSessionKey }
        replaceSessionRoute(this.sqlite, session?.id ?? null, createdSession)
        session = createdSession
      }
      if ((session?.id ?? null) !== input.targetSessionId) {
        throw channelError('CHANNEL_ROUTE_INVALID', 'Receipt target Session differs from local route')
      }

      if (status === 'queued' && input.message.kind === 'input') {
        const inputs = new SqliteSessionInputs(this.sqlite)
        const key = `channel:${input.recordId}`
        eventId = input.pendingImageIds?.length
          ? inputs.enqueueChannelImages(session!.id, input.message.input, input.pendingImageIds, key, input.queueLimit, input.receivedAt)
          : inputs.enqueue(session!.id, { input: input.message.input }, key, input.queueLimit, input.receivedAt)
        // 输入引用不再依赖条件唯一索引，关联检查和插入必须处于同一即时事务。
        if (this.sqlite.prepare("SELECT 1 FROM channel_inbox_messages WHERE message_kind = 'text' AND event_id = ? LIMIT 1").get(conversationRecordId(eventId))) {
          throw channelError('STORAGE_CONSISTENCY_ERROR', 'Input event already belongs to a channel message')
        }
      }
      const messageKind = input.message.kind !== 'command' ? 'text' : resets ? 'session_reset' : 'run_stop'
      this.sqlite.prepare(`INSERT INTO channel_inbox_messages
        (id, seq, message_kind, channel_type, account_id, message_id, peer_kind, peer_id, sender_id, session_id, event_id, result_code, received_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.recordId, nextChannelSequence(this.sqlite, 'channel_inbox_messages'),
        messageKind, input.message.channelType, input.message.accountId, input.message.externalMessageId,
        input.message.peer.kind, input.message.peer.id, input.message.senderId, session?.id ?? null,
        eventId === null ? null : conversationRecordId(eventId), outcomeCode, input.receivedAt)
      const record = this.readInbound(input.recordId)
      if (!record) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Applied inbound row is missing')
      if (outcomeCode && outcomeCode !== 'CHANNEL_INPUT_EMPTY') {
        saveChannelOutbox(this.sqlite, { inboxId: record.id, contentKind: messageKind === 'text' ? 'input_failure' : 'control_notice',
          deliveryKey: messageKind === 'text' ? `input-failure:${record.id}` : `control:${record.id}`,
          ...(eventId ? { contentRef: eventId } : {}), contentCode: outcomeCode, updatedAt: input.receivedAt })
      }
      return { record, ...(commandRunId ? { commandRunId } : {}) }
    }).immediate()
  }

  /** 只发布仍处在原版本的收件；附件 ready 与队列解锁必须同库、同事务成功。 */
  finishImagePreparation(expected: ChannelInboundRecord, publish: () => void, now: string): ChannelInboundRecord {
    return this.sqlite.transaction(() => {
      const current = this.readInbound(expected.id)
      if (!current?.channelImagesPending || !current.sessionId || !current.eventId || current.inputRevision === null ||
          current.sessionId !== expected.sessionId || current.eventId !== expected.eventId || current.inputRevision !== expected.inputRevision ||
          JSON.stringify(current.attachmentIds) !== JSON.stringify(expected.attachmentIds) || this.isSessionDeleting(current.sessionId)) {
        throw channelError('CHANNEL_IMAGE_PREPARATION_INTERRUPTED', 'Original channel image input is no longer preparing')
      }
      publish()
      new SqliteSessionInputs(this.sqlite).completeChannelImages(current.sessionId, current.eventId, current.inputRevision, now)
      return this.readInbound(expected.id)!
    }).immediate()
  }

  /** 进程退出后供应商凭据不再可用；仅结束未发布的批次，保留已就绪消息的队列位置。 */
  async recoverImagePreparations(now: string): Promise<void> {
    const pending = this.sqlite.prepare(`SELECT i.id FROM run_events e JOIN channel_inbox_messages i
      ON i.event_id = e.id AND i.session_id = e.session_id AND i.message_kind = 'text'
      WHERE e.session_id IS NOT NULL AND e.type = 'session.input.queued' AND json_extract(e.data, '$.channelImagesPending') = 1`).all() as { id: string }[]
    for (const { id } of pending) await this.failBeforeRun({ agentId: this.agentId, messageId: id,
      outcomeCode: 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED', updatedAt: now })
  }

  /** 到期发件先清理；有正式 Run 的收件是执行来源，随原 Session 清退。 */
  async cleanupTerminal(now: string, limit: number, sessionId?: string): Promise<number> {
    const cutoff = new Date(Date.parse(now) - 30 * 86400000).toISOString()
    return this.sqlite.transaction(() => {
      const scope = sessionId === undefined
        ? '(i.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id))'
        : 'i.session_id = @sessionId AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id)'
      const args = { cutoff, sessionId: sessionId ?? null, limit }
      const outputs = this.sqlite.prepare(`DELETE FROM channel_outbox_messages WHERE id IN (
        SELECT o.id FROM channel_outbox_messages o JOIN channel_inbox_messages i ON i.id = o.inbox_id
        WHERE ${scope} AND o.status NOT IN ('pending','sending') AND (@sessionId IS NOT NULL OR o.updated_at <= @cutoff)
        ORDER BY o.updated_at,o.seq LIMIT @limit)`).run(args).changes
      const inputs = this.sqlite.prepare(`DELETE FROM channel_inbox_messages WHERE id IN (
        SELECT i.id FROM channel_inbox_messages i WHERE ${scope}
          AND (@sessionId IS NOT NULL OR i.received_at <= @cutoff AND ${channelRunIdSql('i')} IS NULL)
          AND NOT ${channelInputStateSql('i', 'pending')}
          AND NOT EXISTS(SELECT 1 FROM channel_outbox_messages o WHERE o.inbox_id = i.id)
        ORDER BY i.received_at,i.seq LIMIT @limit)`).run(args).changes
      return outputs + inputs
    }).immediate()
  }

  async findAcceptance(channelType: string, accountId: string, messageId: string): Promise<ChannelInboundAcceptance | null> {
    return this.readAcceptance(channelType, accountId, messageId)
  }
  private readAcceptance(channelType: string, accountId: string, messageId: string): ChannelInboundAcceptance | null {
    const [row] = this.selectInboxes('i.channel_type = ? AND i.account_id = ? AND i.message_id = ?', channelType, accountId, messageId)
    return row ? this.acceptance(row) : null
  }
  async getAcceptanceById(id: string): Promise<ChannelInboundAcceptance | null> {
    const row = this.readInboxRow(id)
    return row ? this.acceptance(row) : null
  }
  private acceptance(row: InboxRow): ChannelInboundAcceptance {
    const record = this.mapInbound(row)
    if (record.messageKind !== 'run_stop' || !record.eventId || !this.readSession(record.sessionId!)) return { record }
    const event = this.sqlite.prepare(`SELECT run_id AS runId FROM run_events
      WHERE id = ? AND session_id = ? AND type = 'run.cancel_requested'`)
      .get(conversationRecordId(record.eventId), record.sessionId) as { runId: string } | undefined
    if (!event) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Stop cancellation event is missing')
    return { record, commandRunId: event.runId }
  }
  async listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]> {
    return this.sqlite.prepare('SELECT DISTINCT channel_type AS channelType, account_id AS accountId FROM channel_inbox_messages').all() as ChannelDeliveryAccountKey[]
  }
  async getInboundById(id: string): Promise<ChannelInboundRecord | null> { return this.readInbound(id) }
  async getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null> { return this.readInboundByRunId(runId) }

  /** Run 创建前复核来源；已同事务绑定的消息返回原 Run ID。 */
  async validateRunStartSource(input: ValidateChannelRunStartInput): Promise<string | null> {
    assertRunExecutionSessionBinding(input.execution, input.session)
    if (input.execution.origin.kind !== 'channel') throw channelError('CHANNEL_ROUTE_INVALID', 'Run has no channel source')
    const record = this.readInbound(input.execution.origin.inboundMessageId)
    if (!record || !matchesChannelExecutionSnapshot(input.execution, record) || record.agentId !== this.agentId ||
        record.sessionId !== input.session.id || record.sessionKey !== input.session.sessionKey ||
        input.inputRef !== undefined && record.eventId !== input.inputRef) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run differs from its persisted inbound source')
    }
    if (record.status === 'processed' && record.runId) return record.runId
    if (record.status !== 'starting' || record.runId !== null || record.input !== input.runInput ||
        input.inputRevision !== undefined && record.inputRevision !== input.inputRevision ||
        JSON.stringify(record.attachmentIds ?? []) !== JSON.stringify(input.attachmentIds)) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Inbound source is not ready for Run creation')
    }
    return null
  }

  async getCurrentRouteSessionId(sessionKey: string): Promise<string | null> {
    const row = this.sqlite.prepare('SELECT current_session_id FROM session_routes WHERE session_key = ?')
      .get(sessionKey) as { current_session_id: string | null } | undefined
    return row?.current_session_id ?? null
  }

  /** 已删除 Session 的排重凭据不再占容量。 */
  async countCapacity(channelType: string, accountId: string, sessionId: string | null): Promise<{
    queuedGlobal: number; queuedSession: number; noRunGlobal: number; noRunAccount: number
  }> {
    const pending = channelInputStateSql('i', 'pending')
    return this.sqlite.prepare(`SELECT count(CASE WHEN ${pending} THEN 1 END) AS queuedGlobal,
      (SELECT count(*) FROM run_events e WHERE e.session_id = @sessionId
        AND e.type IN ('session.input.queued','session.input.dispatching','session.input.failed')) AS queuedSession,
      count(CASE WHEN NOT ${pending} AND ${channelRunIdSql('i')} IS NULL THEN 1 END) AS noRunGlobal,
      count(CASE WHEN NOT ${pending} AND ${channelRunIdSql('i')} IS NULL AND channel_type = @channelType AND account_id = @accountId THEN 1 END) AS noRunAccount
      FROM channel_inbox_messages i WHERE i.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id)`)
      .get({ channelType, accountId, sessionId }) as { queuedGlobal: number; queuedSession: number; noRunGlobal: number; noRunAccount: number }
  }

  /** 从统一队列读取队首；本地输入不会被渠道越过。 */
  async peekNextQueued(sessionId: string): Promise<ChannelInboundRecord | null> {
    const head = new SqliteSessionInputs(this.sqlite).head(sessionId)
    const row = head ? this.readInboxForInput(sessionId, head) : null
    return row ? this.mapInbound(row) : null
  }

  async listStarting(): Promise<readonly ChannelInboundRecord[]> {
    return this.selectInboxes(`${channelInputStateSql('i', 'starting')} ORDER BY i.event_id`).map((row) => this.mapInbound(row))
  }

  async listPendingAccountMessages(channelType: string, accountId: string): Promise<readonly ChannelInboundRecord[]> {
    return this.pendingAccountRows(channelType, accountId).map((row) => this.mapInbound(row))
  }
  private pendingAccountRows(channelType: string, accountId: string): InboxRow[] {
    return this.selectInboxes(`i.channel_type = ? AND i.account_id = ? AND (${channelInputStateSql('i', 'pending')} OR
      EXISTS(SELECT 1 FROM channel_outbox_messages o WHERE o.inbox_id = i.id AND o.status = 'pending')) ORDER BY i.seq`, channelType, accountId)
  }

  /** 关闭账号尚未开始的工作；已有 Run 及进行中的网络尝试保留。 */
  async abandonPendingAtomic(input: AbandonChannelPendingStoreInput): Promise<void> {
    this.sqlite.transaction(() => {
      for (const row of this.pendingAccountRows(input.channelType, input.accountId)) this.closePending(row, input.reason, input.updatedAt)
    }).immediate()
  }

  async revokeAccessAtomic(input: RevokeChannelAccessInput): Promise<void> {
    this.sqlite.transaction(() => {
      for (const id of new Set(input.messageIds)) {
        const row = this.readInboxRow(id)
        if (row?.channel_type === input.channelType && row.account_id === input.accountId) this.closePending(row, 'CHANNEL_ACCESS_REVOKED', input.updatedAt)
      }
    }).immediate()
  }

  async failQueuedAtomic(input: FailChannelQueuedInput): Promise<void> {
    this.sqlite.transaction(() => {
      for (const id of new Set(input.messageIds)) {
        const [row] = this.selectInboxes(`i.id = ? AND i.channel_type = ? AND i.account_id = ? AND ${channelInputStateSql('i', 'queued')}`,
          id, input.channelType, input.accountId)
        if (row) this.closePending(row, input.outcomeCode, input.updatedAt)
      }
    }).immediate()
  }

  private closePending(row: InboxRow, reason: string, now: string): void {
    closeChannelInput(this.sqlite, row, reason, now)
    this.sqlite.prepare(`UPDATE channel_outbox_messages SET status = 'cancelled', result_code = ?, updated_at = ?
      WHERE inbox_id = ? AND status = 'pending'`).run(reason, now, row.id)
  }

  /** 分开计算输入与输出数量；一个来源可能有多条审批或状态提示。 */
  async getAccountStatistics(channelType: string, accountId: string): Promise<ChannelAccountStatistics> {
    return this.sqlite.prepare(`WITH owned AS (
      SELECT i.*, ${channelRunIdSql('i')} AS run_id FROM channel_inbox_messages i
      WHERE i.channel_type = ? AND i.account_id = ? AND (i.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id))
    ) SELECT
      count(CASE WHEN ${channelInputStateSql('i', 'queued')} THEN 1 END) AS queuedCount,
      count(CASE WHEN ${channelInputStateSql('i', 'starting')} THEN 1 END) AS startingCount,
      count(CASE WHEN NOT ${channelInputStateSql('i', 'pending')} AND i.run_id IS NULL THEN 1 END) AS noRunTerminalCount,
      count(DISTINCT CASE WHEN r.status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling') THEN r.id END) AS activeRunCount,
      count(DISTINCT CASE WHEN r.status = 'interrupted' THEN r.id END) AS interruptedRunCount,
      count(DISTINCT CASE WHEN r.status = 'waiting_approval' THEN r.id END) AS waitingApprovalRunCount,
      (SELECT count(*) FROM channel_outbox_messages o JOIN owned i ON i.id = o.inbox_id WHERE o.status IN ('pending','sending')) AS pendingDeliveryCount,
      (SELECT count(*) FROM channel_outbox_messages o JOIN owned i ON i.id = o.inbox_id WHERE o.status IN ('failed','unknown')) AS failedDeliveryCount,
      (SELECT count(*) FROM channel_outbox_messages o JOIN owned i ON i.id = o.inbox_id WHERE o.status = 'cancelled') AS abandonedDeliveryCount
      FROM owned i LEFT JOIN runs r ON r.id = i.run_id`).get(channelType, accountId) as ChannelAccountStatistics
  }

  async claimNextQueued(input: Omit<ClaimChannelQueuedInput, 'agentId'>): Promise<ChannelInboundRecord | null> {
    return this.sqlite.transaction(() => {
      const inputs = new SqliteSessionInputs(this.sqlite)
      if (this.sqlite.prepare(`SELECT 1 FROM runs WHERE session_id = ?
          AND status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling') LIMIT 1`).get(input.sessionId) ||
          this.sqlite.prepare(`SELECT 1 FROM run_events WHERE session_id = ? AND type = 'session.input.dispatching' LIMIT 1`).get(input.sessionId)) return null
      const head = inputs.head(input.sessionId)
      if (!head) return null
      const row = this.readInboxForInput(input.sessionId, head)
      if (row?.channel_type !== input.channelType || row.account_id !== input.accountId) return null
      const claimed = inputs.claimChannelHead(input.sessionId, head, inputs.get(head, input.sessionId).record.revision, input.updatedAt)
      if (!claimed) return null
      const selected = this.readInboxForInput(input.sessionId, claimed.ref)
      if (!selected) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Claimed input is missing its original inbox')
      return this.mapInbound(selected)
    }).immediate()
  }

  /** 核对 Run 创建事务的正式关联；不补做第二次绑定。 */
  async bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null> {
    const record = this.readInbound(input.messageId)
    if (!record) return null
    if (record.status !== 'processed' || record.input !== input.expectedInput || record.runId !== input.runId || record.sessionId !== input.sessionId) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run has no matching atomic inbound binding')
    }
    return record
  }

  async requeueStarting(messageId: string, _updatedAt: string): Promise<boolean> {
    return this.sqlite.transaction(() => {
      const record = this.readInbound(messageId)
      if (record?.status !== 'starting' || !record.eventId) return false
      new SqliteSessionInputs(this.sqlite).release(record.eventId)
      return true
    }).immediate()
  }

  /** 失败和提示待办共用事务；首次收件结果保持不变。 */
  async failBeforeRun(input: FailChannelInboundInput): Promise<ChannelInboundRecord | null> {
    return this.sqlite.transaction(() => {
      const row = this.readInboxRow(input.messageId)
      if (!row) return null
      if (closeChannelInput(this.sqlite, row, input.outcomeCode, input.updatedAt, true) && !input.suppressDelivery &&
          !(row.session_id && this.isSessionDeleting(row.session_id))) {
        saveChannelOutbox(this.sqlite, { inboxId: row.id, contentKind: 'input_failure',
          deliveryKey: `input-failure:${row.event_ref ?? row.id}`, contentCode: input.outcomeCode, updatedAt: input.updatedAt })
      }
      return this.mapInbound(row)
    }).immediate()
  }

  /** 只用当前路由上已创建过 Run 的真实收件寻址。按发送者复核群名单后再按账号和对端去重。 */
  webReplyTargets(sessionId: string, allowed: (session: Session, target: WebReplyTarget, senderId: string) => boolean,
    inboxId?: string): WebReplyTarget[] {
    const session = this.readSession(sessionId)
    if (session?.status !== 'active' || this.isSessionDeleting(sessionId) || !this.sqlite.prepare(
      'SELECT 1 FROM session_routes WHERE session_key = ? AND current_session_id = ?',
    ).get(session.sessionKey, sessionId)) return []
    const rows = this.sqlite.prepare(`SELECT i.id, i.channel_type, i.account_id, i.peer_kind, i.peer_id, i.sender_id, MAX(i.seq) AS seq
      FROM channel_inbox_messages i
      JOIN run_events e ON e.id = i.event_id AND e.session_id = i.session_id AND e.type = 'session.input.delivered'
      JOIN runs r ON r.id = json_extract(e.data, '$.runId') AND r.session_id = i.session_id
      WHERE i.session_id = ? AND i.message_kind = 'text' AND json_extract(e.data, '$.delivery') = 'queue'
        ${inboxId === undefined ? '' : 'AND i.id = ?'}
        AND EXISTS (SELECT 1 FROM run_events c WHERE c.session_id = r.session_id AND c.run_id = r.id
          AND c.type = 'run.created' AND json_extract(c.data, '$.inputRef') = CAST(i.event_id AS TEXT))
      GROUP BY i.channel_type, i.account_id, i.peer_kind, i.peer_id, i.sender_id ORDER BY seq DESC`)
      .all(...(inboxId === undefined ? [sessionId] : [sessionId, inboxId])) as InboxRow[]
    const targets = new Map<string, WebReplyTarget>()
    for (const row of rows) {
      const key = JSON.stringify([row.channel_type, row.account_id, row.peer_kind, row.peer_id])
      if (targets.has(key) || !row.sender_id) continue
      const target = { inboxId: row.id, channelType: row.channel_type, accountId: row.account_id,
        peer: { kind: row.peer_kind, id: row.peer_id } }
      if (allowed(session, target, row.sender_id)) targets.set(key, target)
    }
    return [...targets.values()]
  }

  /** 同一收件同时有预览和待办时只按发件序号排序，两张表的序号独立分配。 */
  async listDeliverySources(): Promise<readonly ChannelInboundRecord[]> {
    return (this.sqlite.prepare(`WITH work AS (
      SELECT inbox_id AS id, seq AS pending_seq FROM channel_outbox_messages
      WHERE status = 'pending' AND content_code IS NOT 'CHANNEL_LEGACY_AWAITING_FINAL'
      UNION ALL
      SELECT source.id, NULL FROM runs r JOIN run_events e
        ON e.session_id = r.session_id AND e.run_id = r.id AND e.type = 'run.created'
      JOIN channel_inbox_messages source ON source.event_id = CAST(json_extract(e.data,'$.inputRef') AS INTEGER)
        AND source.session_id = r.session_id AND source.message_kind = 'text'
      WHERE r.status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling')
    ), ready AS (SELECT id, MIN(pending_seq) AS first_seq FROM work GROUP BY id)
    SELECT ${inboxColumns} FROM ready w JOIN channel_inbox_messages i ON i.id = w.id
    ORDER BY w.first_seq IS NULL, w.first_seq, i.seq`)
      .all() as InboxRow[]).map((row) => this.mapInbound(row))
  }

  /** 只加载本次需要渲染的发件，避免每次轮询都读取同一历史收件的所有 Web 回答。 */
  async listPendingOutputs(inboxId: string, limit = -1): Promise<readonly ChannelDeliveryRecord[]> {
    const source = this.readInbound(inboxId)
    if (!source) return []
    return (this.sqlite.prepare(`SELECT * FROM channel_outbox_messages WHERE inbox_id = ? AND status = 'pending'
      AND content_code IS NOT 'CHANNEL_LEGACY_AWAITING_FINAL' ORDER BY seq LIMIT ?`).all(inboxId, limit) as Record<string, unknown>[])
      .map((row) => {
        const message = readChannelOutbox(row)
        if (message.contentKind !== 'web_final_text' || !source.sessionId) return { message, source }
        return { message, source, webReply: readWebReply(this.sqlite, source.sessionId, message) }
      })
  }

  /** 只从本 Agent 库读取原 Run 的已提交正式内容。 */
  getRunDeliveryEvent(sessionId: string, runId: string, eventRef: string) {
    return readRunDeliveryEvent(this.sqlite, sessionId, runId, eventRef)
  }

  /** 认领时再次核对同账号同对端的发件顺序，避免扫描后队首变化导致越序。 */
  async beginSending(input: ChannelDeliveryVersion, updatedAt: string): Promise<string | null> {
    const source = this.readInboxRow(input.inboxId)
    if (!source || source.session_id && this.isSessionDeleting(source.session_id)) return null
    const attemptId = randomUUID()
    const changed = this.sqlite.prepare(`UPDATE channel_outbox_messages SET status = 'sending', attempt_id = ?, attempt_started_at = ?, updated_at = ?
      WHERE id = ? AND inbox_id = ? AND status = 'pending' AND content_version = ?
      AND NOT EXISTS (SELECT 1 FROM (
          SELECT seq, inbox_id FROM channel_outbox_messages
            WHERE status = 'pending' AND content_code IS NOT 'CHANNEL_LEGACY_AWAITING_FINAL'
          UNION ALL
          SELECT seq, inbox_id FROM channel_outbox_messages WHERE status = 'sending'
        ) earlier
        JOIN channel_inbox_messages peer ON peer.id = earlier.inbox_id
        WHERE earlier.seq < channel_outbox_messages.seq
          AND peer.channel_type = ? AND peer.account_id = ? AND peer.peer_kind = ? AND peer.peer_id = ?)
      AND EXISTS(SELECT 1 FROM channel_inbox_messages i WHERE i.id = channel_outbox_messages.inbox_id
        AND (i.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id)))`)
      .run(attemptId, updatedAt, updatedAt, input.messageId, input.inboxId, input.contentVersion,
        source.channel_type, source.account_id, source.peer_kind, source.peer_id).changes
    return changed === 1 ? attemptId : null
  }

  /** 回执必须匹配版本和尝试；未认领只允许直接失败或取消。 */
  async completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean> {
    if (input.attemptId === null && !['failed', 'cancelled'].includes(input.status)) return false
    return this.sqlite.prepare(`UPDATE channel_outbox_messages SET status = ?, platform_receipt = ?, result_code = ?, updated_at = ?
      WHERE id = ? AND inbox_id = ? AND content_version = ? AND attempt_id IS ? AND status = ?`)
      .run(input.status, input.platformReceipt ?? null, input.resultCode ?? null, input.updatedAt, input.messageId, input.inboxId,
        input.contentVersion, input.attemptId, input.attemptId === null ? 'pending' : 'sending').changes === 1
  }

  /** 重启时无法确认旧请求是否到达平台，保留原尝试身份供核对。 */
  async recoverDeliveryAttempts(now: string): Promise<void> {
    this.sqlite.prepare(`UPDATE channel_outbox_messages SET status = 'unknown', result_code = 'CHANNEL_REPLY_OUTCOME_UNKNOWN', updated_at = ?
      WHERE status = 'sending'`).run(now)
  }

  private readSession(id: string): Session | null {
    return this.sqlite.prepare('SELECT id,session_key AS sessionKey,agent_id AS agentId,status,created_at AS createdAt FROM sessions WHERE id = ?').get(id) as Session | undefined ?? null
  }
  private selectInboxes(predicate: string, ...params: unknown[]): InboxRow[] {
    return this.sqlite.prepare(`SELECT ${inboxColumns} FROM channel_inbox_messages i WHERE ${predicate}`).all(...params) as InboxRow[]
  }
  private readInboxRow(id: string): InboxRow | null {
    return this.selectInboxes('i.id = ?', id)[0] ?? null
  }
  private readInboxForInput(sessionId: string, ref: string): InboxRow | null {
    const rows = this.selectInboxes("i.session_id = ? AND i.message_kind = 'text' AND i.event_id = ? LIMIT 2", sessionId, conversationRecordId(ref))
    if (rows.length > 1) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Input event has multiple channel sources')
    return rows[0] ?? null
  }
  private readInbound(id: string): ChannelInboundRecord | null {
    const row = this.readInboxRow(id)
    return row ? this.mapInbound(row) : null
  }
  private readInboundByRunId(runId: string): ChannelInboundRecord | null {
    const row = findRunChannelInbox(this.sqlite, runId)
    return row ? this.mapInbound(row) : null
  }

  /** 状态从原输入投影；已删除的会话不会重新绑定到当前路由。 */
  private mapInbound(row: InboxRow): ChannelInboundRecord {
    const fact = readChannelInbox(this.sqlite, row)
    const session = fact.sessionId ? this.readSession(fact.sessionId) : null
    const route = session ? restoreChannelRoute(this.agentId, { ...fact, sessionKey: session.sessionKey }) : null
    const inputs = new SqliteSessionInputs(this.sqlite)
    const input = session && fact.messageKind === 'text' && fact.eventId ? inputs.get(fact.eventId, session.id).record : null
    const status: ChannelInboundRecord['status'] = fact.messageKind !== 'text' ? 'processed'
      : input?.state === 'queued' ? 'queued'
      : input?.state === 'dispatching' ? input.delivery === 'queue' ? 'starting' : 'queued'
      : input?.state === 'delivered' ? 'processed'
      : ['CHANNEL_INPUT_EMPTY', 'CHANNEL_MESSAGE_UNSUPPORTED', 'CHANNEL_INPUT_MERGED'].includes(input?.errorCode ?? fact.resultCode ?? '') ? 'ignored'
      : ['CHANNEL_QUEUE_FULL', 'CHANNEL_INPUT_TOO_LARGE', 'CHANNEL_IMAGE_CONTROL_UNSUPPORTED', 'CHANNEL_IMAGE_BUSY',
          'ATTACHMENT_INVALID', 'ATTACHMENT_LIMIT_EXCEEDED', 'MODEL_NOT_FOUND', 'MODEL_IMAGE_UNSUPPORTED'].includes(fact.resultCode ?? '') ? 'rejected' : 'failed'
    return { ...fact, senderId: fact.senderId!, agentId: this.agentId, status,
      runId: input?.state === 'delivered' && input.delivery === 'queue' ? input.runId : null,
      inputRevision: input?.revision ?? null, input: input && session ? inputs.readInput(fact.eventId!, session.id) : null,
      ...(input?.attachmentIds.length ? { attachmentIds: input.attachmentIds } : {}),
      ...(input?.channelImagesPending ? { channelImagesPending: true } : {}),
      sessionKey: session?.sessionKey ?? '', baseSessionKey: route?.baseSessionKey ?? '', runtimeKey: route?.runtimeKey ?? '', dmScope: route?.dmScope ?? null }
  }

  private assertInput(input: ApplyChannelInboundInput): void {
    const { message, route, newSession } = input
    const expectedImages = message.kind === 'input' && input.admission === 'accepted' ? message.imageCount ?? 0 : 0
    if ((input.pendingImageIds?.length ?? 0) !== expectedImages) {
      throw channelError('ATTACHMENT_INVALID', 'Pending attachment list differs from the accepted channel input')
    }
    if ((message.peer.kind === 'direct' && ![
          'main', 'per-channel-peer', 'per-account-channel-peer',
        ].includes(route.dmScope ?? '')) ||
        (message.peer.kind !== 'direct' && route.dmScope !== undefined) ||
        route.agentId !== this.agentId || newSession.agentId !== this.agentId ||
        newSession.sessionKey !== route.baseSessionKey ||
        route.channelType !== message.channelType || route.accountId !== message.accountId ||
        route.peer.kind !== message.peer.kind || route.peer.id !== message.peer.id ||
        parseSessionKey(route.baseSessionKey).agentId !== this.agentId ||
        buildChannelSessionKey({
          agentId: this.agentId, channel: message.channelType,
          accountId: message.accountId, peer: message.peer,
          dmScope: route.dmScope ?? 'main',
        }) !== route.baseSessionKey ||
        buildChannelRuntimeKey({
          agentId: this.agentId, channel: message.channelType,
          accountId: message.accountId, peer: message.peer,
        }) !== route.runtimeKey) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Receipt target does not match its trusted route')
    }
  }
}

/** 停止指令只控制同渠道、账号、对端和发起人的 Run，来源取原始入站关联。 */
function matchesStopOrigin(
  source: ChannelInboundRecord | null,
  input: ApplyChannelInboundInput,
): boolean {
  const message = input.message
  return source !== null && source.status === 'processed' &&
    source.sessionId === input.targetSessionId && source.agentId === input.route.agentId &&
    source.baseSessionKey === input.route.baseSessionKey && source.runtimeKey === input.route.runtimeKey &&
    source.channelType === message.channelType && source.accountId === message.accountId &&
    source.senderId === message.senderId &&
    source.peer.kind === message.peer.kind && source.peer.id === message.peer.id
}

function channelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
