import { assertChannelEvent, assertChannelMessageRow, channelRunIdSql, mapChannelOutput, saveChannelOutput, updateChannelMessages } from '../infrastructure/database/sqlite-channel-messages.js'
import type Database from 'better-sqlite3'
import { SqliteSessionInputs } from '../infrastructure/database/sqlite-session-inputs.js'
import {
  appendSessionInputText,
  isMergeableSessionInput,
  isSessionInputControl,
  isSessionInputDebounceElapsed,
  isWithinSessionInputDebounceWindow,
} from '../infrastructure/session-input-debounce.js'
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
  type RunExecutionSnapshot,
  type Session,
  type SaveChannelOutputInput,
  type ChannelSentMessage,
  type ChannelDeliveryRecord,
  type CompleteChannelDeliveryInput,
} from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'

type Row = Record<string, unknown>

/** 单 Agent 渠道存储：身份只在插入时固定，状态更新必须限定原状态，终态消息不可重开。 */
export class AgentChannelStore {
  private readonly sqlite: Database.Database
  readonly agentId: string

  constructor(manager: Pick<AgentStoreManager, 'getDatabase'>, agentId: string,
    private readonly isSessionDeleting: (sessionId: string) => boolean = () => false) {
    this.agentId = normalizeAgentId(agentId)
    this.sqlite = manager.getDatabase(this.agentId)
  }

  /** 本地序号由消息表自动生成；接收、会话指针和指令副作用在同一事务提交。 */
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
        eventId = new SqliteSessionInputs(this.sqlite).enqueue(session!.id, { input: input.message.input },
          `channel:${input.recordId}`, input.queueLimit, input.receivedAt)
        // 输入引用不再依赖条件唯一索引，关联检查和插入必须处于同一即时事务。
        if (this.sqlite.prepare("SELECT 1 FROM channel_messages WHERE direction = 0 AND kind = 'text' AND event_id = ? LIMIT 1").get(eventId)) {
          throw channelError('STORAGE_CONSISTENCY_ERROR', 'Input event already belongs to a channel message')
        }
      }
      this.sqlite.prepare(`INSERT INTO channel_messages
        (id,direction,kind,reply_to_id,channel_type,account_id,message_id,peer_kind,peer_id,sender_id,session_id,event_id,status,result_code,created_at,updated_at)
        VALUES (?,0,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        input.recordId, input.message.kind === 'command' ? 'command' : 'text',
        input.message.channelType, input.message.accountId, input.message.externalMessageId,
        input.message.peer.kind, input.message.peer.id, input.message.senderId, session?.id ?? null,
        eventId, status, outcomeCode, input.receivedAt, input.receivedAt,
      )
      const record = this.readInbound(input.recordId)
      if (!record) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Applied inbound row is missing')
      if (!Number.isSafeInteger(record.seq) || record.seq <= 0) {
        throw channelError('STORAGE_CONSISTENCY_ERROR', 'Agent channel receive sequence overflow')
      }
      if (!['queued', 'starting'].includes(record.status) && outcomeCode !== 'CHANNEL_INPUT_EMPTY') {
        saveChannelOutput(this.sqlite, { sourceId: record.id, kind: 'text', key: 'reply', eventId: null, updatedAt: input.receivedAt }, this.isSessionDeleting)
      }
      return { record, ...(commandRunId ? { commandRunId } : {}) }
    }).immediate()
  }

  /** 回收无创建 Run 的终态消息组；删除 Session 的消息由专用 Job 处理。 */
  async cleanupTerminal(now: string, limit: number, sessionId?: string): Promise<number> {
    const cutoff = new Date(Date.parse(now) - 30 * 86400000).toISOString()
    return this.sqlite.transaction(() => {
      const scope = sessionId === undefined
        ? `${channelRunIdSql('m')} IS NULL
          AND (m.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = m.session_id))
          AND m.updated_at <= @cutoff AND NOT EXISTS(SELECT 1 FROM channel_messages o WHERE o.reply_to_id = m.id AND o.updated_at > @cutoff)`
        : `m.session_id = @sessionId AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id = m.session_id)`
      return this.sqlite.prepare(`DELETE FROM channel_messages WHERE id IN (
        SELECT m.id FROM channel_messages m WHERE m.direction = 0 AND ${scope}
        AND m.status NOT IN ('queued','starting')
        AND NOT EXISTS(SELECT 1 FROM channel_messages o WHERE o.reply_to_id = m.id AND o.status IN ('pending','sending'))
        ORDER BY m.updated_at,m.seq LIMIT @limit)`).run({ cutoff, sessionId: sessionId ?? null, limit }).changes
    }).immediate()
  }

  async findAcceptance(channelType: string, accountId: string, messageId: string): Promise<ChannelInboundAcceptance | null> {
    return this.readAcceptance(channelType, accountId, messageId)
  }
  private readAcceptance(channelType: string, accountId: string, messageId: string): ChannelInboundAcceptance | null {
    const row = this.sqlite.prepare('SELECT * FROM channel_messages WHERE direction = 0 AND channel_type = ? AND account_id = ? AND message_id = ?')
      .get(channelType, accountId, messageId) as Row | undefined
    return row ? this.acceptance(row) : null
  }
  async getAcceptanceById(id: string): Promise<ChannelInboundAcceptance | null> {
    const row = this.sqlite.prepare('SELECT * FROM channel_messages WHERE id = ? AND direction = 0').get(id) as Row | undefined
    return row ? this.acceptance(row) : null
  }
  private acceptance(row: Row): ChannelInboundAcceptance {
    const record = this.mapInbound(row)
    if (record.kind !== 'command' || !record.eventId || !this.readSession(record.sessionId!)) return { record }
    const event = this.sqlite.prepare(`SELECT run_id AS runId FROM run_events
      WHERE id = ? AND session_id = ? AND type = 'run.cancel_requested'`)
      .get(conversationRecordId(record.eventId), record.sessionId) as { runId: string } | undefined
    if (!event) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Stop cancellation event is missing')
    return { record, commandRunId: event.runId }
  }
  async listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]> {
    return this.sqlite.prepare('SELECT DISTINCT channel_type AS channelType, account_id AS accountId FROM channel_messages').all() as ChannelDeliveryAccountKey[]
  }
  async getInboundById(id: string): Promise<ChannelInboundRecord | null> { return this.readInbound(id) }
  async getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null> { return this.readInboundByRunId(runId) }

  /** Run 创建前复核本地入站来源；已同事务绑定的消息返回原 Run ID。 */
  async validateRunStartSource(input: {
    session: Session
    runInput: string
    execution: RunExecutionSnapshot
  }): Promise<string | null> {
    assertRunExecutionSessionBinding(input.execution, input.session)
    if (input.execution.origin.kind !== 'channel') {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run has no channel source')
    }
    const record = this.readInbound(input.execution.origin.inboundMessageId)
    if (!record || !matchesChannelExecutionSnapshot(input.execution, record) ||
        record.agentId !== this.agentId || record.sessionId !== input.session.id ||
        record.sessionKey !== input.session.sessionKey) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Run differs from its persisted inbound source')
    }
    if (record.status === 'processed' && record.runId) return record.runId
    if (record.status !== 'starting' || record.runId !== null || record.input !== input.runInput) {
      throw channelError('CHANNEL_ROUTE_INVALID', 'Inbound source is not ready for Run creation')
    }
    return null
  }

  /** 按稳定 SessionKey 读取当前实体 ID；指针为空或路由不存在时返回 null。 */
  async getCurrentRouteSessionId(sessionKey: string): Promise<string | null> {
    const row = this.sqlite.prepare(`
      SELECT current_session_id FROM session_routes WHERE session_key = ?
    `).get(sessionKey) as { current_session_id: string | null } | undefined
    return row?.current_session_id ?? null
  }

  /** 只计算输入根消息；已删除 Session 的排重凭据不再占容量。 */
  async countCapacity(channelType: string, accountId: string, sessionId: string | null): Promise<{
    queuedGlobal: number; queuedSession: number; noRunGlobal: number; noRunAccount: number
  }> {
    const row = this.sqlite.prepare(`SELECT
      count(CASE WHEN status IN ('queued','starting') THEN 1 END) AS queuedGlobal,
      (SELECT count(*) FROM run_events e WHERE e.session_id = @sessionId
        AND e.type IN ('session.input.queued','session.input.dispatching','session.input.failed')) AS queuedSession,
      count(CASE WHEN status NOT IN ('queued','starting') AND ${channelRunIdSql('m')} IS NULL THEN 1 END) AS noRunGlobal,
      count(CASE WHEN status NOT IN ('queued','starting') AND ${channelRunIdSql('m')} IS NULL AND channel_type = @channelType AND account_id = @accountId THEN 1 END) AS noRunAccount
      FROM channel_messages m WHERE direction = 0 AND (session_id IS NULL OR EXISTS(SELECT 1 FROM sessions WHERE id = m.session_id))`)
      .get({ channelType, accountId, sessionId })
    return row as { queuedGlobal: number; queuedSession: number; noRunGlobal: number; noRunAccount: number }
  }

  async peekNextQueued(sessionId: string): Promise<ChannelInboundRecord | null> {
    const row = this.sqlite.prepare(`
      SELECT * FROM channel_messages WHERE direction = 0 AND session_id = ? AND status = 'queued'
        AND EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER) AND e.type = 'session.input.queued')
      ORDER BY seq LIMIT 1
    `).get(sessionId) as Row | undefined
    return row ? this.mapInbound(row) : null
  }

  /** 各 Session 按本库队首序号排列；返回值不携带跨库可比较的序号。 */
  async listQueuedSessionIds(): Promise<readonly string[]> {
    return (this.sqlite.prepare(`
      SELECT session_id AS sessionId
      FROM channel_messages WHERE direction = 0 AND status = 'queued' AND session_id IS NOT NULL
      GROUP BY session_id ORDER BY MIN(seq)
    `).all() as Array<{ sessionId: string }>).map((row) => row.sessionId)
  }

  async listQueuedSessionIdsForAccount(
    channelType: string,
    accountId: string,
  ): Promise<readonly string[]> {
    return (this.sqlite.prepare(`
      SELECT session_id AS sessionId
      FROM channel_messages WHERE channel_type = ? AND account_id = ?
        AND direction = 0 AND status = 'queued' AND session_id IS NOT NULL
      GROUP BY session_id ORDER BY MIN(seq)
    `).all(channelType, accountId) as Array<{ sessionId: string }>).map((row) => row.sessionId)
  }

  async listStarting(): Promise<readonly ChannelInboundRecord[]> {
    return (this.sqlite.prepare(`
      SELECT * FROM channel_messages WHERE direction = 0 AND status = 'starting'
      ORDER BY seq
    `).all() as Row[]).map((row) => this.mapInbound(row))
  }

  async listPendingAccountMessages(channelType: string, accountId: string): Promise<readonly ChannelInboundRecord[]> {
    return (this.sqlite.prepare(`SELECT m.* FROM channel_messages m WHERE m.direction = 0 AND channel_type = ? AND account_id = ?
      AND (m.status IN ('queued','starting') OR EXISTS(SELECT 1 FROM channel_messages o WHERE o.reply_to_id = m.id AND o.status IN ('pending','sending'))) ORDER BY m.seq`)
      .all(channelType, accountId) as Row[]).map((row) => this.mapInbound(row))
  }

  /** 账号收口与输入失败同事务，已经创建的 Run 不受投递关闭影响。 */
  async abandonPendingAtomic(input: AbandonChannelPendingStoreInput): Promise<void> {
    this.sqlite.transaction(() => {
      const ids = this.sqlite.prepare('SELECT id FROM channel_messages WHERE direction = 0 AND channel_type = ? AND account_id = ?').all(input.channelType, input.accountId) as { id: string }[]
      for (const { id } of ids) this.closePending(id, input.reason, input.updatedAt)
    }).immediate()
  }
  async revokeAccessAtomic(input: RevokeChannelAccessInput): Promise<void> {
    this.sqlite.transaction(() => {
      for (const id of new Set(input.messageIds)) {
        if (this.sqlite.prepare('SELECT 1 FROM channel_messages WHERE direction = 0 AND id = ? AND channel_type = ? AND account_id = ?').get(id,input.channelType,input.accountId)) {
          this.closePending(id, 'CHANNEL_ACCESS_REVOKED', input.updatedAt)
        }
      }
    }).immediate()
  }
  async failQueuedAtomic(input: FailChannelQueuedInput): Promise<void> {
    this.sqlite.transaction(() => {
      for (const id of new Set(input.messageIds)) {
        const changed = updateChannelMessages(this.sqlite, `UPDATE channel_messages SET status = 'failed', result_code = ?, updated_at = ? WHERE direction = 0 AND id = ? AND channel_type = ? AND account_id = ? AND status = 'queued'
          AND NOT EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER)
            AND e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'steer')`,
          input.outcomeCode,input.updatedAt,id,input.channelType,input.accountId)
        if (changed) this.closePending(id,input.outcomeCode,input.updatedAt)
      }
    }).immediate()
  }
  private closePending(id: string, reason: string, now: string): void {
    // 已被 Pi 认领的引导属于当前 Run，账号变更不能撤回或破坏其正式提交。
    updateChannelMessages(this.sqlite, `UPDATE channel_messages SET status = 'failed', result_code = ?, updated_at = ? WHERE id = ? AND direction = 0 AND status IN ('queued','starting')
      AND NOT EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER)
        AND e.type = 'session.input.dispatching' AND json_extract(e.data, '$.delivery') = 'steer')`,
      reason,now,id)
    updateChannelMessages(this.sqlite, "UPDATE channel_messages SET status = 'cancelled', result_code = ?, updated_at = ? WHERE reply_to_id = ? AND status IN ('pending','sending')",
      reason,now,id)
  }

  async getAccountStatistics(channelType: string, accountId: string): Promise<ChannelAccountStatistics> {
    const row = this.sqlite.prepare(`SELECT
      count(CASE WHEN m.status = 'queued' THEN 1 END) AS queuedCount,
      count(CASE WHEN m.status = 'starting' THEN 1 END) AS startingCount,
      count(CASE WHEN m.status NOT IN ('queued','starting') AND ${channelRunIdSql('m')} IS NULL THEN 1 END) AS noRunTerminalCount,
      count(CASE WHEN o.status IN ('pending','sending') THEN 1 END) AS pendingDeliveryCount,
      count(CASE WHEN o.status = 'failed' THEN 1 END) AS failedDeliveryCount,
      count(CASE WHEN o.status = 'cancelled' THEN 1 END) AS abandonedDeliveryCount,
      count(DISTINCT CASE WHEN r.status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling') THEN r.id END) AS activeRunCount,
      count(DISTINCT CASE WHEN r.status = 'interrupted' THEN r.id END) AS interruptedRunCount,
      count(DISTINCT CASE WHEN r.status = 'waiting_approval' THEN r.id END) AS waitingApprovalRunCount
      FROM channel_messages m LEFT JOIN channel_messages o ON o.reply_to_id = m.id AND o.kind = 'text'
      LEFT JOIN runs r ON r.id = ${channelRunIdSql('m')}
      WHERE m.direction = 0 AND m.channel_type = ? AND m.account_id = ? AND (m.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id = m.session_id))`)
      .get(channelType,accountId) as ChannelAccountStatistics
    return row
  }

  async claimNextQueued(input: ClaimChannelQueuedInput): Promise<ChannelInboundRecord | null> {
    return this.sqlite.transaction(() => {
      const inputs = new SqliteSessionInputs(this.sqlite)
      if (inputs.queue(input.sessionId)?.pausedReason) return null
      const active = this.sqlite.prepare(`
        SELECT 1 FROM runs WHERE session_id = ?
          AND status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling') LIMIT 1
      `).get(input.sessionId)
      if (active) return null
      const starting = this.sqlite.prepare(`
        SELECT 1 FROM channel_messages WHERE direction = 0 AND session_id = ?
          AND status = 'starting' LIMIT 1
      `).get(input.sessionId)
      if (starting) return null
      const candidate = this.sqlite.prepare(`
        SELECT * FROM channel_messages WHERE session_id = ?
          AND direction = 0 AND status = 'queued'
          AND EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER) AND e.type = 'session.input.queued')
          ORDER BY seq LIMIT 1
      `).get(input.sessionId) as Row | undefined
      if (!candidate) return null
      const candidateId = String(candidate.id)
      if (candidate.channel_type !== input.channelType || candidate.account_id !== input.accountId) {
        throw channelError('CHANNEL_ACCOUNT_IDENTITY_MISMATCH', 'FIFO head belongs to a different channel account')
      }
      const firstRecord = this.readInbound(candidateId)
      if (!firstRecord?.eventId || firstRecord.input === null) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Queued channel input is missing')
      let selected = { row: candidate, record: firstRecord }
      if (!isSessionInputControl(firstRecord.input)) {
        const pending = this.sqlite.prepare(`SELECT * FROM channel_messages WHERE session_id = ?
          AND direction = 0 AND kind = 'text' AND status = 'queued'
          AND EXISTS(SELECT 1 FROM run_events e WHERE e.id = CAST(channel_messages.event_id AS INTEGER) AND e.type = 'session.input.queued')
          ORDER BY seq LIMIT 21`).all(input.sessionId) as Row[]
        if (pending.length > 20) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Session channel input queue exceeds its bound')
        const group = [{ row: candidate, record: firstRecord }]
        const firstInput = inputs.get(firstRecord.eventId, firstRecord.sessionId!).record
        const mergeable = isMergeableSessionInput(firstInput)
        let mergedText = firstRecord.input
        for (const row of pending.slice(1)) {
          if (row.channel_type !== firstRecord.channelType || row.account_id !== firstRecord.accountId ||
              row.peer_kind !== firstRecord.peer.kind || row.peer_id !== firstRecord.peer.id || row.sender_id !== firstRecord.senderId) break
          const record = this.readInbound(String(row.id))
          if (!record?.eventId || record.input === null || isSessionInputControl(record.input) ||
              !isWithinSessionInputDebounceWindow(firstRecord.createdAt, group[group.length - 1]!.record.createdAt, record.createdAt)) break
          const nextInput = inputs.get(record.eventId, record.sessionId!).record
          if (!mergeable || !isMergeableSessionInput(nextInput)) break
          const combined = appendSessionInputText(mergedText, record.input)
          if (combined === null) break
          group.push({ row, record })
          mergedText = combined
        }
        const last = group[group.length - 1]!
        if (!isSessionInputDebounceElapsed(firstRecord.createdAt, last.record.createdAt, input.updatedAt)) return null
        if (group.length > 1) {
          for (const item of group.slice(0, -1)) {
            const oldInput = inputs.get(item.record.eventId!, item.record.sessionId!).record
            inputs.cancel(item.record.sessionId!, item.record.eventId!, oldInput.revision)
            updateChannelMessages(this.sqlite, `UPDATE channel_messages SET status = 'ignored', result_code = 'CHANNEL_INPUT_MERGED', updated_at = ?
              WHERE id = ? AND direction = 0 AND status = 'queued'`, input.updatedAt, item.row.id)
          }
          const latest = inputs.get(last.record.eventId!, last.record.sessionId!).record
          inputs.edit(last.record.sessionId!, last.record.eventId!, latest.revision, { input: mergedText })
        }
        selected = last
      }
      const claimed = updateChannelMessages(this.sqlite, `
        UPDATE channel_messages SET status = 'starting', updated_at = ?
        WHERE id = ? AND direction = 0 AND status = 'queued'
      `, input.updatedAt, selected.row.id)
      return claimed === 1 ? this.readInbound(String(selected.row.id)) : null
    }).immediate()
  }

  /** 确认 Run 创建事务已经提交的来源关联；不再以第二个事务补绑来源。 */
  async bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null> {
    return this.sqlite.transaction(() => {
      const record = this.readInbound(input.messageId)
      if (!record) return null
      const row = this.sqlite.prepare('SELECT session_id FROM runs WHERE id = ?')
        .get(input.runId) as { session_id: string } | undefined
      if (!row) return null
      if (record.status !== 'processed' || record.input !== input.expectedInput || record.runId !== input.runId || record.sessionId !== input.sessionId ||
          record.agentId !== this.agentId || row.session_id !== input.sessionId) {
        throw channelError('CHANNEL_ROUTE_INVALID', 'Run has no matching atomic inbound binding')
      }
      if (!this.sqlite.prepare("SELECT 1 FROM channel_messages WHERE reply_to_id = ? AND direction = 1 AND kind = 'text'").get(record.id)) throw channelError('STORAGE_CONSISTENCY_ERROR','Run source lost its main reply')
      return record
    }).immediate()
  }

  async requeueStarting(messageId: string, updatedAt: string): Promise<boolean> {
    return updateChannelMessages(this.sqlite, "UPDATE channel_messages SET status = 'queued', updated_at = ? WHERE id = ? AND direction = 0 AND status = 'starting'", updatedAt,messageId) === 1
  }
  /** 启动失败及回执身份原子提交，发送文案从已保存的结果码生成。 */
  async failBeforeRun(input: FailChannelInboundInput): Promise<ChannelInboundRecord | null> {
    return this.sqlite.transaction(() => {
      const changed = updateChannelMessages(this.sqlite, "UPDATE channel_messages SET status = 'failed', result_code = ?, updated_at = ? WHERE id = ? AND direction = 0 AND status IN ('queued','starting')",
        input.outcomeCode,input.updatedAt,input.messageId)
      const record = this.readInbound(input.messageId)
      if (changed && record && !input.suppressDelivery) saveChannelOutput(this.sqlite, { sourceId: record.id,kind:'text',key:'reply',eventId:null,updatedAt:input.updatedAt }, this.isSessionDeleting)
      return record
    }).immediate()
  }

  /** 活动执行单独投影审批/提示，即使文本主回复发送失败也不丢失审批入口。 */
  async listDeliverySources(): Promise<readonly ChannelInboundRecord[]> {
    return (this.sqlite.prepare(`SELECT m.* FROM channel_messages m WHERE m.direction = 0 AND (
      EXISTS(SELECT 1 FROM channel_messages o WHERE o.reply_to_id = m.id AND o.status IN ('pending','sending')) OR
      EXISTS(SELECT 1 FROM runs r WHERE r.id = ${channelRunIdSql('m')}
        AND r.status IN ('pending','running','waiting_approval','waiting_input','interrupted','cancelling'))) ORDER BY m.seq`)
      .all() as Row[]).map((row) => this.mapInbound(row))
  }
  /** 主回复由事务内查重维护；读取发现重复时拒绝任意选取一条继续发送。 */
  async getMainReply(sourceId: string): Promise<ChannelSentMessage | null> {
    const rows = this.sqlite.prepare("SELECT * FROM channel_messages WHERE reply_to_id = ? AND direction = 1 AND kind = 'text' LIMIT 2").all(sourceId) as Row[]
    if (rows.length > 1) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Inbound message has multiple main replies')
    return rows[0] ? mapChannelOutput(this.sqlite, rows[0]) : null
  }
  async saveOutput(input: SaveChannelOutputInput): Promise<ChannelSentMessage | null> {
    return this.sqlite.transaction(() => saveChannelOutput(this.sqlite,input,this.isSessionDeleting)).immediate()
  }
  async listPendingOutputs(sourceId: string): Promise<readonly ChannelDeliveryRecord[]> {
    const source = this.readInbound(sourceId)
    if (!source) return []
    return (this.sqlite.prepare("SELECT * FROM channel_messages WHERE reply_to_id = ? AND status IN ('pending','sending') ORDER BY seq").all(sourceId) as Row[])
      .map((row) => ({ message: mapChannelOutput(this.sqlite, row), source }))
  }
  /** 原会话可用且事件版本未变时进入 sending，失败返回 false，不发起网络操作。 */
  async beginSending(sourceId: string, messageId: string, expectedEventId: string | null, updatedAt: string): Promise<boolean> {
    const source = this.readInbound(sourceId)
    if (source?.sessionId && this.isSessionDeleting(source.sessionId)) return false
    return updateChannelMessages(this.sqlite, `UPDATE channel_messages SET status = 'sending', updated_at = ? WHERE id = ? AND reply_to_id = ? AND direction = 1
      AND status IN ('pending','sending') AND event_id IS ? AND EXISTS(SELECT 1 FROM channel_messages i WHERE i.id = channel_messages.reply_to_id
        AND (i.session_id IS NULL OR (EXISTS(SELECT 1 FROM sessions s WHERE s.id = i.session_id))))`,
      updatedAt,messageId,sourceId,expectedEventId) === 1
  }
  /** 仅接纳同一生成事件的回执；迟到结果不能覆盖新水位或已终结的发送状态。 */
  async completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean> {
    if (!['sending', 'sent', 'failed', 'skipped', 'cancelled'].includes(input.status)) {
      throw channelError('INVALID_ARGUMENTS', 'Invalid delivery result status')
    }
    return updateChannelMessages(this.sqlite, `UPDATE channel_messages SET status = ?,result_code = ?,updated_at = ?
      WHERE id = ? AND reply_to_id = ? AND direction = 1 AND status IN ('pending','sending') AND event_id IS ?`,
      input.status,input.resultCode ?? null,input.updatedAt,input.messageId,input.sourceId,input.expectedEventId) === 1
  }
  private readSession(id: string): Session | null {
    return this.sqlite.prepare('SELECT id,session_key AS sessionKey,agent_id AS agentId,created_at AS createdAt FROM sessions WHERE id = ?').get(id) as Session | undefined ?? null
  }
  private readInbound(id: string): ChannelInboundRecord | null {
    const row = this.sqlite.prepare('SELECT * FROM channel_messages WHERE id = ? AND direction = 0').get(id) as Row | undefined
    return row ? this.mapInbound(row) : null
  }
  private readInboundByRunId(runId: string): ChannelInboundRecord | null {
    const rows = this.sqlite.prepare(`SELECT m.* FROM runs r
      JOIN run_events e ON e.session_id = r.session_id AND e.run_id = r.id AND e.type = 'run.created'
      JOIN channel_messages m ON m.direction = 0 AND m.kind = 'text' AND m.session_id = r.session_id
        AND m.event_id = json_extract(e.data, '$.inputRef') WHERE r.id = ? LIMIT 2`).all(runId) as Row[]
    if (rows.length > 1) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Run input event has multiple channel sources')
    return rows[0] ? this.mapInbound(rows[0]) : null
  }
  /** 原 Session 不存在时仅保留排重事实，不能用当前路由补造旧执行身份。 */
  private mapInbound(row: Row): ChannelInboundRecord {
    assertChannelMessageRow(row)
    assertChannelEvent(this.sqlite, row)
    if (row.direction !== 0) throw channelError('STORAGE_CONSISTENCY_ERROR', 'Expected an inbound channel message')
    const session = row.session_id ? this.readSession(String(row.session_id)) : null
    const peer = { kind: row.peer_kind as ChannelInboundRecord['peer']['kind'],id:String(row.peer_id) }
    const route = session ? restoreChannelRoute(this.agentId,{ channelType:String(row.channel_type),accountId:String(row.account_id),peer,sessionKey:session.sessionKey }) : null
    const eventId = row.event_id == null ? null : String(row.event_id)
    const input = session && row.kind === 'text' && eventId ? new SqliteSessionInputs(this.sqlite).get(eventId, session.id).record : null
    return {
      seq:Number(row.seq),id:String(row.id),direction:0,kind:row.kind as ChannelInboundRecord['kind'],replyToId:null,
      channelType:String(row.channel_type),accountId:String(row.account_id),messageId:String(row.message_id),peer,senderId:String(row.sender_id),
      sessionId:row.session_id == null ? null : String(row.session_id),
      runId:input?.state === 'delivered' && input.delivery === 'queue' ? input.runId : null,
      eventId,inputRevision:input?.revision ?? null,
      input:input && session ? new SqliteSessionInputs(this.sqlite).readInput(eventId!, session.id) : null,status:row.status as ChannelInboundRecord['status'],resultCode:row.result_code == null ? null : String(row.result_code),
      createdAt:String(row.created_at),updatedAt:String(row.updated_at),agentId:this.agentId,
      sessionKey:session?.sessionKey ?? '',baseSessionKey:route?.baseSessionKey ?? '',runtimeKey:route?.runtimeKey ?? '',dmScope:route?.dmScope ?? null,
    }
  }

  private assertInput(input: ApplyChannelInboundInput): void {
    const { message, route, newSession } = input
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
