import { channelInputStateSql, closeSessionChannelMessages, findRunChannelInbox, inboxColumns, saveChannelRunOutput, type InboxRow } from './sqlite-channel-messages.js'
import { isSharedChannelSession, replaceSessionRoute, requestRunCancellation } from './sqlite-session-controls.js'
import { assertStorageEnum, stringifyStorageJson } from './sqlite-value-validation.js'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'
import { SqliteTaskGroups, type TaskGroupMutationOutcome } from './sqlite-task-groups.js'
import { assertStoredRecord, insertStoredRecord, bindToolEntry } from './sqlite-record-validation.js'
import { projectToolContexts, recordToolContexts, resolveToolOrigin, type ToolContextSelection } from './sqlite-tool-context.js'
import { COMMITTED_SESSION_FILE, failedMcpFileDelivery, revokeSessionFilesForRun, type McpResultFileSource } from './sqlite-session-files.js'
import { parsePositiveVersion, resourceVersionConflict } from '../../transport/http/concurrency.js'
import { redactSensitiveText } from '../file-logger.js'
import {
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  TASK_GROUP_STATE_RECORD_TYPE,
  TOOL_CONTEXT_RECORD_TYPES,
  assertSessionRecord,
  compactNotificationText,
  conversationRecordId,
} from '@keiko/protocol'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { acceptMessageAttachments, isAcceptedAttachmentList, markSandboxChatAttachmentsDelivered, releaseRemovedAttachments } from './sqlite-chat-attachments.js'
import { QUESTION_TOOL_NAME, QUESTION_LIMITS, parseQuestionItems, parseQuestionResolution, questionResultOutput, type RunQuestion, type QuestionItem, type ResolveQuestionInput } from '@keiko/protocol'
import type { HistoryBaseline, HistoryBatchInput, HistoryMessage, HistoryNewInput, HistoryPageInput } from '@keiko/protocol'
import type Database from 'better-sqlite3'
import type { RunState, RunSubmissionReceipt } from '@keiko/protocol'
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lt, max, or, sql } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import {
  RUN_EVENT_TYPES,
  AUTOMATION_RUN_TIMEOUT_MS,
  parseChatAttachments,
  createSessionFileRef,
  parseSessionFilePath,
  parseContentReferences,
  isRunTerminalStatus,
  isRunCancelPending,
  isAutomationFollowupText,
  serializeRunSubmissionRequest,
  requiresVaultApproval,
  assertRunExecutionSnapshot,
  assertRunExecutionSessionBinding,
  normalizeAgentId,
  normalizeSessionKey,
  normalizeSessionTitle,
  parseSessionKey,
  restoreChannelRoute,
  classifyInput, parseCommandSpans, editCommandSpans,
  isPlanModeOnlyRun,
  isPlanImplementationTarget,
  isSessionMode,
  isAccessMode,
  isAgentExecutionMode,
  DEFAULT_SESSION_ROUTING_SETTINGS,
  getSessionExpiresAt,
  type SessionHistoryCleanupSettings,
  type SessionHistoryScan,
  type ExpiredSession,
  type Message,
  type ConversationContent,
  type Approval,
  type ApprovalDecision,
  type ApprovalRequestedEventData,
  type NotificationAttentionItem,
  type NotificationEventPayload,
  type Run,
  type RunExecutionSnapshot,
  type RunCreatedEventData,
  type RunCancelRequestedEventData,
  type RunReopenedEventData,
  type RunAccessPolicyChangedEventData,
  type RunEvent,
  type RunCompletedEventData,
  type RunFailedEventData,
  type RunStatus,
  type MessageCommittedEventData,
  type ToolStartedEventData,
  type ToolFinishedEventData,
  type Session,
  type SessionTitleJob,
  type SessionSummary,
  type SessionRecordEnvelope,
  type SessionMessageIndex,
  type UpdateSessionInput,
  type SessionRunAccessPolicyUpdate,
  type RunAccessPolicy,
  type SessionKey,
  type SessionRouteSnapshot,
  type SessionDeleteArgs,
  type SessionDeletionPort,
  type SkillLoadedEventData,
  type ToolInvocationRecord,
  type ToolResult,
  type ConversationReadSnapshot,
  type SessionTaskGroup,
  type SessionTaskGroupPage,
  type TaskGroupChangeReason,
  type TaskGroupUpdatedEventData,
  type TransactionCommitNotice,
  type WriteTaskGroupInput,
} from '@keiko/protocol'
import {
  ACTIVE_RUN_STATUSES,
  runApprovals,
  runQuestions,
  channelSessionRoutes,
  runEvents,
  runs,
  sessions,
  toolInvocations,
} from './schema.js'
import { agentDatabaseSchema } from './storage-schema.js'
import type { AgentStoreManager } from './agent-store-manager.js'

/** 所有公开记录 ID 均在 SQLite 内转为字符串，禁止经 JS Number 中转。 */
const { id: _recordIdColumn, ...eventColumns } = getTableColumns(runEvents)
const EVENT_SELECTION = { ...eventColumns, recordId: sql<string>`CAST(${runEvents.id} AS TEXT)` }

type AgentDatabase = BetterSQLite3Database<typeof agentDatabaseSchema>
type MessageCommitRow = Omit<SessionRecordEnvelope, 'data' | 'runId' | 'sessionId'> & { recordId: string; runId: string; sessionId: string; data: string }
type RunRow = typeof runs.$inferSelect
type ApprovalRow = typeof runApprovals.$inferSelect & {
  runId: string
  toolCallId: string
  toolName: string
  toolVersion: string | null
  definitionContext: string | null
}

/**
 * 按调用与阶段定点读取内部事实；定义/分发唯一，授权取最后一次真实决定。
 * 显式限定外层表，避免 Drizzle 单表投影去掉列的表名前缀后改变关联目标。
 */
function toolContextSelection(phase: 'definition' | 'dispatch' | 'authorization') {
  return sql<string | null>`(select c.data from run_events c where c.tool_invocation_id = tool_invocations.id
    and c.type = ${`tool.execution_context.${phase}`} order by c.id desc limit 1)`
}
/** 审批对外契约由审批事实与固定调用身份组合，避免重复持久化。 */
const APPROVAL_SELECTION = {
  ...getTableColumns(runApprovals),
  runId: toolInvocations.runId,
  toolCallId: toolInvocations.toolCallId,
  toolName: toolInvocations.name,
  toolVersion: sql<string | null>`json_extract(${toolContextSelection('definition')}, '$.toolVersion')`,
  definitionContext: toolContextSelection('definition'),
}
/** 更新后只返回状态校验需要的字段，避免让原始事件 ID 经过 JS Number。 */
const TOOL_STATE_SELECTION = {
  id: toolInvocations.id,
  status: toolInvocations.status,
  parentInvocationId: toolInvocations.parentInvocationId,
  finishedAt: toolInvocations.finishedAt,
}
/**
 * 工具正文引用从专属事件反向投影，避免在控制表重复保存 64 位正文外键。
 * 关联列显式限定外层表，兼容 Drizzle 单表和联表查询。
 */
const TOOL_SELECTION = {
  ...getTableColumns(toolInvocations),
  eventId: sql<string>`CAST(${toolInvocations.eventId} AS TEXT)`,
  parentToolCallId: sql<string | null>`(select p.tool_call_id from tool_invocations p where p.id = tool_invocations.parent_invocation_id)`,
  definitionContext: toolContextSelection('definition'),
  dispatchContext: toolContextSelection('dispatch'),
  authorizationContext: toolContextSelection('authorization'),
  inputRef: sql<string | null>`(select json_extract(e.data, '$.inputSourceRef') from run_events e
    where e.tool_invocation_id = tool_invocations.id and e.type = 'tool.started')`,
  resultRef: sql<string | null>`(select json_extract(e.data, '$.resultSourceRef') from run_events e
    where e.tool_invocation_id = tool_invocations.id and e.type = 'tool.finished')`,
}
type ContentIndex = ReadonlyMap<string, ConversationContent>
type ToolInvocationSelection = Omit<typeof toolInvocations.$inferSelect, 'eventId'> & ToolContextSelection & {
  eventId: string
  parentToolCallId: string | null
  inputRef: string | null
  resultRef: string | null
}

/** 单 Agent 的实体生命周期事务边界；资源与渠道准入由 Gateway 协调器负责。 */
const MESSAGE_INDEX_CACHE_LIMIT = 256

export class SqliteAgentStore {
  readonly agentId: string
  private readonly sqlite: Database.Database
  private readonly database: AgentDatabase
  private deltaInsert?: Database.Statement
  /** 按会话缓存正式消息提交水位与去重工具名集合（不缓存任何消息正文），消除发消息全表扫描。 */
  private readonly messageIndexCache = new Map<string, { watermarkId: bigint; toolNames: Set<string> }>()
  /** 未安装外层事务暂存器时的回退收集栈；严格在最外层事务成功提交后释放，回滚即丢弃。 */
  private readonly localNotificationStack: NotificationEventPayload[][] = []
  readonly inputs: SqliteSessionInputs
  readonly taskGroups: SqliteTaskGroups

  constructor(manager: AgentStoreManager, agentId: string,
    private readonly historyCleanup: SessionHistoryCleanupSettings = DEFAULT_SESSION_ROUTING_SETTINGS.historyCleanup,
    private readonly content: import('@keiko/protocol').ConversationContentPort,
    private readonly currentRunConfiguration: (run: Run, session: Session) => Pick<import('@keiko/protocol').RunExecutionConfig, 'modelId' | 'contextWindow' | 'limits'> | undefined,
    private readonly deletions: SessionDeletionPort,
    private readonly notifications?: {
      stage?: (event: NotificationEventPayload) => boolean
      publishCommitted?: (events: readonly NotificationEventPayload[]) => void
    }) {
    this.agentId = normalizeAgentId(agentId)
    this.sqlite = manager.getDatabase(this.agentId)
    this.inputs = new SqliteSessionInputs(this.sqlite)
    this.taskGroups = new SqliteTaskGroups(this.sqlite)
    this.database = drizzle(this.sqlite, { schema: agentDatabaseSchema })
  }

  /** 按 Run 主键解析 Session，再使用事件索引的完整前缀；缺失归属不退化为无范围查询。 */
  private eventRunScope(runId: string) {
    const owner = this.sqlite.prepare('SELECT session_id AS sessionId FROM runs WHERE id = ?').get(runId) as { sessionId: string } | undefined
    return owner ? and(eq(runEvents.sessionId, owner.sessionId), eq(runEvents.runId, runId)) : sql`0`
  }

  /** 正文与业务写入共用最外层事务，确认 Pi 待提交记录仅发生在提交成功后。 */
  private writeTransaction<T>(mutation: (transaction: AgentDatabase) => T, notice?: TransactionCommitNotice): T {
    const bucket: NotificationEventPayload[] = []
    this.localNotificationStack.push(bucket)
    try {
      const result = this.content.transaction(this.agentId, () => this.database.transaction((transaction) => mutation(transaction as unknown as AgentDatabase)), notice)
      if (bucket.length > 0 && !this.sqlite.inTransaction) {
        this.notifications?.publishCommitted?.(bucket)
      }
      return result
    } finally {
      this.localNotificationStack.pop()
    }
  }

  private writeSqliteTransaction<T>(mutation: () => T, notice?: TransactionCommitNotice): () => T {
    return () => {
      const bucket: NotificationEventPayload[] = []
      this.localNotificationStack.push(bucket)
      try {
        const result = this.content.transaction(this.agentId, () => this.sqlite.transaction(mutation)(), notice)
        if (bucket.length > 0 && !this.sqlite.inTransaction) {
          this.notifications?.publishCommitted?.(bucket)
        }
        return result
      } finally {
        this.localNotificationStack.pop()
      }
    }
  }

  /** 只准备本次业务写入所属会话，文件失败不能阻塞其他 Session 的事务。 */
  private async prepareRun(runId: string): Promise<void> {
    const row = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    if (row) await this.content.prepare(this.agentId, row.sessionId)
  }

  /** 本地创建事实；调用方在统一准入内核对实体 ID 和 Agent 归属。 */
  async createSession(session: Session): Promise<Session> {
    const normalized = this.normalizeSession(session)
    this.database.insert(sessions).values({ ...normalized, version: 1 }).run()
    return { ...normalized, revision: '1' }
  }

  /** 按稳定键幂等创建；active 实体的部分唯一索引防止并发创建重复会话。 */
  async getOrCreateSessionByKey(params: {
    sessionKey: SessionKey
    session: Session
    creationKeyHash?: string
  }): Promise<{ session: Session; created: boolean }> {
    const sessionKey = this.assertSessionKey(params.sessionKey)
    const normalized = this.normalizeSession({ ...params.session, sessionKey })
    return this.writeTransaction((transaction) => {
      const existing = transaction.select().from(sessions)
        .where(and(eq(sessions.sessionKey, sessionKey), eq(sessions.status, 'active'))).get()
      if (existing) {
        if (params.creationKeyHash) this.bindCreationKey(existing.id, params.creationKeyHash)
        return { session: mapSession(existing), created: false }
      }
      const occupiedId = transaction.select({ id: sessions.id }).from(sessions)
        .where(eq(sessions.id, normalized.id)).get()
      if (occupiedId) throw storageConflict(`Session id '${normalized.id}' is already in use`)
      // 主键已单独校验；省略冲突目标，使 SQLite 匹配 active 会话的部分唯一索引。
      transaction.insert(sessions).values(normalized)
        .onConflictDoNothing().run()
      const persisted = transaction.select().from(sessions)
        .where(and(eq(sessions.sessionKey, sessionKey), eq(sessions.status, 'active'))).get()
      if (!persisted) throw storageConflict(`SessionKey '${sessionKey}' was not persisted`)
      if (params.creationKeyHash) this.bindCreationKey(persisted.id, params.creationKeyHash)
      return { session: mapSession(persisted), created: persisted.id === normalized.id }
    })
  }

  /** 跨 Agent 准入门禁与本地立即写事务共同禁止创建键改绑。 */
  bindCreationKey(sessionId: string, keyHash: string): void {
    if (!/^[0-9a-f]{64}$/.test(keyHash)) throw storageConflict('Invalid creation key hash', 'INVALID_ARGUMENTS')
    this.content.transaction(this.agentId, () => {
      const bindings = this.database.select(EVENT_SELECTION).from(runEvents).where(and(isNull(runEvents.sessionId), eq(runEvents.type, 'session.idempotency'), eq(runEvents.dataId, keyHash))).limit(2).all()
      if (bindings.length > 1) throw storageConflict('Creation key identity duplicated', 'STORAGE_CONSISTENCY_ERROR')
      const prior = bindings[0]
      if (prior) {
        assertSessionRecord(prior)
        if ((prior.data as { targetSessionId: string }).targetSessionId !== sessionId) throw storageConflict('Creation key cannot be rebound', 'IDEMPOTENCY_CONFLICT')
        return
      }
      const data = { keyHash, targetSessionId: sessionId }
      const timestamp = new Date().toISOString()
      assertStoredRecord(this.sqlite, { sessionId: null, runId: null, seq: null, type: 'session.idempotency', timestamp, data })
      this.sqlite.prepare("INSERT INTO run_events (type, data_id, timestamp, data) VALUES ('session.idempotency', ?, ?, ?)")
        .run(keyHash, timestamp, stringifyStorageJson(data))
    })
  }

  /** 状态及归属不装配 Run 原始输入、正式消息和工具正文。 */
  async getRunState(id: string): Promise<import('@keiko/protocol').RunState | null> {
    const row = this.database.select({ id: runs.id, sessionId: runs.sessionId, status: runs.status, errorReason: runs.errorReason })
      .from(runs).where(eq(runs.id, id)).get()
    return row ? { ...row, agentId: this.agentId } : null
  }

  /** 只核验日志所指的原 Run 身份与状态，不读取结果或模型历史。 */
  readAutomationRunState(session: Session, runId: string): (RunState & Pick<Run, 'execution'>) | null {
    const row = this.database.select({ id: runs.id, sessionId: runs.sessionId, status: runs.status, errorReason: runs.errorReason })
      .from(runs).where(and(eq(runs.id, runId), eq(runs.sessionId, session.id))).get()
    if (!row) return null
    const execution = this.projectAutomationSessionExecution(session, runId, this.readAutomationSessionEvidence(session.id, [runId]).get(runId))
    return execution.origin.kind === 'automation' ? { ...row, execution, agentId: this.agentId } : null
  }

  async getSession(id: string): Promise<Session | null> {
    const row = this.database.select().from(sessions).where(eq(sessions.id, id)).get()
    return row ? this.withSessionChannel(mapSession(row)) : null
  }

  private withSessionChannel(session: Session): Session {
    const parts = parseSessionKey(session.sessionKey)
    if (parts.kind === 'local') return { ...session, channel: 'keiko' }
    if (parts.kind === 'automation') return { ...session, channel: 'automation' }
    if (parts.channel) return { ...session, channel: parts.channel }
    const inbound = this.sqlite.prepare(
      'SELECT count(DISTINCT channel_type) AS count, max(channel_type) AS channel FROM channel_inbox_messages WHERE session_id = ?',
    ).get(session.id) as { count: number; channel: string | null } | undefined
    const channel = !inbound || inbound.count === 0 ? null : inbound.count > 1 ? 'mixed' : inbound.channel
    return { ...session, channel }
  }

  /** 会话权限与当前执行审计同事务更新；其他偏好仍复核占用，携带 expectedRevision 时执行乐观锁校验。 */
  async updateSession(
    id: string,
    input: UpdateSessionInput,
    execution?: SessionRunAccessPolicyUpdate,
    expectedRevision?: string,
  ): Promise<Session | null> {
    if (execution) await this.content.prepare(this.agentId, id)
    const patch = {
      ...(input.title !== undefined ? { title: normalizeSessionTitle(input.title, 120) } : {}),
      ...(input.workDirectory !== undefined ? { workDirectory: input.workDirectory } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    }
    return this.writeTransaction((transaction) => {
      const existing = transaction.select().from(sessions).where(eq(sessions.id, id)).get()
      if (!existing) return null
      if (parseSessionKey(existing.sessionKey).kind === 'automation') {
        throw storageConflict('自动化专属会话配置由所属规则统一管理，不可直接修改', 'SESSION_CHANNEL_MISMATCH')
      }
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || existing.version !== expectedVersion) {
          throw resourceVersionConflict('会话已被其他操作修改，请刷新后重试', existing.version)
        }
      }
      if (input.permissionMode != null && !isAccessMode(input.permissionMode)) throw storageConflict('Invalid Session permission mode', 'INVALID_ARGUMENTS')
      if (input.mode !== undefined || input.workDirectory !== undefined ||
          input.modelId !== undefined || input.thinkingLevel !== undefined) {
        if (input.mode !== undefined && !isSessionMode(input.mode)) throw storageConflict('Invalid Session mode', 'INVALID_ARGUMENTS')
        const busy = transaction.select({ id: runs.id }).from(runs).where(and(
          eq(runs.sessionId, id), inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        )).get()
        const queued = this.sqlite.prepare(`SELECT 1 FROM channel_inbox_messages i WHERE i.session_id = ?
          AND ${channelInputStateSql('i', 'pending')} LIMIT 1`).get(id)
        const canChangeQueuedModel = input.mode === undefined && input.permissionMode === undefined && input.workDirectory === undefined &&
          (Boolean(this.inputs.queue(id)?.pausedReason) || !this.inputs.hasDispatchableInput(id))
        if (busy || queued || this.inputs.hasPending(id) && !canChangeQueuedModel) throw storageConflict('Session is still executing or has queued input', 'SESSION_BUSY')
      }
      const nextVersion = existing.version + 1
      const updated = transaction.update(sessions).set({ ...patch, version: nextVersion })
        .where(and(eq(sessions.id, id), eq(sessions.version, existing.version))).run()
      if (updated.changes === 0) {
        const latest = transaction.select().from(sessions).where(eq(sessions.id, id)).get()
        if (latest) throw resourceVersionConflict('会话已被其他操作修改，请刷新后重试', latest.version)
        return null
      }
      if (execution) {
        const run = transaction.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, execution.runId)).get()
        if (input.permissionMode === undefined || !run || run.sessionId !== id ||
            input.permissionMode !== null && execution.policy.mode !== input.permissionMode) {
          throw storageConflict('Session permission update does not match its execution', 'INVALID_ARGUMENTS')
        }
        this.persistAccessPolicy(execution.runId, execution.policy, new Date().toISOString(), transaction)
      }
      return mapSession({ ...existing, ...patch, version: nextVersion })
    })
  }

  /** 仅由自动化规则改标题时内部同步已绑定的专属会话显示标题。 */
  syncAutomationSessionTitle(sessionId: string, title: string): void {
    const normalized = normalizeSessionTitle(title, 120)
    if (!normalized) return
    this.database.update(sessions)
      .set({ title: normalized, version: sql`${sessions.version} + 1` })
      .where(eq(sessions.id, sessionId))
      .run()
  }

  /** 条件替换兜底标题；null 保留原值，命中更新时递增 version 防止并发手动编辑静默互覆。 */
  async finishSessionTitle(job: SessionTitleJob, title: string | null): Promise<void> {
    const normalized = normalizeSessionTitle(title, 40)
    if (!normalized) return
    this.database.update(sessions).set({ title: normalized, version: sql`${sessions.version} + 1` }).where(and(
      eq(sessions.id, job.sessionId), eq(sessions.title, job.expectedTitle),
      eq(sessions.status, 'active'),
    )).run()
  }

  /** 执行入口主动冻结已到期历史，不能等待下一次小时扫描才阻止执行。 */
  async assertSessionUsable(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId)
    if (!session) throw storageConflict('Session not found', 'SESSION_NOT_FOUND')
    if (!this.isExpired(session)) return
    await this.expireSessionAtomic(sessionId, new Date().toISOString())
    throw storageConflict('Session history has expired', 'SESSION_EXPIRED')
  }

  /** 有界扫描到期归档；已登记删除交给共享 Runner，不再由历史扫描推进。 */
  async scanSessionHistory(input: SessionHistoryScan): Promise<readonly Session[]> {
    if (!this.historyCleanup.enabled) return []
    const cutoff = new Date(Math.max(-8.64e15, Date.parse(input.now) - this.historyCleanup.retentionDays * 86_400_000)).toISOString()
    return (this.sqlite.prepare(`
      SELECT id, session_key AS sessionKey, agent_id AS agentId, project_id AS projectId, title, created_at AS createdAt,
        status, execution_mode AS executionMode, permission_mode AS permissionMode FROM sessions
      WHERE status = 'archived' AND created_at <= ?
        AND (? IS NULL OR created_at > ? OR (created_at = ? AND id > ?))
      ORDER BY created_at, id LIMIT ?
    `).all(cutoff, input.after?.timestamp ?? null, input.after?.timestamp ?? null,
      input.after?.timestamp ?? null, input.after?.sessionId ?? null, input.limit) as Session[])
  }

  /** 共享意图先落盘，再以本地事务取消并关闭队列；不得从其他本地事务内调用。 */
  async expireSessionAtomic(sessionId: string, now: string): Promise<ExpiredSession | null> {
    const row = this.database.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    if (!row || row.status !== 'archived' || !this.isExpired(row, now)) return null
    const current = this.sqlite.prepare('SELECT current_session_id FROM session_routes WHERE session_key = ?')
      .get(row.sessionKey) as { current_session_id: string | null } | undefined
    if (!current || current.current_session_id === sessionId) return null
    if (this.sqlite.inTransaction) throw storageConflict('Deletion intent must precede the local transaction', 'STORAGE_CONSISTENCY_ERROR')
    this.deletions.prepare(mapSession(row), 'history', now)
    return this.writeSqliteTransaction(() => {
      const expiring = this.sqlite.prepare(`SELECT id FROM runs WHERE session_id = ?
        AND status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted')`).all(sessionId) as { id: string }[]
      this.sqlite.prepare(`
        UPDATE runs SET status = 'cancelling', result_code = 'SESSION_EXPIRED', updated_at = ?
          WHERE session_id = ?
          AND status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted')
      `).run(now, sessionId)
      // 与清退同事务登记取消意图，收口时间和原因不依赖进程是否仍持有该 Run。
      const requestCancel = this.sqlite.prepare(`
        INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data)
        VALUES (?, ?, ?, 'run.cancel_requested', ?, json_object('reason', 'SESSION_EXPIRED'))
      `)
      for (const run of expiring) {
        const seq = (this.sqlite.prepare('SELECT coalesce(max(seq),0)+1 AS seq FROM run_events WHERE session_id = ? AND run_id = ? AND seq IS NOT NULL').get(sessionId, run.id) as { seq: number }).seq
        assertStoredRecord(this.sqlite, { sessionId, runId: run.id, seq, type: 'run.cancel_requested', timestamp: now, data: { reason: 'SESSION_EXPIRED' } })
        requestCancel.run(sessionId, run.id, seq, now)
      }
      if (this.inputs.queue(sessionId)) this.inputs.pause(sessionId, 'USER_CANCELLED')
      // 先结束未启动队列，再关闭该 Session 的待发输出。
      closeSessionChannelMessages(this.sqlite, sessionId, 'SESSION_EXPIRED', now)
      return {
        session: { ...mapSession(row), expiresAt: this.sessionExpiresAt(row) },
        runIds: (this.sqlite.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'cancelling'").all(sessionId) as { id: string }[]).map((run) => run.id),
      }
    })()
  }

  /** 删除任务是不可撤销的执行门禁，关闭策略或延长保留期都不会重新启用该会话。 */
  private isExpired(session: Pick<Session, 'id' | 'status' | 'createdAt'>, now = new Date().toISOString()): boolean {
    return this.deletions.find(session.id) !== null || Boolean(this.historyCleanup.enabled && session.status === 'archived' &&
      Date.parse(session.createdAt) + this.historyCleanup.retentionDays * 86_400_000 <= Date.parse(now))
  }

  /** 对查询投影持久化删除门禁，客户端无需读取删除任务或额外业务状态。 */
  private sessionExpiresAt(session: Pick<Session, 'id' | 'status' | 'createdAt'>): string | null {
    return getSessionExpiresAt(session, this.historyCleanup, this.deletions.find(session.id)?.deletedAt)
  }

  async getSessionByKey(sessionKey: SessionKey): Promise<Session | null> {
    const normalized = this.assertSessionKey(sessionKey)
    const kind = parseSessionKey(normalized).kind
    if (kind !== 'local' && kind !== 'automation') {
      return (await this.getSessionRoute(normalized))?.session ?? null
    }
    const row = this.database.select().from(sessions)
      .where(eq(sessions.sessionKey, normalized)).get()
    return row ? mapSession(row) : null
  }

  /** Agent 移除前检查全部会话实体，包括归档和等待清退的会话。 */
  hasSessions(): boolean {
    return Boolean(this.database.select({ id: sessions.id }).from(sessions).limit(1).get())
  }

  /** 项目引用查询覆盖所有实体，包括冻结及历史会话。 */
  hasProjectSession(projectId: string): boolean {
    return Boolean(this.database.select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.projectId, projectId)).limit(1).get())
  }

  /** 列出归属该项目的会话，包括归档和冻结实体；显式目录路径不建立项目引用。 */
  listProjectReferences(projectId: string): Session[] {
    return this.database.select().from(sessions)
      .where(eq(sessions.projectId, projectId))
      .all().map(mapSession)
  }

  /** 默认检查 Run 和渠道占用；手动删除预检仅查 Run，队列及待发消息由删除事务关闭。 */
  isSessionDeletionBlocked(sessionId: string, includeMessages = true): boolean {
    const busyRun = this.sqlite.prepare(`
      SELECT id FROM runs WHERE session_id = ?
        AND status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling') LIMIT 1
    `).get(sessionId)
    const busyChannel = includeMessages && this.sqlite.prepare(`
      SELECT m.id FROM channel_inbox_messages m WHERE m.session_id = ?
        AND (${channelInputStateSql('m', 'pending')} OR EXISTS(SELECT 1 FROM channel_outbox_messages o WHERE o.inbox_id = m.id AND o.status IN ('pending','sending'))) LIMIT 1
    `).get(sessionId)
    return Boolean(busyRun || busyChannel)
  }

  async listSessions(projectId?: string): Promise<readonly Session[]> {
    return this.database.select().from(sessions)
      .where(projectId === undefined ? undefined : eq(sessions.projectId, projectId))
      .orderBy(desc(sessions.createdAt), desc(sessions.id)).all().map(mapSession)
  }

  /** 单次聚合查询返回会话、渠道来源及当前未结束 Run 状态，避免列表与概览流 N+1 查询。 */
  async listSessionsWithActiveStatus(projectId?: string): Promise<readonly (Session & { activeRunStatus: RunStatus | null })[]> {
    const rows = this.sqlite.prepare(`
      WITH source_counts AS (
        SELECT session_id, count(DISTINCT channel_type) AS source_count, max(channel_type) AS source
        FROM channel_inbox_messages WHERE session_id IS NOT NULL GROUP BY session_id
      )
      SELECT s.id, s.session_key AS sessionKey, s.agent_id AS agentId, s.project_id AS projectId,
        s.work_directory AS workDirectory, s.model_id AS modelId, s.thinking_level AS thinkingLevel,
        s.title, s.mode, s.execution_mode AS executionMode, s.created_at AS createdAt, s.status, s.permission_mode AS permissionMode,
        s.version,
        sc.source AS originChannel,
        coalesce(sc.source_count, 0) AS sourceCount,
        (SELECT x.status FROM runs x WHERE x.session_id = s.id
          AND x.status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling')
          LIMIT 1) AS activeRunStatus
      FROM sessions s
        LEFT JOIN source_counts sc ON sc.session_id = s.id
      WHERE (? IS NULL OR s.project_id = ?)
      ORDER BY s.created_at DESC, s.id DESC
    `).all(projectId ?? null, projectId ?? null) as Array<typeof sessions.$inferSelect & {
      originChannel: string | null
      sourceCount: number
      activeRunStatus: RunStatus | null
    }>
    return rows.map((row) => {
      const base = mapSession(row)
      const parts = parseSessionKey(base.sessionKey)
      const channel = parts.kind === 'local' ? 'keiko'
        : parts.kind === 'automation' ? 'automation'
          : parts.channel ?? (row.sourceCount > 1 ? 'mixed' : row.originChannel)
      return {
        ...base,
        channel: channel ?? null,
        expiresAt: this.sessionExpiresAt(base),
        activeRunStatus: row.activeRunStatus ?? null,
      }
    })
  }

  /** 投影当前 Agent 库中等待审批、等待回答或异常中断的待处理提醒项（实时读取 SQLite 真相）。 */
  listNotificationAttentionItems(): readonly NotificationAttentionItem[] {
    const rows = this.sqlite.prepare(`
      SELECT
        r.id AS runId,
        r.session_id AS sessionId,
        r.status AS status,
        r.updated_at AS updatedAt,
        r.result_code AS errorReason,
        s.title AS sessionTitle,
        (SELECT json_extract(e.data, '$.automation.automationId') FROM run_events e
          WHERE e.session_id = r.session_id AND e.run_id = r.id AND e.type = 'run.created'
          ORDER BY e.seq ASC LIMIT 1) AS automationId,
        (SELECT a.id FROM run_approvals a
          INNER JOIN tool_invocations t ON t.id = a.tool_invocation_id
          WHERE t.run_id = r.id AND a.status = 'pending'
          ORDER BY a.created_at DESC LIMIT 1) AS approvalId,
        (SELECT t.name FROM run_approvals a
          INNER JOIN tool_invocations t ON t.id = a.tool_invocation_id
          WHERE t.run_id = r.id AND a.status = 'pending'
          ORDER BY a.created_at DESC LIMIT 1) AS approvalToolName,
        (SELECT a.arguments_summary FROM run_approvals a
          INNER JOIN tool_invocations t ON t.id = a.tool_invocation_id
          WHERE t.run_id = r.id AND a.status = 'pending'
          ORDER BY a.created_at DESC LIMIT 1) AS approvalSummary,
        (SELECT a.created_at FROM run_approvals a
          INNER JOIN tool_invocations t ON t.id = a.tool_invocation_id
          WHERE t.run_id = r.id AND a.status = 'pending'
          ORDER BY a.created_at DESC LIMIT 1) AS approvalCreatedAt,
        (SELECT q.id FROM run_questions q
          WHERE q.run_id = r.id AND q.status = 'pending'
          ORDER BY q.created_at DESC LIMIT 1) AS questionId,
        (SELECT q.questions FROM run_questions q
          WHERE q.run_id = r.id AND q.status = 'pending'
          ORDER BY q.created_at DESC LIMIT 1) AS questionPayload,
        (SELECT q.created_at FROM run_questions q
          WHERE q.run_id = r.id AND q.status = 'pending'
          ORDER BY q.created_at DESC LIMIT 1) AS questionCreatedAt
      FROM runs r
      INNER JOIN sessions s ON s.id = r.session_id
      WHERE r.status IN ('waiting_approval', 'waiting_input', 'interrupted')
      ORDER BY r.updated_at DESC, r.id DESC
    `).all() as Array<{
      runId: string
      sessionId: string
      status: 'waiting_approval' | 'waiting_input' | 'interrupted'
      updatedAt: string
      errorReason: string | null
      sessionTitle: string | null
      automationId: string | null
      approvalId: string | null
      approvalToolName: string | null
      approvalSummary: string | null
      approvalCreatedAt: string | null
      questionId: string | null
      questionPayload: string | null
      questionCreatedAt: string | null
    }>

    const items: NotificationAttentionItem[] = []
    for (const row of rows) {
      if (this.deletions.find(row.sessionId)) continue
      const sessionTitle = normalizeSessionTitle(row.sessionTitle, 80)
      const automationId = notificationAutomationId(row.automationId)
      if (row.status === 'waiting_approval') {
        const id = row.approvalId ? `approval:${row.approvalId}` : `approval-run:${row.runId}`
        const summary = buildApprovalSummary(row.approvalToolName, row.approvalSummary)
        items.push({
          id,
          kind: 'waiting_approval',
          sessionId: row.sessionId,
          agentId: this.agentId,
          runId: row.runId,
          ...(automationId ? { automationId } : {}),
          sessionTitle,
          timestamp: row.approvalCreatedAt ?? row.updatedAt,
          ...(summary ? { summary } : {}),
          ...(row.approvalId ? { approvalId: row.approvalId } : {}),
        })
      } else if (row.status === 'waiting_input') {
        const id = row.questionId ? `question:${row.questionId}` : `question-run:${row.runId}`
        const summary = extractFirstQuestionPromptFromJson(row.questionPayload)
        items.push({
          id,
          kind: 'waiting_input',
          sessionId: row.sessionId,
          agentId: this.agentId,
          runId: row.runId,
          ...(automationId ? { automationId } : {}),
          sessionTitle,
          timestamp: row.questionCreatedAt ?? row.updatedAt,
          ...(summary ? { summary } : {}),
          ...(row.questionId ? { questionId: row.questionId } : {}),
        })
      } else {
        items.push({
          id: `interrupted:${row.runId}`,
          kind: 'interrupted',
          sessionId: row.sessionId,
          agentId: this.agentId,
          runId: row.runId,
          ...(automationId ? { automationId } : {}),
          sessionTitle,
          timestamp: row.updatedAt,
          ...(row.errorReason ? { summary: sanitizeNotificationText(row.errorReason, 120) } : {}),
        })
      }
    }
    return items
  }

  /** 外部会话的渠道标签来自实际收件，Web 续聊不会使单渠道私聊显示成多渠道。 */
  async listSessionSummaries(projectId?: string): Promise<readonly SessionSummary[]> {
    const rows = this.sqlite.prepare(`
      WITH source_counts AS (
        SELECT session_id, count(DISTINCT channel_type) AS source_count, max(channel_type) AS source
        FROM channel_inbox_messages WHERE session_id IS NOT NULL GROUP BY session_id
      )
      SELECT s.id, s.session_key AS sessionKey, s.agent_id AS agentId, s.project_id AS projectId, s.title AS title,
        s.work_directory AS workDirectory, s.mode AS mode, s.execution_mode AS executionMode,
        s.model_id AS modelId, s.thinking_level AS thinkingLevel,
        s.created_at AS createdAt, s.status, s.permission_mode AS permissionMode, s.version AS version,
        r.current_session_id AS currentSessionId,
        (SELECT count(*) FROM run_events e WHERE e.session_id = s.id AND e.type = 'message.committed') AS messageCount,
        max(s.created_at,
          coalesce((SELECT max(json_extract(e.data, '$.messageCommit.createdAt')) FROM run_events e
            WHERE e.session_id = s.id AND e.type = 'message.committed'), s.created_at),
          coalesce((SELECT max(x.updated_at) FROM runs x WHERE x.session_id = s.id), s.created_at),
          coalesce((SELECT max(i.received_at) FROM channel_inbox_messages i
            WHERE i.session_id = s.id), s.created_at)) AS updatedAt,
        sc.source AS originChannel,
        coalesce(sc.source_count, 0) AS sourceCount,
        (SELECT x.status FROM runs x WHERE x.session_id = s.id
          AND x.status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling')
          LIMIT 1) AS activeStatus
      FROM sessions s LEFT JOIN session_routes r ON r.session_key = s.session_key
        LEFT JOIN source_counts sc ON sc.session_id = s.id
      WHERE (? IS NULL OR s.project_id = ?)
    `).all(projectId ?? null, projectId ?? null) as Array<Session & {
      currentSessionId: string | null
      messageCount: number
      updatedAt: string
      modelId: string | null
      originChannel: string | null
      sourceCount: number
      activeStatus: RunStatus | null
    }>
    return rows.map((row) => {
      const parts = parseSessionKey(row.sessionKey)
      const channel = parts.kind === 'local' ? 'keiko'
        : parts.kind === 'automation' ? 'automation'
          : parts.channel ?? (row.sourceCount > 1 ? 'mixed' : row.originChannel)
      return {
        id: row.id, sessionKey: row.sessionKey, agentId: row.agentId, projectId: row.projectId, workDirectory: row.workDirectory ?? null,
        title: row.title ?? null,
        mode: row.mode,
        status: row.status, permissionMode: row.permissionMode ?? null,
        revision: String((row as { version?: number }).version ?? 1),
        expiresAt: this.sessionExpiresAt(row),
        createdAt: row.createdAt, channel: channel ?? null,
        dmScope: parts.kind === 'direct' ? parts.dmScope : null,
        modelId: row.modelId ?? null, thinkingLevel: row.thinkingLevel ?? null,
        messageCount: row.messageCount,
        updatedAt: row.updatedAt, activeRunStatus: row.activeStatus ?? null,
        isCurrent: parts.kind === 'local' || parts.kind === 'automation' || row.currentSessionId === row.id,
      }
    })
  }

  /** 原 Job 已持久化后才允许提交；创建键先去引用，与实体删除共用本地事务。 */
  async commitSessionDeletion(operation: SessionDeleteArgs): Promise<boolean> {
    const { sessionId, deletedAt } = operation
    const intent = this.deletions.find(sessionId)
    if (!intent || intent.agentId !== this.agentId || !isDeepStrictEqual(intent, operation)) {
      throw storageConflict('Session deletion has no matching shared intent', 'STORAGE_CONSISTENCY_ERROR')
    }
    return this.writeSqliteTransaction(() => {
      const session = this.database.select().from(sessions).where(eq(sessions.id, sessionId)).get()
      if (!session) return false
      if (session.agentId !== this.agentId || !operation.session || session.sessionKey !== operation.session.sessionKey ||
          session.createdAt !== operation.session.createdAt) {
        throw storageConflict('Session deletion identity changed', 'JOB_FACTS_CONFLICT')
      }
      closeSessionChannelMessages(this.sqlite, sessionId, 'SESSION_DELETED', deletedAt)
      if (this.isSessionDeletionBlocked(sessionId)) throw storageConflict(`Session ${sessionId} is busy`, 'SESSION_BUSY')
      const keys = this.sqlite.prepare("SELECT json_extract(data, '$.keyHash') AS hash FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency' AND json_extract(data, '$.targetSessionId') = ?")
        .all(sessionId) as { hash: string }[]
      if (keys.some(({ hash }) => !operation.creationKeyHashes.includes(hash))) {
        throw storageConflict('Session deletion creation keys changed', 'JOB_FACTS_CONFLICT')
      }
      this.sqlite.prepare("DELETE FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency' AND json_extract(data, '$.targetSessionId') = ?").run(sessionId)
      this.sqlite.prepare('DELETE FROM run_events WHERE session_id = ?').run(sessionId)
      this.sqlite.prepare('DELETE FROM tool_invocations WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)').run(sessionId)
      if (this.sqlite.prepare("SELECT 1 FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency' AND json_extract(data, '$.targetSessionId') = ?").get(sessionId)) {
        throw storageConflict('Session still has creation key bindings', 'STORAGE_CONSISTENCY_ERROR')
      }
      if (this.sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId).changes !== 1) {
        throw storageConflict('Session deletion lost its local fact', 'STORAGE_CONSISTENCY_ERROR')
      }
      this.messageIndexCache.delete(sessionId)
      this.content.invalidateSession(sessionId)
      return true
    })()
  }

  /** 按主键读取最小定位信息；不加载 Run 配置或消息历史。 */
  async getEntitySessionId(entityType: 'session' | 'run' | 'approval', entityId: string): Promise<string | null> {
    const query = entityType === 'session'
      ? 'SELECT id AS sessionId FROM sessions WHERE id = ?'
      : entityType === 'run'
        ? 'SELECT session_id AS sessionId FROM runs WHERE id = ?'
        : `SELECT runs.session_id AS sessionId FROM run_approvals
          JOIN tool_invocations ON tool_invocations.id = run_approvals.tool_invocation_id
          JOIN runs ON runs.id = tool_invocations.run_id WHERE run_approvals.id = ?`
    const row = this.sqlite.prepare(query).get(entityId) as { sessionId: string } | undefined
    return row?.sessionId ?? null
  }

  /** 当前路由指针只在本 Agent 库内读取。 */
  async getSessionRoute(sessionKey: SessionKey): Promise<SessionRouteSnapshot | null> {
    const normalizedKey = this.assertSessionKey(sessionKey)
    const row = this.database.select().from(channelSessionRoutes)
      .where(eq(channelSessionRoutes.sessionKey, normalizedKey)).get()
    if (!row) return null
    const session = row.currentSessionId ? await this.getSession(row.currentSessionId) : null
    if (row.currentSessionId && !session) {
      throw storageConflict('Session route points to a missing Session', 'CHANNEL_ROUTE_INVALID')
    }
    if (session && session.sessionKey !== normalizedKey) {
      throw storageConflict('Session route pointer is inconsistent', 'CHANNEL_ROUTE_INVALID')
    }
    return {
      sessionKey: row.sessionKey,
      currentSessionId: row.currentSessionId,
      session,
    }
  }

  /** 首次建立当前 Session；路由指针和 Session 在同一事务内提交。 */
  async getOrCreateSessionRoute(params: {
    sessionKey: SessionKey
    session: Session
  }): Promise<{ session: Session; created: boolean }> {
    const sessionKey = this.assertSessionKey(params.sessionKey)
    const normalized = this.normalizeSession({ ...params.session, sessionKey })
    return this.writeSqliteTransaction(() => {
      const route = this.sqlite.prepare(`
        SELECT current_session_id FROM session_routes WHERE session_key = ?
      `).get(sessionKey) as { current_session_id: string | null } | undefined
      if (route?.current_session_id) {
        const row = this.sqlite.prepare(`
          SELECT id, session_key AS sessionKey, agent_id AS agentId, project_id AS projectId, title,
            mode, execution_mode AS executionMode, created_at AS createdAt, status, permission_mode AS permissionMode, version
          FROM sessions WHERE id = ?
        `).get(route.current_session_id) as typeof sessions.$inferSelect | undefined
        if (
          !row || row.agentId !== this.agentId ||
          row.sessionKey !== sessionKey
        ) throw storageConflict('Session route pointer is invalid', 'CHANNEL_ROUTE_INVALID')
        return { session: mapSession(row), created: false }
      }
      const session = { ...normalized, sessionKey }
      this.sqlite.prepare(`
        INSERT INTO sessions (id, session_key, agent_id, created_at)
        VALUES (?, ?, ?, ?)
      `).run(session.id, session.sessionKey, session.agentId, session.createdAt)
      this.sqlite.prepare(`
        INSERT INTO session_routes (session_key, current_session_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          current_session_id = excluded.current_session_id,
          updated_at = excluded.updated_at
      `).run(sessionKey, session.id, session.createdAt)
      return { session, created: true }
    })()
  }

  /** 仅旧指针仍匹配时切换当前 Session，防止迟到的重置覆盖新会话。 */
  async resetSessionRoute(params: {
    sessionKey: SessionKey
    expectedSessionId: string
    session: Session
  }): Promise<Session> {
    const sessionKey = this.assertSessionKey(params.sessionKey)
    const normalized = this.normalizeSession({ ...params.session, sessionKey })
    return this.writeSqliteTransaction(() => {
      const session = { ...normalized, sessionKey }
      replaceSessionRoute(this.sqlite, params.expectedSessionId, session)
      return session
    })()
  }

  /** 使用会话、类型、data_id 复合索引读取首次受理记录，而不是重新摘要已编辑的消息。 */
  async findRunSubmission(sessionId: string, receipt: import('@keiko/protocol').RunSubmissionReceipt): Promise<Run | null> {
    const rows = this.sqlite.prepare(`SELECT session_id AS sessionId, run_id AS runId, type, seq, data_id AS dataId, timestamp, data
      FROM run_events WHERE session_id = ? AND type = 'session.run_submission' AND data_id = ? LIMIT 2`)
      .all(sessionId, receipt.keyHash) as (SessionRecordEnvelope & { data: string })[]
    const row = rows[0]
    if (!row) return null
    const data = JSON.parse(row.data) as import('@keiko/protocol').RunSubmissionReceipt
    assertSessionRecord({ ...row, data })
    if (rows.length !== 1) throw storageConflict('直发回执重复', 'STORAGE_CONSISTENCY_ERROR')
    if (data.requestHash !== receipt.requestHash) throw storageConflict('同一提交键对应了不同消息', 'IDEMPOTENCY_CONFLICT')
    const run = await this.getRun(row.runId!)
    if (!run || run.sessionId !== sessionId || run.execution.origin.kind !== 'local') throw storageConflict('直发回执归属异常', 'STORAGE_CONSISTENCY_ERROR')
    return run
  }

  /** 原始输入或方案目标与 Run 同事务提交；实施可同时退出计划模式，但不提交初始聊天消息。 */
  async createRunAtomic(params: {
    run: Run
    submission?: RunSubmissionReceipt
    config: import('@keiko/protocol').RunExecutionConfig
    userMessage?: Message
    createdEvent: RunEvent
    inputRevision?: number
  }, admission: {
    mcp: boolean
    channel: boolean
    automationFollowup?: boolean
    /** 事务提交后才登记内存命名任务，回滚不入队。 */
    onSessionTitle?: (job: SessionTitleJob) => void
  } = {
    mcp: false, channel: false,
  }): Promise<Run> {
    const { run, userMessage, createdEvent } = params
    const data = createdEvent.data as RunCreatedEventData
    const inputRef = data.inputRef
    if (normalizeAgentId(run.agentId) !== this.agentId || createdEvent.runId !== run.id || createdEvent.type !== 'run.created' ||
        data.inputSourceRef !== undefined || !isDeepStrictEqual(data.planImplementation, run.planImplementation)) {
      throw storageConflict('Run creation facts do not share one Agent and Run', 'INVALID_ARGUMENTS')
    }
    if (run.planImplementation !== undefined) {
      if (!isPlanImplementationTarget(run.planImplementation) || run.execution.origin.kind !== 'local' || run.input !== '' ||
          userMessage !== undefined || inputRef !== undefined || params.inputRevision !== undefined ||
          run.references?.length || run.commandSpans?.length || run.attachments?.length || params.config.sessionMode !== 'normal') {
        throw storageConflict('方案实施只能由本地卡片发起，不能携带消息', 'INVALID_ARGUMENTS')
      }
    } else if (!userMessage || userMessage.runId !== run.id || userMessage.sessionId !== run.sessionId || userMessage.role !== 'user' ||
        userMessage.content !== run.input ||
        JSON.stringify(userMessage.references ?? []) !== JSON.stringify(run.references ?? []) ||
        JSON.stringify(userMessage.commandSpans ?? []) !== JSON.stringify(run.commandSpans ?? []) ||
        !isDeepStrictEqual(userMessage.attachments ?? [], run.attachments ?? [])) {
      throw storageConflict('Run creation requires the original user message', 'INVALID_ARGUMENTS')
    }

    parseContentReferences(run.references, run.input, parseCommandSpans(run.input, run.commandSpans))
    let titleJob: SessionTitleJob | undefined
    await this.content.prepare(this.agentId, run.sessionId)
    const result = await this.writeTransaction((transaction) => {
      if (params.config.mcp && !admission.mcp) {
        throw storageConflict('MCP Run requires global storage admission', 'MCP_VERSION_CONFLICT')
      }
      const session = transaction.select().from(sessions)
        .where(eq(sessions.id, run.sessionId)).get()
      if (!session || session.agentId !== this.agentId) {
        throw storageConflict('Session not found in Agent database', 'SESSION_NOT_FOUND')
      }
      if (this.isExpired(session)) throw storageConflict('Session history has expired', 'SESSION_EXPIRED')
      assertRunExecutionSnapshot(run.execution)
      assertRunExecutionSessionBinding(run.execution, mapSession(session))
      const execution = run.execution
      const followup = execution.origin.kind === 'local' && parseSessionKey(session.sessionKey).kind === 'automation'
      if (followup && (!admission.automationFollowup || session.status !== 'active' || !userMessage ||
          !params.submission || params.submission.requestHash !== automationFollowupRequestHash(run.input, execution) ||
          inputRef !== undefined || params.inputRevision !== undefined || run.planImplementation || data.automation !== undefined ||
          run.references?.length || run.attachments?.length || run.commandSpans?.length || !isAutomationFollowupText(run.input))) {
        throw storageConflict('独立自动化输出仅支持经授权的纯文字直发续聊', 'AUTOMATION_SESSION_UNAVAILABLE')
      }
      const existingAttachments = session.executionMode === 'sandbox' && execution.origin.kind === 'local' &&
        inputRef !== undefined && params.inputRevision !== undefined && isAcceptedAttachmentList(this.sqlite, run.sessionId,
          (run.attachments ?? []).map((item) => item.id), { kind: 'queued', inputRef, revision: params.inputRevision })
      parseChatAttachments(run.attachments, existingAttachments ? 'sandbox' : 'host')
      if (run.attachments?.some((item) => item.kind === 'file') && execution.origin.kind !== 'local') {
        throw storageConflict('当前来源不支持聊天文件', 'ATTACHMENT_INVALID')
      }
      if (execution.origin.kind === 'web' || (execution.origin.kind === 'local' && !followup && this.inputs.hasPending(run.sessionId))) {
        if (!inputRef || this.inputs.queue(run.sessionId)?.pausedReason) throw storageConflict('会话仍有待发送消息', 'WORKSPACE_BUSY')
        const pending = this.inputs.get(inputRef, run.sessionId).record
        if (execution.origin.kind === 'web' && (!isDeepStrictEqual(execution.origin, pending.webOrigin) ||
            pending.revision !== params.inputRevision || pending.input !== run.input ||
            this.sqlite.prepare('SELECT 1 FROM channel_inbox_messages WHERE event_id = ? AND session_id = ?')
              .get(conversationRecordId(inputRef), run.sessionId))) {
          throw storageConflict('Web 任务来源与已认领的输入不一致', 'CHANNEL_ROUTE_INVALID')
        }
        const head = this.sqlite.prepare('SELECT CAST(id AS TEXT) AS id FROM run_events WHERE session_id = ? AND type = ? ORDER BY id LIMIT 1')
        const first = ['queued', 'dispatching'].flatMap((state) => {
          const row = head.get(run.sessionId, `session.input.${state}`) as { id: string } | undefined
          return row ? [row] : []
        }).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)[0]
        if (pending.state !== 'dispatching' || pending.delivery !== 'queue' || first?.id !== inputRef) throw storageConflict('队列认领已变化', 'WORKSPACE_BUSY')
      } else if (execution.origin.kind === 'channel' && inputRef) {
        const pending = this.inputs.get(inputRef, run.sessionId).record
        if (pending.state !== 'dispatching' || pending.delivery !== 'queue') throw storageConflict('渠道输入认领已变化', 'WORKSPACE_BUSY')
      } else if (inputRef) throw storageConflict('队列认领不可用', 'WORKSPACE_BUSY')
      if (execution.origin.kind === 'channel' && !admission.channel) {
        throw storageConflict('Channel Run requires a persisted inbound binding', 'CHANNEL_ROUTE_INVALID')
      }
      const active = transaction.select({ id: runs.id }).from(runs).where(and(
        eq(runs.sessionId, run.sessionId),
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      )).get()
      if (active) throw storageConflict(`Session ${run.sessionId} is busy`, 'WORKSPACE_BUSY')
      if (execution.origin.kind === 'automation') {
        const expected = {
          automationId: execution.origin.automationId,
          triggerId: execution.origin.triggerId,
          source: execution.origin.source,
        }
        if (!isDeepStrictEqual(data.automation, expected)) {
          throw storageConflict('Automation Run creation event does not match execution origin', 'INVALID_ARGUMENTS')
        }
      } else if (data.automation !== undefined) {
        throw storageConflict('Non-automation Run cannot carry automation origin metadata', 'INVALID_ARGUMENTS')
      }
      if (run.planImplementation) {
        // 与创建同事务切换；忙碌、目录或其他准入失败不得提前退出计划模式。
        if (session.status !== 'active') throw storageConflict('仅活动本地会话可以实施方案', 'INVALID_ARGUMENTS')
        if (session.mode === 'plan') transaction.update(sessions).set({ mode: 'normal', version: session.version + 1 })
          .where(eq(sessions.id, run.sessionId)).run()
      } else if (params.config.sessionMode !== undefined) {
        const planCommand = execution.origin.kind === 'automation' ? false : classifyInput(run.input, run.commandSpans).plan
        const mode = planCommand ? 'plan' : session.mode
        if (!isSessionMode(params.config.sessionMode) || mode !== params.config.sessionMode) {
          throw storageConflict('会话工作模式已变化，请重新提交任务', 'SESSION_BUSY')
        }
        if (planCommand) transaction.update(sessions).set({ mode: 'plan' }).where(eq(sessions.id, run.sessionId)).run()
      }
      if (userMessage && execution.origin.kind !== 'automation' && !followup && session.title === null && !isPlanModeOnlyRun(run)) {
        // 只为首次实际输入命名；清空已有对话的标题不会重新触发，独立 /plan 不占用首次输入。
        const contents = this.readContentIndex(run.sessionId, transaction as unknown as AgentDatabase)
        const previousInput = transaction.select().from(runs).where(and(
          eq(runs.sessionId, run.sessionId),
        )).all().some((candidate) => {
          const source = this.readRunInputContent(candidate, transaction as unknown as AgentDatabase, contents)
          return !source.planImplementation && classifyInput(source.input, source.commandSpans, source.attachments?.length).control !== '/plan'
        })
        if (!previousInput) {
          const titleInput = run.attachments?.length && classifyInput(run.input, run.commandSpans).control === '/plan' ? '' : run.input
          const autoTitle = normalizeSessionTitle(titleInput, 40)
          transaction.update(sessions).set({ title: autoTitle ?? (run.references?.length ? '引用消息' : run.attachments?.some((item) => item.kind === 'file') ? '附件消息' : '图片消息') })
            .where(eq(sessions.id, run.sessionId)).run()
          if (autoTitle) titleJob = {
            sessionId: run.sessionId, expectedTitle: autoTitle, input: run.input,
            modelId: params.config.modelId,
            modelConfigFingerprint: params.config.modelConfigFingerprint,
          }
        }
      }
      const { execution: _derivedSource, input: _derivedInput, attachments: _derivedAttachments,
        references: _derivedReferences, commandSpans: _derivedSpans, planImplementation: _derivedPlan,
        modelTurns: _derivedModelTurns, ...storedRun } = run
      transaction.insert(runs).values(storedRun).run()
      if (params.submission) {
        if (!userMessage || inputRef || execution.origin.kind !== 'local') throw storageConflict('非本地直发消息不能登记回执', 'INVALID_ARGUMENTS')
        if (this.sqlite.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND type = 'session.run_submission' AND data_id = ?")
          .get(run.sessionId, params.submission.keyHash)) throw storageConflict('直发消息已受理', 'IDEMPOTENCY_CONFLICT')
        insertStoredRecord(this.sqlite, { sessionId: run.sessionId, runId: run.id, type: 'session.run_submission', seq: null,
          timestamp: run.createdAt, data: params.submission })
      }
      if (execution.origin.kind === 'channel') {
        const source = this.sqlite.prepare(`SELECT ${inboxColumns} FROM channel_inbox_messages i WHERE i.id = ?`)
          .get(execution.origin.inboundMessageId) as InboxRow | undefined
        const claimed = inputRef ? this.inputs.get(inputRef, run.sessionId).record : null
        if (!source || source.message_kind !== 'text' || source.session_id !== run.sessionId || source.event_ref !== inputRef ||
            !claimed || claimed.state !== 'dispatching' || claimed.delivery !== 'queue' || claimed.input !== run.input ||
            claimed.revision !== params.inputRevision || !isDeepStrictEqual(this.channelExecution(source), execution)) {
          throw storageConflict('Run differs from its claimed inbound source', 'CHANNEL_ROUTE_INVALID')
        }
      }
      acceptMessageAttachments(this.sqlite, run.sessionId, run.attachments ?? [], existingAttachments)
      // 实施目标仅存在于创建事件。没有原始正文或正式首条消息，后续真实引导仍照常提交。
      if (!userMessage) {
        this.insertEvent(createdEvent, transaction as unknown as AgentDatabase)
        return run
      }
      // 原始提交复用正文存储；仅在事件中保存引用，Pi 提示词展开不会覆盖原文。
      const inputSourceRef = this.content.persist(mapSession(session), userMessage, [], false)
      const eventWithInput: RunEvent = { ...createdEvent, data: { ...data, inputSourceRef } }
      this.insertEvent(eventWithInput, transaction as unknown as AgentDatabase)
      const committed = this.withMessageCommit({ runId: run.id, seq: 0, type: 'message.committed', timestamp: userMessage.createdAt,
        data: { ...(inputRef ? { inputRef } : {}) } }, userMessage, transaction as unknown as AgentDatabase, inputSourceRef)
      const eventRef = this.insertEvent(committed, transaction as unknown as AgentDatabase)
      if (inputRef) this.inputs.consume(inputRef, userMessage, eventRef)
      if (session.executionMode === 'sandbox') markSandboxChatAttachmentsDelivered(this.sqlite, run.sessionId, run.attachments ?? [])
      return run
    })
    if (titleJob) admission.onSessionTitle?.(titleJob)
    return result
  }

  /** 显式重开最后一个本地 Run；编辑覆盖正文及本轮记录，继续保留检查点并追加执行边界。 */
  async reopenRunAtomic(params: Parameters<import('@keiko/protocol').SessionStore['reopenRunAtomic']>[0]): Promise<{ run: Run; changed: boolean }> {
    await this.prepareRun(params.runId)
    return this.writeTransaction((transaction) => {
      const database = transaction as unknown as AgentDatabase
      const row = transaction.select().from(runs).where(eq(runs.id, params.runId)).get()
      if (!row) throw storageConflict('Run not found', 'RUN_NOT_FOUND')
      const run = this.readRun(row, database)
      const conflict = params.input.kind === 'edit' ? 'MESSAGE_EDIT_CONFLICT' : 'RUN_CONTINUATION_CONFLICT'
      if (parseSessionKey(run.execution.baseSessionKey).kind === 'automation') {
        throw storageConflict('自动化会话不能编辑或重开历史任务', conflict)
      }
      const previous = this.readRunReopen(run.id, database)
      const originalIds = run.attachments?.map((item) => item.id) ?? []
      const requestedIds = params.input.kind === 'edit' ? params.input.attachmentIds ?? originalIds : originalIds
      if (previous?.data.idempotencyKey === params.input.idempotencyKey) {
        if (previous.data.kind !== params.input.kind || (params.input.kind === 'edit' &&
            (run.input !== params.input.input ||
              JSON.stringify(params.input.references ?? run.references ?? []) !== JSON.stringify(run.references ?? []) ||
              JSON.stringify(params.input.commandSpans ?? run.commandSpans ?? []) !== JSON.stringify(run.commandSpans ?? []) ||
              !isDeepStrictEqual(originalIds, requestedIds)))) {
          throw storageConflict('Reopen key has different input', 'IDEMPOTENCY_CONFLICT')
        }
        return { run, changed: false }
      }
      if (this.inputs.hasPending(run.sessionId)) throw storageConflict('请先处理待发送队列', 'WORKSPACE_BUSY')
      if (params.input.kind === 'edit' && this.sqlite.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND type = 'session.input.delivered' AND json_extract(data, '$.runId') = ? AND json_extract(data, '$.delivery') = 'steer' LIMIT 1").get(run.sessionId, run.id)) {
        throw storageConflict('含引导消息的任务暂不支持整轮编辑', 'MESSAGE_EDIT_CONFLICT')
      }
      const last = transaction.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, run.sessionId))
        .orderBy(desc(sql`${runs}.rowid`)).get()
      const session = transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!session || this.isExpired(session)) throw storageConflict('Session history has expired', 'SESSION_EXPIRED')
      if (run.planImplementation && (params.input.kind === 'edit' || session.mode !== 'normal')) {
        throw storageConflict('实施任务无可编辑正文，只能在普通模式下继续', conflict)
      }
      if (last?.id !== run.id || run.execution.origin.kind !== 'local' || !isRunTerminalStatus(run.status) ||
          (params.input.kind === 'continue' && (run.status === 'completed' || run.input.trim() === '/compact' || isPlanModeOnlyRun(run)))) {
        throw storageConflict('Only the last eligible local Run can be reopened', conflict)
      }
      if (transaction.select({ id: runs.id }).from(runs).where(and(eq(runs.sessionId, run.sessionId),
          inArray(runs.status, [...ACTIVE_RUN_STATUSES]))).get() ||
          this.inputs.hasPending(run.sessionId)) throw storageConflict('Session is busy', 'WORKSPACE_BUSY')
      const latestSeq = transaction.select({ value: sql<number>`coalesce(max(${runEvents.seq}), 0)` }).from(runEvents)
        .where(and(this.eventRunScope(run.id), isNotNull(runEvents.seq))).get()!.value
      const timestamp = new Date().toISOString()
      if (params.input.kind === 'edit') {
        const created = transaction.select(EVENT_SELECTION).from(runEvents).where(and(this.eventRunScope(run.id), eq(runEvents.type, 'run.created'))).get()
        const reference = (created?.data as RunCreatedEventData | undefined)?.inputSourceRef
        if (!reference) throw storageConflict('Original input reference is missing', 'STORAGE_CONSISTENCY_ERROR')
        const attachments = params.attachments ?? (params.input.attachmentIds === undefined ? run.attachments : undefined) ?? []
        if (!isDeepStrictEqual(requestedIds, attachments.map((item) => item.id))) {
          throw storageConflict('已解析附件与编辑请求不一致', 'ATTACHMENT_INVALID')
        }
        acceptMessageAttachments(this.sqlite, run.sessionId, attachments, isDeepStrictEqual(requestedIds, originalIds))
        revokeSessionFilesForRun(this.sqlite, run.sessionId, run.id)
        transaction.delete(runQuestions).where(eq(runQuestions.runId, run.id)).run()
        transaction.delete(runEvents).where(and(this.eventRunScope(run.id), inArray(runEvents.type, [...TOOL_CONTEXT_RECORD_TYPES, TASK_GROUP_STATE_RECORD_TYPE, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE]))).run()
        transaction.delete(toolInvocations).where(eq(toolInvocations.runId, run.id)).run()
        transaction.delete(runEvents).where(and(this.eventRunScope(run.id), isNotNull(runEvents.seq), sql`${runEvents.type} <> 'run.created' AND NOT (${runEvents.type} = 'message.committed' AND json_extract(${runEvents.data}, '$.messageCommit.sourceRef') = ${reference})`)).run()
        this.taskGroups.rebuildForSession(run.sessionId)
        const commandSpans = editCommandSpans(run, params.input.input, params.input.commandSpans)
        this.content.replaceInput(mapSession(session), run.id, reference, params.input.input, params.input.references, attachments, commandSpans)
        if (session.executionMode === 'sandbox') markSandboxChatAttachmentsDelivered(this.sqlite, run.sessionId, attachments)
        releaseRemovedAttachments(this.sqlite, run.sessionId, originalIds, requestedIds)
        this.messageIndexCache.delete(run.sessionId)
        const plan = classifyInput(params.input.input, commandSpans).plan
        if (plan) transaction.update(sessions).set({ mode: 'plan' }).where(eq(sessions.id, run.sessionId)).run()
      }
      transaction.update(runs).set({ status: 'pending', errorReason: null,
        updatedAt: timestamp,
      }).where(eq(runs.id, run.id)).run()
      this.insertEvent({ runId: run.id, seq: latestSeq + 1, type: 'run.reopened', timestamp,
        data: { kind: params.input.kind, idempotencyKey: params.input.idempotencyKey } }, database)
      return { run: this.readRun(transaction.select().from(runs).where(eq(runs.id, run.id)).get()!, database), changed: true }
    })
  }

  /** 读取最近一次用户显式重开边界；恢复据此区分本次执行与已结束的历史调用。 */
  async getRunReopen(runId: string): Promise<RunEvent<RunReopenedEventData> | null> { return this.readRunReopen(runId) }

  /** 当前执行段的取消意图；重开后旧意图不再适用，不能作为本次取消的时间依据。 */
  async getRunCancelRequest(runId: string): Promise<RunEvent<RunCancelRequestedEventData> | null> {
    const reopenSeq = this.database.select({ value: max(runEvents.seq) }).from(runEvents)
      .where(and(this.eventRunScope(runId), eq(runEvents.type, 'run.reopened'))).get()?.value ?? 0
    return this.database.select(EVENT_SELECTION).from(runEvents).where(and(
      this.eventRunScope(runId), eq(runEvents.type, 'run.cancel_requested'), gt(runEvents.seq, reopenSeq),
    )).orderBy(desc(runEvents.seq)).get() as RunEvent<RunCancelRequestedEventData> | undefined ?? null
  }

  private readRunReopen(runId: string, database: AgentDatabase = this.database): RunEvent<RunReopenedEventData> | null {
    return database.select(EVENT_SELECTION).from(runEvents).where(and(this.eventRunScope(runId), eq(runEvents.type, 'run.reopened')))
      .orderBy(desc(runEvents.seq)).get() as RunEvent<RunReopenedEventData> | undefined ?? null
  }

  /** 在同一读事务核对原 Run 和 Session、采集事件水位，无需重建历史正文。 */
  getChannelRunSnapshot(id: string): import('@keiko/protocol').ChannelRunSnapshot | null {
    return this.sqlite.transaction(() => {
      const row = this.database.select().from(runs).where(eq(runs.id,id)).get()
      if (!row) return null
      const session = this.database.select().from(sessions).where(eq(sessions.id,row.sessionId)).get()
      if (!session) return null
      const watermark = this.sqlite.prepare(`SELECT seq FROM run_events
        WHERE session_id = ? AND run_id = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1`)
        .get(row.sessionId, id) as { seq: number } | undefined
      if (!watermark) throw storageConflict('Channel Run has no committed events', 'STORAGE_CONSISTENCY_ERROR')
      return { run: { id: row.id, sessionId: row.sessionId, status: row.status, execution: this.readRunExecution(row) },
        session: mapSession(session), throughEventSeq: watermark.seq }
    })()
  }

  async getRun(id: string): Promise<Run | null> {
    const row = this.database.select().from(runs).where(eq(runs.id, id)).get()
    return row ? this.readRun(row) : null
  }

  async getActiveRunBySession(sessionId: string): Promise<Run | null> {
    const row = this.database.select().from(runs).where(and(
      eq(runs.sessionId, sessionId), inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
    )).get()
    return row ? this.readRun(row) : null
  }

  async listActiveRuns(): Promise<readonly Run[]> {
    return this.database.select().from(runs)
      .where(inArray(runs.status, [...ACTIVE_RUN_STATUSES]))
      .orderBy(asc(runs.createdAt)).all().map((row) => this.readRun(row))
  }

  /** 本次权限变更与旧待审批的失效同事务；人工决策保持不变，目录只用于准入校验。 */
  async persistRunExecutionAtomic(params: {
    runId: string
    config: import('@keiko/protocol').RunExecutionConfig
    projectDirectory?: import('@keiko/protocol').ProjectDirectoryBinding
    timestamp: string
  }): Promise<boolean> {
    const { runId, config, timestamp } = params
    await this.prepareRun(runId)
    return this.writeTransaction((transaction) => this.persistAccessPolicy(runId, config.accessPolicy, timestamp, transaction))
  }

  /** 接管与实时切换共用同一权限事实；调用方已持有当前 Agent 的业务事务。 */
  private persistAccessPolicy(runId: string, policy: RunAccessPolicy, timestamp: string, database: AgentDatabase): boolean {
    const row = database.select().from(runs).where(eq(runs.id, runId)).get()
    if (!row || isRunTerminalStatus(row.status) || isRunCancelPending(row)) return false
    const previous = this.readRun(row, database).effectiveAccessPolicy ?? null
    if (policy.version !== 1 || policy.rulesVersion !== 'agent-access-modes-v1' ||
        (policy.mode !== 'auto' && policy.mode !== 'full')) {
      throw storageConflict('Run access policy cannot be replaced', 'INVALID_ARGUMENTS')
    }
    if (JSON.stringify(previous) !== JSON.stringify(policy)) {
      this.insertEvent({
        runId, seq: 0, type: 'run.access_policy_changed', timestamp,
        data: { from: previous, to: policy } satisfies RunAccessPolicyChangedEventData,
      }, database)
      database.update(runs).set({ updatedAt: timestamp }).where(eq(runs.id, runId)).run()
    }
    if (policy.mode === 'full') {
      const pending = this.selectApprovals(database).where(and(
        eq(toolInvocations.runId, runId), eq(runApprovals.status, 'pending'),
      )).all()
      for (const approval of pending) {
        if (approval.mode !== 'auto' ||
            requiresVaultApproval(approval.toolName, approval.argumentsSummary) ||
            Date.parse(timestamp) >= Date.parse(approval.expiresAt)) continue
        database.update(runApprovals).set({ status: 'superseded', resolvedAt: timestamp })
          .where(and(eq(runApprovals.id, approval.id), eq(runApprovals.status, 'pending'))).run()
        this.insertEvent({
          runId, seq: 0, type: 'approval.superseded', timestamp,
          data: { approvalId: approval.id, reason: 'access_mode_full' },
        }, database)
      }
    }
    return true
  }

  /** 状态与事件同事务提交；完成必须携带完成事件，结果仅由该事件投影。 */
  async transitionRunStatus(params: {
    runId: string
    fromStatuses: readonly RunStatus[]
    toStatus: RunStatus
    patch?: Partial<Pick<Run, 'errorReason'>>
    event?: RunEvent
    taskGroupPauseReason?: Extract<TaskGroupChangeReason, 'run_ended' | 'stopped' | 'failed' | 'restarted'>
  }): Promise<boolean> {
    const { runId, fromStatuses, toStatus, patch, event, taskGroupPauseReason } = params
    if (event && event.runId !== runId) {
      throw storageConflict('Run status event belongs to another Run', 'INVALID_ARGUMENTS')
    }
    if (toStatus === 'completed' && event?.type !== 'run.completed') {
      throw storageConflict('Completed Run requires its completion event', 'INVALID_ARGUMENTS')
    }
    await this.prepareRun(runId)
    if (toStatus === 'cancelling' && event?.type === 'run.cancel_requested') {
      const reason = (event.data as RunCancelRequestedEventData).reason ?? 'USER_CANCELLED'
      if (reason !== 'USER_CANCELLED' && reason !== 'SESSION_EXPIRED') throw storageConflict('Invalid cancellation reason', 'INVALID_ARGUMENTS')
      return this.writeSqliteTransaction(() => requestRunCancellation(this.sqlite, runId, event.timestamp,
        reason, fromStatuses))()
    }
    return this.writeTransaction((transaction) => {
      const current = transaction.select({
        status: runs.status, errorReason: runs.errorReason, sessionId: runs.sessionId, sessionKey: sessions.sessionKey,
      }).from(runs).innerJoin(sessions, eq(sessions.id, runs.sessionId)).where(eq(runs.id, runId)).get()
      if (!current || isRunTerminalStatus(current.status)) return false
      const automationSession = parseSessionKey(current.sessionKey).kind === 'automation'
      if ((toStatus === 'waiting_approval' || toStatus === 'waiting_input') && automationSession &&
          this.readRunExecution({ id: runId, sessionId: current.sessionId }).origin.kind === 'automation') {
        throw storageConflict('自动化执行不等待人工操作', 'AUTOMATION_STATE_CONFLICT')
      }
      // 取消意图成立后只允许同一个状态的重试或 cancelled 终态，迟到回调不能改写控制面事实。
      if (
        current.status === 'cancelling' && toStatus !== 'cancelled' &&
        toStatus !== current.status
      ) return false
      const updates: Partial<typeof runs.$inferInsert> = {
        status: toStatus, updatedAt: new Date().toISOString(),
      }
      if (patch?.errorReason !== undefined) updates.errorReason = patch.errorReason
      if (current.errorReason === 'SESSION_EXPIRED' && current.status === 'cancelling') {
        updates.errorReason = 'SESSION_EXPIRED'
        if (event?.type === 'run.cancelled') event.data = { reason: 'SESSION_EXPIRED' }
      }
      const result = transaction.update(runs).set(updates).where(and(
        eq(runs.id, runId), inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(runs.status, [...fromStatuses]),
      )).run()
      if (result.changes === 0) return false
      if (['failed', 'cancelled', 'cancelling'].includes(toStatus) && !automationSession &&
          this.inputs.queue(current.sessionId) && !isSharedChannelSession(current.sessionKey)) {
        this.inputs.pause(current.sessionId, toStatus === 'failed' ? 'RUN_FAILED' : 'USER_CANCELLED')
      }
      if (isRunTerminalStatus(toStatus) || toStatus === 'cancelling') {
        const database = transaction as unknown as AgentDatabase
        const pending = transaction.select().from(runQuestions).where(and(eq(runQuestions.runId, runId), eq(runQuestions.status, 'pending'))).all()
        for (const question of pending) {
          const resolved: RunQuestion = { ...question, status: 'cancelled', resolvedAt: updates.updatedAt! }
          mapQuestion(resolved)
          transaction.update(runQuestions).set({ status: resolved.status, resolvedAt: resolved.resolvedAt }).where(eq(runQuestions.id, question.id)).run()
          this.insertEvent({ runId, seq: 0, type: 'question.resolved', timestamp: updates.updatedAt!, data: { question: resolved } }, database)
        }
        const pauseReason = taskGroupPauseReason ?? (
          toStatus === 'completed' ? 'run_ended' : toStatus === 'failed' ? 'failed' : 'stopped'
        )
        const paused = this.taskGroups.pauseForRun({
          sessionId: current.sessionId, runId, reason: pauseReason, now: updates.updatedAt!,
        })
        if (paused) {
          this.insertEvent({
            runId, seq: 0, type: 'task_group.updated', timestamp: updates.updatedAt!,
            data: { reason: paused.reason, group: paused.group, currentTaskGroup: paused.currentTaskGroup } satisfies TaskGroupUpdatedEventData,
          }, database)
        }
      }
      if (event) this.insertEvent(event, transaction as unknown as AgentDatabase)
      else if ((toStatus === 'failed' || toStatus === 'cancelled') && findRunChannelInbox(this.sqlite, runId)) {
        // 仅补齐渠道终态回复的事件引用。自动接续的临时中断只更新状态，中断通知由显式事件登记。
        const fact = toStatus === 'failed'
          ? { type: 'run.failed' as const, data: { errorReason: updates.errorReason ?? current.errorReason ?? 'RUN_FAILED' } }
          : { type: 'run.cancelled' as const, data: { reason: updates.errorReason ?? current.errorReason ?? undefined } }
        this.insertEvent({ ...fact, runId, seq: 0, timestamp: updates.updatedAt! }, transaction as unknown as AgentDatabase)
      }
      return true
    })
  }

  /** 按创建位置分页，只读取本轮所需的 Session；不聚合全库列表，且默认排除沙盒会话避免跨会话泄漏。 */
  async historySessions(input: HistoryPageInput): Promise<readonly Session[]> {
    const after = input.after
    const rows = this.sqlite.prepare(`SELECT id, session_key AS sessionKey, agent_id AS agentId, project_id AS projectId, title,
      created_at AS createdAt, status, execution_mode AS executionMode, permission_mode AS permissionMode
      FROM sessions WHERE (? IS NULL OR id = ?)
      AND (execution_mode = 'host' OR (? IS NOT NULL AND id = ?))
      AND (? IS NULL OR created_at < ? OR (created_at = ? AND (id < ? OR (id = ? AND ? = 1))))
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(
      input.sessionId ?? null, input.sessionId ?? null,
      input.sessionId ?? null, input.sessionId ?? null,
      after?.createdAt ?? null,
      after?.createdAt ?? null, after?.createdAt ?? null, after?.sessionId ?? null, after?.sessionId ?? null, after?.beforeId !== undefined ? 1 : 0, input.limit,
    ) as Session[]
    return rows.map((row) => ({ ...row, title: row.title ?? null, expiresAt: this.sessionExpiresAt(row) }))
  }

  /** 在 SQL 中按提交记录 ID 及角色分页，再读取命中正文；未结束 Run 不参与召回。 */
  async historyMessages(input: HistoryBatchInput): Promise<readonly HistoryMessage[]> {
    return this.historyPage(input.sessionId, { beforeId: input.beforeId, limit: input.limit, maxBytes: input.maxBytes })
  }

  async historyNewUsers(input: HistoryNewInput): Promise<readonly HistoryMessage[]> {
    const result: HistoryMessage[] = []
    let remainingBytes = input.maxBytes ?? 2 * 1024 * 1024
    const candidates = this.database.select().from(sessions).orderBy(asc(sessions.id)).all()
    for (const session of candidates) {
      if (session.executionMode === 'sandbox') continue
      if (parseSessionKey(session.sessionKey).kind !== 'local') continue
      const page = this.historyPage(session.id, { afterId: input.after[session.id] ?? '0',
        onlyUser: true, localOnly: true, excludedRunIds: input.excludedRunIds,
        limit: input.limit - result.length, maxBytes: remainingBytes, ascending: true })
      result.push(...page)
      remainingBytes -= page.reduce((sum, row) => sum + (row.content === null ? 0 : row.bytes), 0)
      if (result.length >= input.limit) break
    }
    return result
  }

  async historyMessage(sessionId: string, messageId: string): Promise<HistoryMessage | null> {
    return this.historyPage(sessionId, { messageId, limit: 1 })[0] ?? null
  }

  /** 起点只读取提交元数据，不为捕获水位加载正文；排除沙盒会话避免进入共享记忆整理。 */
  async captureHistoryBaseline(): Promise<HistoryBaseline> {
    const rows = this.sqlite.prepare(
      "SELECT s.id, COALESCE((SELECT CAST(e.id AS TEXT) FROM run_events e WHERE e.session_id = s.id AND e.type = 'message.committed' ORDER BY e.id DESC LIMIT 1), '0') AS recordId FROM sessions s WHERE s.execution_mode = 'host' LIMIT 10001",
    ).all() as Array<{ id: string; recordId: string }>
    if (rows.length > 10000) throw storageConflict('整理起点超过 10000 个会话', 'MEMORY_CURATION_CAPACITY_EXCEEDED')
    const active = this.sqlite.prepare("SELECT id FROM runs WHERE status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling') LIMIT 10001").all() as Array<{ id: string }>
    if (active.length > 10000) throw storageConflict('整理起点在途任务过多', 'MEMORY_CURATION_CAPACITY_EXCEEDED')
    return { sessions: Object.fromEntries(rows.map((row) => [row.id, row.recordId])), excludedRunIds: active.map((row) => row.id) }
  }

  /** 元数据分页先于正文投影；局部预算只保留可交付的文本，不持有整会话正文。 */
  private historyPage(sessionId: string, query: { beforeId?: string; afterId?: string; messageId?: string;
    onlyUser?: boolean; localOnly?: boolean; excludedRunIds?: readonly string[]; limit: number; maxBytes?: number; ascending?: boolean }): HistoryMessage[] {
    const predicates = ["e.session_id = ?", "e.type = 'message.committed'",
      "json_extract(e.data, '$.messageCommit.role') IN ('user', 'assistant')", "r.status IN ('completed', 'failed', 'cancelled')"]
    const parameters: Array<string | number | bigint> = [sessionId]
    for (const [key, comparison] of [['beforeId', '<'], ['afterId', '>']] as const) {
      const value = query[key]
      // 倒序扫描预算不足时使用当前 ID + 1 重读；最大 ID 的后一位置代表无上界。
      if (value === undefined || key === 'beforeId' && value === '9223372036854775808') continue
      predicates.push(`e.id ${comparison} ?`)
      parameters.push(value === '0' && key === 'afterId' ? 0n : conversationRecordId(value))
    }
    if (query.messageId !== undefined) { predicates.push("e.data_id = ?"); parameters.push(query.messageId) }
    if (query.onlyUser) predicates.push("json_extract(e.data, '$.messageCommit.role') = 'user'")
    if (query.localOnly) predicates.push(`NOT EXISTS (SELECT 1 FROM run_events created JOIN channel_inbox_messages c
      ON c.message_kind = 'text' AND c.session_id = created.session_id
        AND c.event_id = CAST(json_extract(created.data, '$.inputRef') AS INTEGER)
      WHERE created.session_id = r.session_id AND created.run_id = r.id AND created.type = 'run.created')`)
    if (query.excludedRunIds?.length) {
      predicates.push(`r.id NOT IN (${query.excludedRunIds.map(() => '?').join(',')})`)
      parameters.push(...query.excludedRunIds)
    }
    const commits = this.sqlite.prepare(`SELECT CAST(e.id AS TEXT) AS recordId, e.session_id AS sessionId, e.run_id AS runId, e.seq, e.type, e.timestamp,
      e.data_id AS dataId, e.entry_id AS entryId, e.parent_entry_id AS parentEntryId, e.data AS data
      FROM run_events e JOIN runs r ON r.id = e.run_id WHERE ${predicates.join(' AND ')}
      ORDER BY e.id ${query.ascending ? 'ASC' : 'DESC'} LIMIT ?`)
      .all(...parameters, query.limit) as MessageCommitRow[]
    let loadedBytes = 0
    return commits.map((row) => {
      const data = JSON.parse(row.data) as { messageCommit: import('@keiko/protocol').MessageCommit }
      assertSessionRecord({ ...row, data })
      const commit = data.messageCommit
      if (!commit.sourceRef) throw storageConflict('History commit lost its body', 'STORAGE_CONSISTENCY_ERROR')
      const body = this.content.readReferences({ id: sessionId, agentId: this.agentId }, [commit.sourceRef])[0]
      if (!body || body.runId !== row.runId || body.role !== commit.role) throw storageConflict('History body owner changed', 'STORAGE_CONSISTENCY_ERROR')
      const run = this.database.select().from(runs).where(eq(runs.id, row.runId)).get()!
      const bytes = Buffer.byteLength(body.content)
      if (bytes <= 65536) loadedBytes += bytes
      return { id: commit.messageId, sessionId, runId: row.runId, recordId: row.recordId,
        role: commit.role as 'user' | 'assistant', createdAt: commit.createdAt, bytes,
        content: bytes <= 65536 && loadedBytes <= (query.maxBytes ?? 2 * 1024 * 1024) ? body.content : null,
        deferred: bytes <= 65536 && loadedBytes > (query.maxBytes ?? 2 * 1024 * 1024),
        runStatus: run.status, execution: this.readRunExecution(run) }
    })
  }

  /** 在一个只读事务中批量捕获历史、工具结果、审批与事件水位；支持 before/after 双向游标与 anchorRunId 精准定位。 */
  async getConversationSnapshot(
    sessionId: string,
    before?: string,
    limit = 20,
    options?: { after?: string; anchorRunId?: string },
  ): Promise<ConversationReadSnapshot | null> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw storageConflict('Conversation limit must be between 1 and 100', 'INVALID_ARGUMENTS')
    }
    const after = options?.after
    const anchorRunId = options?.anchorRunId
    const modeCount = Number(before !== undefined) + Number(after !== undefined) + Number(anchorRunId !== undefined)
    if (modeCount > 1) {
      throw storageConflict('before、after 与 anchorRunId 参数互斥，一次只能指定其一', 'INVALID_ARGUMENTS')
    }
    return this.sqlite.transaction(() => {
      const sessionRow = this.database.select().from(sessions).where(eq(sessions.id, sessionId)).get()
      if (!sessionRow) return null
      const mappedSession = mapSession(sessionRow)
      const sessionKind = parseSessionKey(sessionRow.sessionKey).kind
      const parseCursorBoundary = (raw: string): RunRow => {
        try {
          if (raw.length > 4096) throw new Error('Invalid cursor')
          const cursor: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
          if (!Array.isArray(cursor) || cursor.length !== 2 || cursor[0] !== sessionId || typeof cursor[1] !== 'string') throw new Error('Invalid cursor')
          const row = this.database.select().from(runs).where(and(eq(runs.id, cursor[1]), eq(runs.sessionId, sessionId))).get()
          if (!row) throw new Error('Invalid cursor')
          return row
        } catch {
          throw storageConflict('Invalid conversation cursor for this Session', 'INVALID_ARGUMENTS')
        }
      }
      const encodeCursor = (runId: string) => Buffer.from(JSON.stringify([sessionId, runId])).toString('base64url')

      let selected: RunRow[]
      let hasOlder = false
      let hasNewer = false

      if (anchorRunId !== undefined) {
        const target = this.database.select().from(runs).where(and(eq(runs.id, anchorRunId), eq(runs.sessionId, sessionId))).get()
        if (!target) {
          throw storageConflict(`Run not found in Session: ${anchorRunId}`, 'RUN_NOT_FOUND')
        }
        const olderBudget = Math.floor((limit - 1) / 2)
        const newerBudget = limit - 1 - olderBudget
        const olderPage = olderBudget > 0
          ? this.database.select().from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(lt(runs.createdAt, target.createdAt), and(eq(runs.createdAt, target.createdAt), lt(runs.id, target.id))),
            )).orderBy(desc(runs.createdAt), desc(runs.id)).limit(olderBudget + 1).all()
          : []
        const newerPage = newerBudget > 0
          ? this.database.select().from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(gt(runs.createdAt, target.createdAt), and(eq(runs.createdAt, target.createdAt), gt(runs.id, target.id))),
            )).orderBy(asc(runs.createdAt), asc(runs.id)).limit(newerBudget + 1).all()
          : []
        hasOlder = olderBudget > 0
          ? olderPage.length > olderBudget
          : Boolean(this.database.select({ id: runs.id }).from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(lt(runs.createdAt, target.createdAt), and(eq(runs.createdAt, target.createdAt), lt(runs.id, target.id))),
            )).limit(1).get())
        hasNewer = newerBudget > 0
          ? newerPage.length > newerBudget
          : Boolean(this.database.select({ id: runs.id }).from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(gt(runs.createdAt, target.createdAt), and(eq(runs.createdAt, target.createdAt), gt(runs.id, target.id))),
            )).limit(1).get())
        selected = [
          ...olderPage.slice(0, olderBudget).reverse(),
          target,
          ...newerPage.slice(0, newerBudget),
        ]
      } else if (after !== undefined) {
        const boundary = parseCursorBoundary(after)
        const page = this.database.select().from(runs).where(and(
          eq(runs.sessionId, sessionId),
          or(gt(runs.createdAt, boundary.createdAt), and(eq(runs.createdAt, boundary.createdAt), gt(runs.id, boundary.id))),
        )).orderBy(asc(runs.createdAt), asc(runs.id)).limit(limit + 1).all()
        hasNewer = page.length > limit
        selected = page.slice(0, limit)
        const first = selected[0]
        hasOlder = first
          ? Boolean(this.database.select({ id: runs.id }).from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(lt(runs.createdAt, first.createdAt), and(eq(runs.createdAt, first.createdAt), lt(runs.id, first.id))),
            )).limit(1).get())
          : true
      } else {
        const boundary = before !== undefined ? parseCursorBoundary(before) : undefined
        const page = this.database.select().from(runs).where(and(eq(runs.sessionId, sessionId),
          boundary ? or(lt(runs.createdAt, boundary.createdAt), and(eq(runs.createdAt, boundary.createdAt), lt(runs.id, boundary.id))) : undefined,
        )).orderBy(desc(runs.createdAt), desc(runs.id)).limit(limit + 1).all()
        hasOlder = page.length > limit
        selected = page.slice(0, limit).reverse()
        const last = selected.at(-1)
        hasNewer = before !== undefined && (last
          ? Boolean(this.database.select({ id: runs.id }).from(runs).where(and(
              eq(runs.sessionId, sessionId),
              or(gt(runs.createdAt, last.createdAt), and(eq(runs.createdAt, last.createdAt), gt(runs.id, last.id))),
            )).limit(1).get())
          : true)
      }
      const ids = selected.map((row) => row.id)

      const commits = this.readMessageCommits(sessionId, ids)
      const eventRows = this.readSnapshotEvents(sessionId, ids)
      const toolRows = ids.length ? this.database.select(TOOL_SELECTION).from(toolInvocations)
        .where(inArray(toolInvocations.runId, ids)).orderBy(asc(toolInvocations.createdAt)).all() : []
      const activeApprovalRunIds = selected.filter((row) => !isRunTerminalStatus(row.status)).map((row) => row.id)
      const approvalRows = activeApprovalRunIds.length ? this.selectApprovals()
        .where(and(inArray(toolInvocations.runId, activeApprovalRunIds), eq(runApprovals.status, 'pending'))).all() : []

      // 单次批量预加载本页涉及的全部正文引用，消除 readContentIndex 的 N+1 单行读取。
      const sourceRefs = new Set<string>()
      for (const { commit } of commits) {
        if (commit.sourceRef) sourceRefs.add(commit.sourceRef)
      }
      const eventsByRun = new Map<string, RunEvent[]>()
      for (const event of eventRows) {
        let list = eventsByRun.get(event.runId)
        if (!list) {
          list = []
          eventsByRun.set(event.runId, list)
        }
        list.push(event)
        if (event.type === 'run.created') {
          const ref = (event.data as RunCreatedEventData).inputSourceRef
          if (ref) sourceRefs.add(ref)
        } else if (event.type === 'tool.started') {
          const ref = (event.data as ToolStartedEventData).inputSourceRef
          if (ref) sourceRefs.add(ref)
        } else if (event.type === 'tool.finished') {
          const ref = (event.data as ToolFinishedEventData).resultSourceRef
          if (ref) sourceRefs.add(ref)
        } else if (event.type === 'message.committed') {
          const ref = (event.data as MessageCommittedEventData).messageCommit?.sourceRef
          if (ref) sourceRefs.add(ref)
        }
      }
      for (const tool of toolRows) {
        if (tool.inputRef) sourceRefs.add(tool.inputRef)
        if (tool.resultRef) sourceRefs.add(tool.resultRef)
      }

      const contents = this.readContentIndex(sessionId)
      if (sourceRefs.size > 0) {
        for (const body of this.content.readReferences({ id: sessionId, agentId: this.agentId }, [...sourceRefs])) {
          ;(contents as Map<string, ConversationContent>).set(body.sourceRef, body)
        }
      }

      const mappedToolsByRun = new Map<string, ToolInvocationRecord[]>()
      const mappedToolByRunCall = new Map<string, ToolInvocationRecord>()
      for (const tool of toolRows) {
        const mapped = mapToolInvocation(tool, contents)
        let list = mappedToolsByRun.get(tool.runId)
        if (!list) {
          list = []
          mappedToolsByRun.set(tool.runId, list)
        }
        list.push(mapped)
        mappedToolByRunCall.set(`${tool.runId}\0${tool.toolCallId}`, mapped)
      }

      const messagesByRun = new Map<string, Message[]>()
      for (const { recordId, runId, commit } of commits) {
        const body = commit.sourceRef ? contents.get(commit.sourceRef) : undefined
        if (!body || body.runId !== runId || body.role !== commit.role ||
            commit.role === 'tool' && body.toolCallId !== commit.toolCallId) {
          throw storageConflict('Committed message content is missing', 'STORAGE_CONSISTENCY_ERROR')
        }
        const calls = body.toolCalls?.map((call) => {
          const invocation = mappedToolByRunCall.get(`${runId}\0${call.toolCallId}`)
          return {
            ...call,
            name: commit.toolNames?.[call.toolCallId] ?? invocation?.name ?? call.name,
            arguments: invocation?.arguments ?? call.arguments,
          }
        })
        const message: Message = {
          id: commit.messageId, sessionId, runId, recordId, role: commit.role,
          content: body.content,
          ...(commit.role === 'user' && body.commandSpans?.length ? { commandSpans: body.commandSpans } : {}),
          ...(commit.role === 'user' && body.references?.length ? { references: body.references } : {}),
          createdAt: commit.createdAt,
          ...(commit.role === 'user' ? { attachments: body.attachments ?? [] } : {}),
          ...(calls?.length ? { toolCalls: calls } : {}),
          ...(commit.toolCallId ? { toolCallId: commit.toolCallId } : {}),
        }
        let list = messagesByRun.get(runId)
        if (!list) {
          list = []
          messagesByRun.set(runId, list)
        }
        list.push(message)
      }

      const pendingApprovalByRun = new Map<string, Approval>()
      for (const approval of approvalRows) {
        if (!pendingApprovalByRun.has(approval.runId)) {
          pendingApprovalByRun.set(approval.runId, mapApproval(approval))
        }
      }

      const hydratedRuns = this.hydrateSnapshotRuns(sessionRow, mappedSession, sessionKind, selected, eventsByRun, contents)
      const hydratedRunById = new Map(hydratedRuns.map((run) => [run.id, run]))

      const active = this.database.select({ id: runs.id }).from(runs)
        .where(and(eq(runs.sessionId, sessionId), inArray(runs.status, [...ACTIVE_RUN_STATUSES]))).get()
      let latestRun: Run | undefined
      if (!hasNewer) {
        latestRun = hydratedRuns.at(-1)
      } else {
        const latestRow = this.database.select().from(runs).where(eq(runs.sessionId, sessionId))
          .orderBy(desc(runs.createdAt), desc(runs.id)).limit(1).get()
        latestRun = latestRow ? hydratedRunById.get(latestRow.id) ?? this.readRun(latestRow, this.database, contents) : undefined
      }
      const contextWindow = latestRun ? this.currentRunConfiguration(latestRun, mappedSession)?.contextWindow ?? null : null
      const replyByRun = sessionKind === 'local' || sessionKind === 'automation'
        ? new Map<string, import('@keiko/protocol').WebReplyStatus>()
        : new Map(this.inputs.replyStatuses(sessionId, ids).map((item) => [item.runId, item]))
      return {
        session: { ...mappedSession, expiresAt: this.sessionExpiresAt(sessionRow) }, activeRunId: active?.id ?? null,
        latestRecordId: this.readLatestSessionRecordId(sessionId),
        contextWindow,
        inputQueue: this.inputs.snapshot(sessionId),
        currentTaskGroup: this.taskGroups.current(sessionId),
        nextCursor: hasOlder && selected[0] ? encodeCursor(selected[0].id) : null,
        prevCursor: hasNewer && selected.at(-1) ? encodeCursor(selected.at(-1)!.id) : null,
        isLatestPage: !hasNewer,
        runs: selected.map((row, index) => ({
          run: hydratedRuns[index]!,
          reply: replyByRun.get(row.id),
          messages: messagesByRun.get(row.id) ?? [],
          events: (eventsByRun.get(row.id) ?? []).map((event) => projectToolEvent(event, contents, sessionId)),
          tools: mappedToolsByRun.get(row.id) ?? [],
          pendingApproval: row.status === 'waiting_approval' ? pendingApprovalByRun.get(row.id) ?? null : null,
        })),
      }
    }).deferred()
  }

  async getMessagesBySession(
    sessionId: string,
    afterId = '0',
    limit = 100,
  ): Promise<readonly Message[]> {
    return this.readSessionMessages(sessionId, undefined, undefined, { afterId, limit })
  }

  /** 按 Run 过滤提交引用后再解析正文，恢复不会读取其他轮次的消息内容。 */
  async getMessagesByRun(runId: string): Promise<readonly Message[]> {
    const run = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    return run ? this.readSessionMessages(run.sessionId, undefined, [runId]) : []
  }

  /** 工具名和压缩水位直接来自正式提交元数据，按水位增量读取并维护有界 LRU 缓存。 */
  async getSessionMessageIndex(sessionId: string): Promise<SessionMessageIndex> {
    const latestRow = this.sqlite.prepare(
      "SELECT CAST(id AS TEXT) AS recordId FROM run_events WHERE session_id = ? AND type = 'message.committed' ORDER BY id DESC LIMIT 1",
    ).get(sessionId) as { recordId: string } | undefined
    if (!latestRow) {
      this.messageIndexCache.delete(sessionId)
      return { latestRecordId: '0', toolNames: [] }
    }
    const latestId = conversationRecordId(latestRow.recordId)
    const cached = this.messageIndexCache.get(sessionId)
    if (cached && cached.watermarkId === latestId) {
      this.messageIndexCache.delete(sessionId)
      this.messageIndexCache.set(sessionId, cached)
      return { latestRecordId: latestRow.recordId, toolNames: [...cached.toolNames] }
    }
    let commits: Array<{ recordId: string; runId: string; commit: import('@keiko/protocol').MessageCommit }>
    let toolNames: Set<string>
    if (cached && cached.watermarkId < latestId) {
      commits = this.readMessageCommits(sessionId, undefined, { afterId: cached.watermarkId.toString() })
      toolNames = new Set(cached.toolNames)
    } else {
      commits = this.readMessageCommits(sessionId)
      toolNames = new Set<string>()
    }
    for (const { commit } of commits) {
      for (const name of Object.values(commit.toolNames ?? {})) toolNames.add(name)
    }
    const finalRecordId = commits.at(-1)?.recordId ?? latestRow.recordId
    if (!this.sqlite.inTransaction) {
      this.messageIndexCache.delete(sessionId)
      this.messageIndexCache.set(sessionId, {
        watermarkId: conversationRecordId(finalRecordId),
        toolNames: new Set(toolNames),
      })
      if (this.messageIndexCache.size > MESSAGE_INDEX_CACHE_LIMIT) {
        const oldestKey = this.messageIndexCache.keys().next().value
        if (oldestKey !== undefined) this.messageIndexCache.delete(oldestKey)
      }
    }
    return { latestRecordId: finalRecordId, toolNames: [...toolNames] }
  }

  /** 模型消息显式核验完整 Pi Entry，再原子提交引用与 SSE；终态回调不追加。 */
  async saveMessageAtomic(message: Message, event?: RunEvent, options?: { requireNative: boolean }): Promise<void> {
    if (event && event.runId !== message.runId) {
      throw storageConflict('Message facts belong to another Run', 'INVALID_ARGUMENTS')
    }
    await this.prepareRun(message.runId)
    await this.writeTransaction((transaction) => {
      const run = transaction.select().from(runs).where(eq(runs.id, message.runId)).get()
      if (!run || run.sessionId !== message.sessionId || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return
      const database = transaction as unknown as AgentDatabase
      const matches = database.select(EVENT_SELECTION).from(runEvents).where(and(eq(runEvents.sessionId, run.sessionId),
        eq(runEvents.type, 'message.committed'), eq(runEvents.dataId, message.id))).limit(2).all()
      if (matches.length > 1) throw storageConflict('Message identity is duplicated', 'STORAGE_CONSISTENCY_ERROR')
      const prior = matches[0]
      if (prior) {
        const existing = this.readSessionMessages(run.sessionId, undefined, [run.id], { messageId: message.id, limit: 1 })[0]
        if (prior.runId !== run.id || !existing || existing.content !== message.content || existing.role !== message.role ||
            !isDeepStrictEqual(existing.attachments ?? [], message.attachments ?? []) ||
            JSON.stringify(existing.commandSpans ?? []) !== JSON.stringify(message.commandSpans ?? []) ||
            JSON.stringify(existing.toolCalls?.map((call) => call.toolCallId) ?? []) !== JSON.stringify(message.toolCalls?.map((call) => call.toolCallId) ?? [])) {
          throw storageConflict('Message ID belongs to another committed message', 'STORAGE_ID_CONFLICT')
        }
        return
      }
      const session = transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!session) return
      const usedRefs = this.readMessageCommits(run.sessionId, [run.id]).flatMap((row) => row.commit.sourceRef ? [row.commit.sourceRef] : [])
      const sourceRef = this.content.persist(mapSession(session), message, usedRefs, options?.requireNative ?? false,
        event ? (event.data as { inputRef?: string }).inputRef : undefined)
      const committed = this.withMessageCommit(event ?? { runId: run.id, seq: 0, type: 'message.committed',
        timestamp: message.createdAt, data: { messageId: message.id } }, message, database, sourceRef)
      const eventRef = this.insertEvent(committed, database)
      const inputRef = (committed.data as { inputRef?: string }).inputRef
      if (inputRef) {
        this.inputs.consume(inputRef, message, eventRef)
        if (session.executionMode === 'sandbox' && message.role === 'user') {
          markSandboxChatAttachmentsDelivered(this.sqlite, run.sessionId, message.attachments ?? [])
        }
      }
    })
  }

  /** 工具意图与授权事件同事务提交；调用身份只在首次插入时固定，后续仅更新状态和时间。 */
  async recordToolInvocation(
    record: Parameters<import('@keiko/protocol').SessionStore['recordToolInvocation']>[0],
    event?: RunEvent,
  ): Promise<void> {
    assertStorageEnum(record.status, ['pending', 'waiting_approval', 'waiting_input', 'running', 'succeeded', 'failed', 'unknown'], 'tool invocation status')
    if (event && (event.runId !== record.runId ||
        !['tool.started', 'tool.authorization'].includes(event.type) ||
        (event.data as { toolCallId?: string }).toolCallId !== record.toolCallId ||
        event.type === 'tool.authorization' && !record.authorization)) {
      throw storageConflict('Tool event belongs to another Run or call', 'INVALID_ARGUMENTS')
    }
    const now = new Date().toISOString()
    await this.prepareRun(record.runId)
    await this.writeTransaction((transaction) => {
      const run = transaction.select({ status: runs.status, sessionId: runs.sessionId })
        .from(runs).where(eq(runs.id, record.runId)).get()
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return
      const session = transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!session) throw storageConflict('Tool call has no Session', 'STORAGE_CONSISTENCY_ERROR')
      const database = transaction as unknown as AgentDatabase
      const existing = transaction.select(TOOL_SELECTION).from(toolInvocations).where(and(
        eq(toolInvocations.runId, record.runId), eq(toolInvocations.toolCallId, record.toolCallId),
      )).get()
      const confirmed = existing ? mapToolInvocation(existing, this.readContentIndex(run.sessionId, database)) : null
      if (confirmed && (confirmed.name !== record.name || confirmed.arguments !== record.arguments ||
          record.parentToolCallId !== undefined && confirmed.parentToolCallId !== record.parentToolCallId)) {
        throw storageConflict('Tool call identity changed', 'TOOL_CALL_CONFLICT')
      }
      const parentToolCallId = existing?.parentToolCallId ?? record.parentToolCallId ?? null
      const parent = parentToolCallId ? transaction.select(TOOL_SELECTION).from(toolInvocations).where(and(
        eq(toolInvocations.runId, record.runId), eq(toolInvocations.toolCallId, parentToolCallId),
      )).get() : undefined
      if (parentToolCallId && (!parent || parent.name !== 'codemode' || parent.parentInvocationId ||
          parent.toolCallId === record.toolCallId || (!existing && (parent.resultRef || parent.finishedAt)))) {
        throw storageConflict('Nested call has no active Code Mode parent', 'TOOL_CALL_CONFLICT')
      }
      if (existing?.resultRef) return
      const stage = { pending: 0, waiting_approval: 1, waiting_input: 2, running: 2, succeeded: 3, failed: 3, unknown: 3 } as const
      if (existing && stage[record.status] < stage[existing.status]) return
      const invocationId = existing?.id ?? `tool_${randomUUID()}`
      const inputRef = existing?.inputRef ?? this.content.persistToolCall(mapSession(session), record.runId, record)
      const eventId = existing?.eventId ?? parent?.eventId ?? resolveToolOrigin(this.sqlite, record.runId, run.sessionId, record.toolCallId, inputRef)
      if (!existing) {
        // 先登记通用身份，再在同事务固定定义/分发上下文，最后才开放 running 门禁。
        transaction.insert(toolInvocations).values({ id: invocationId, runId: record.runId,
          eventId: sql`CAST(${eventId} AS INTEGER)`, toolCallId: record.toolCallId,
          parentInvocationId: parent?.id ?? null, name: record.name, status: 'pending',
          startedAt: null, finishedAt: null, createdAt: now, updatedAt: now }).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
      }
      recordToolContexts(this.sqlite, run.sessionId, invocationId, record, now)
      transaction.update(toolInvocations).set({ status: record.status, updatedAt: now,
        startedAt: existing?.startedAt ?? (record.status === 'running' ? now : null),
      }).where(eq(toolInvocations.id, invocationId)).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
      if (!existing) {
        bindToolEntry(this.sqlite, inputRef, invocationId)
        this.insertEvent({ runId: record.runId, seq: event?.type === 'tool.started' ? event.seq : 0,
          type: 'tool.started', timestamp: event?.type === 'tool.started' ? event.timestamp : now,
          data: { toolCallId: record.toolCallId, parentToolCallId: parentToolCallId ?? undefined,
            name: record.name, inputSourceRef: inputRef },
        }, database)
      }
      if (event?.type === 'tool.authorization' && !isDeepStrictEqual(confirmed?.authorization, record.authorization)) {
        this.insertEvent(event, database)
      }
    })
  }

  /** 同事务提交完整结果、引用、正式消息与 SSE；根完成时间覆盖全部子调用收口。 */
  async saveToolResultAtomic(params: {
    runId: string
    toolCallId: string
    result: ToolResult
    toolMessage?: Message
    event: RunEvent
    taskGroupWrite?: WriteTaskGroupInput
    fileCommitSignal?: AbortSignal
    commitStagedFiles?: (session: Pick<Session, 'id' | 'agentId' | 'executionMode'>, fileIds: readonly string[], mcp?: McpResultFileSource) => readonly import('@keiko/protocol').FileAttachment[]
  }): Promise<ToolResult> {
    const { runId, toolCallId, result, toolMessage, event, taskGroupWrite, commitStagedFiles } = params
    if (result.fileRef !== undefined || (result.stagedFileIds?.length && taskGroupWrite) ||
        result.toolCallId !== toolCallId || event.runId !== runId || event.type !== 'tool.finished' ||
        (event.data as { toolCallId?: string }).toolCallId !== toolCallId ||
        (toolMessage && (toolMessage.runId !== runId ||
          toolMessage.toolCallId !== toolCallId || toolMessage.role !== 'tool'))) {
      throw storageConflict('Tool result facts do not share one Run and call', 'INVALID_ARGUMENTS')
    }
    await this.prepareRun(runId)
    return this.writeTransaction((transaction) => {
      const run = transaction.select({ sessionId: runs.sessionId, status: runs.status })
        .from(runs).where(eq(runs.id, runId)).get()
      if (!run || isRunTerminalStatus(run.status)) {
        return taskGroupWrite || result.stagedFileIds?.length
          ? { ...result, stagedFileIds: undefined, status: 'failed', errorCode: 'TOOL_CANCELLED', output: 'TOOL_CANCELLED: Run is no longer executable' }
          : result
      }
      if (toolMessage && toolMessage.sessionId !== run.sessionId) {
        throw storageConflict('Tool message belongs to another Session', 'INVALID_ARGUMENTS')
      }
      const invocation = transaction.select(TOOL_SELECTION)
        .from(toolInvocations).where(and(
          eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, toolCallId),
        )).get()
      if (!invocation) throw storageConflict('Tool invocation not found', 'TOOL_INVOCATION_NOT_FOUND')
      if (Boolean(invocation.parentToolCallId) === Boolean(toolMessage)) {
        throw storageConflict('Only top-level tool results require a conversation message', 'INVALID_ARGUMENTS')
      }
      const database = transaction as unknown as AgentDatabase
      const now = new Date().toISOString()
      const rootId = invocation.parentToolCallId ?? toolCallId
      const previousResult = mapToolInvocation(invocation, this.readContentIndex(run.sessionId, database)).result
      if (invocation.resultRef) {
        if (!taskGroupWrite && !isDeepStrictEqual(JSON.parse(JSON.stringify(previousResult)), JSON.parse(JSON.stringify(result)))) {
          throw storageConflict('Tool result identity changed', 'TOOL_CALL_CONFLICT')
        }
        this.finishToolTree(runId, rootId, now, database)
        return previousResult ?? result
      }
      const session = transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!session) throw storageConflict('Tool result has no Session', 'STORAGE_CONSISTENCY_ERROR')

      let effectiveResult: ToolResult = result
      if (effectiveResult.stagedFileIds?.length) {
        const mcp = invocation.name.startsWith('mcp/')
        if (effectiveResult.status !== 'succeeded') {
          effectiveResult = { ...effectiveResult, stagedFileIds: undefined }
        } else if (mcp && params.fileCommitSignal?.reason === 'shutdown') {
          effectiveResult = failedMcpFileDelivery(result, undefined)
        } else if (isRunCancelPending(run) || (mcp && params.fileCommitSignal?.aborted)) {
          effectiveResult = { ...effectiveResult, stagedFileIds: undefined, attachments: undefined, status: 'failed', errorCode: 'TOOL_CANCELLED',
            output: mcp ? 'MCP 调用已返回，本地未保存结果文件。' : '任务已取消，本次文件未保存' }
        } else {
          let committed: readonly import('@keiko/protocol').FileAttachment[] | undefined
          try {
            if (!commitStagedFiles) throw new Error('文件存储服务不可用，本次文件未保存')
            let source: McpResultFileSource | undefined
            if (mcp) {
              const { mcpServerId } = projectToolContexts(invocation)
              if (!mcpServerId || invocation.status !== 'running' || !invocation.startedAt || run.status !== 'running' || session.status !== 'active' ||
                  this.readRunExecution({ id: runId, sessionId: run.sessionId }, database).origin.kind !== 'local') {
                throw storageConflict('MCP 暂存不属于本地活动调用', 'STORAGE_CONSISTENCY_ERROR')
              }
              source = { runId, toolCallId, canonicalName: invocation.name, serverId: mcpServerId, output: result.output }
            }
            committed = commitStagedFiles(mapSession(session), effectiveResult.stagedFileIds, source)
          } catch (error: unknown) {
            effectiveResult = mcp ? failedMcpFileDelivery(result, error) : {
              ...result,
              stagedFileIds: undefined,
              status: 'failed',
              errorCode: (error as NodeJS.ErrnoException | null)?.code === 'ATTACHMENT_STORAGE_FULL' ? 'ATTACHMENT_STORAGE_FULL' : 'SANDBOX_FILE_DELIVERY_FAILED',
              output: error instanceof Error ? error.message : String(error),
            }
          }
          if (committed) {
            const mergedAttachments = [...(effectiveResult.attachments ?? []), ...(!mcp || session.executionMode === 'sandbox' ? committed : [])]
            effectiveResult = {
              ...effectiveResult,
              stagedFileIds: undefined,
              ...(mcp ? { fileRef: createSessionFileRef(committed[0]!.id, committed[0]!.byteSize) } : {}),
              ...(mergedAttachments.length ? { attachments: mergedAttachments } : {}),
            }
          }
        }
      }
      let taskGroupMutation: TaskGroupMutationOutcome | undefined
      if (taskGroupWrite) {
        if (isRunCancelPending(run)) {
          effectiveResult = { ...result, status: 'failed', errorCode: 'TOOL_CANCELLED', output: 'TOOL_CANCELLED: Run cancellation is pending' }
        } else {
          try {
            taskGroupMutation = this.taskGroups.applyWrite({ sessionId: run.sessionId, runId, input: taskGroupWrite, now })
            effectiveResult = { ...result, status: 'succeeded', errorCode: undefined, output: JSON.stringify({ taskGroup: taskGroupMutation.group }) }
          } catch (error: unknown) {
            const code = (error as { code?: string } | null)?.code
            if (code === 'TASK_GROUP_NOT_FOUND' || code === 'TASK_GROUP_CONFLICT' || code === 'TOOL_ARGUMENT_INVALID') {
              const message = error instanceof Error ? error.message : String(error)
              effectiveResult = { ...result, status: 'failed', errorCode: code, output: `${code}: ${message}` }
            } else {
              throw error
            }
          }
        }
      }

      const resultRef = this.content.persistToolResult(mapSession(session), runId, effectiveResult)
      // 按刚提交的稳定引用核对完整结果与调用归属，不通过历史扫描猜测结果。
      const persisted = this.readContentIndex(run.sessionId, database).get(resultRef)
      const confirmed = persisted?.toolResult
      if (!persisted || !confirmed || persisted.runId !== runId || confirmed.toolCallId !== toolCallId) {
        throw storageConflict('Tool result content reference is invalid', 'STORAGE_CONSISTENCY_ERROR')
      }
      bindToolEntry(this.sqlite, resultRef, invocation.id)
      const finishedEvent = { ...event, data: { ...(event.data as Record<string, unknown>), resultSourceRef: resultRef,
        status: confirmed.status, errorCode: confirmed.errorCode, durationMs: confirmed.durationMs } }
      this.insertEvent(finishedEvent, database)
      if (taskGroupMutation) {
        if (taskGroupMutation.switchedGroup) {
          this.insertEvent({
            runId, seq: 0, type: 'task_group.updated', timestamp: now,
            data: { reason: 'switched', group: taskGroupMutation.switchedGroup, currentTaskGroup: taskGroupMutation.currentTaskGroup } satisfies TaskGroupUpdatedEventData,
          }, database)
        }
        this.insertEvent({
          runId, seq: 0, type: 'task_group.updated', timestamp: now,
          data: { reason: taskGroupMutation.reason, group: taskGroupMutation.group, currentTaskGroup: taskGroupMutation.currentTaskGroup } satisfies TaskGroupUpdatedEventData,
        }, database)
      }
      if (toolMessage) this.insertEvent(this.withMessageCommit({ runId, seq: 0, type: 'message.committed', timestamp: toolMessage.createdAt, data: {} },
        { ...toolMessage, content: confirmed.output }, database, resultRef), database)
      transaction.update(toolInvocations).set({
        status: confirmed.errorCode === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : confirmed.status,
        finishedAt: invocation.parentToolCallId ? now : null, updatedAt: now,
      }).where(and(
        eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, toolCallId),
      )).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
      if (confirmed.fileRef && !this.sqlite.prepare(`SELECT 1 FROM attachments WHERE id = ? AND session_id = ? AND ${COMMITTED_SESSION_FILE}`)
          .get(parseSessionFilePath(confirmed.fileRef.path), run.sessionId)) {
        throw storageConflict('已提交引用与文件或来源不一致', 'STORAGE_CONSISTENCY_ERROR')
      }
      this.finishToolTree(runId, rootId, now, database)
      return confirmed
    })
  }

  async getCurrentTaskGroup(sessionId: string): Promise<SessionTaskGroup | null> {
    return this.taskGroups.current(sessionId)
  }

  async getTaskGroup(sessionId: string, groupId: string): Promise<SessionTaskGroup | null> {
    return this.taskGroups.get(sessionId, groupId)
  }

  async listTaskGroups(sessionId: string, cursor?: string): Promise<SessionTaskGroupPage> {
    return this.taskGroups.page(sessionId, cursor)
  }

  /** 根结果与全部直接子结果均已提交后完成整树；重复收口保持原时间。 */
  private finishToolTree(runId: string, rootId: string, now: string, database: AgentDatabase): void {
    database.update(toolInvocations).set({ finishedAt: now }).where(and(
      eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, rootId),
      isNull(toolInvocations.parentInvocationId), isNull(toolInvocations.finishedAt),
      sql`EXISTS (SELECT 1 FROM run_events own WHERE own.tool_invocation_id = ${toolInvocations.id}
        AND own.type = 'tool.finished' AND json_type(own.data, '$.resultSourceRef') = 'text')`,
      sql`NOT EXISTS (SELECT 1 FROM tool_invocations child WHERE child.parent_invocation_id = ${toolInvocations.id}
        AND child.finished_at IS NULL)`,
    )).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
  }

  async getToolInvocation(runId: string, toolCallId: string): Promise<ToolInvocationRecord | null> {
    const row = this.database.select(TOOL_SELECTION).from(toolInvocations).where(and(
      eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, toolCallId),
    )).get()
    if (!row) return null
    const run = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    if (!run) throw storageConflict('Tool call has no Run', 'STORAGE_CONSISTENCY_ERROR')
    return mapToolInvocation(row, this.readContentIndex(run.sessionId))
  }

  async listToolInvocationsByRun(runId: string, afterEventSeq?: number): Promise<readonly ToolInvocationRecord[]> {
    const run = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    if (!run) return []
    const contents = this.readContentIndex(run.sessionId)
    return this.database.select(TOOL_SELECTION).from(toolInvocations)
      .where(and(eq(toolInvocations.runId, runId), afterEventSeq === undefined ? undefined : sql`EXISTS (
        SELECT 1 FROM run_events e WHERE e.session_id = (SELECT session_id FROM runs WHERE id = ${runId}) AND e.run_id = ${runId} AND e.seq > ${afterEventSeq}
        AND e.type = 'tool.started' AND e.tool_invocation_id = ${toolInvocations.id})`))
      .orderBy(asc(toolInvocations.createdAt)).all().map((row) => mapToolInvocation(row, contents))
  }

  /** 问题、等待状态及 SSE 在同一事务保存；恢复只复用同一个调用的问题。 */
  async createQuestionAtomic(input: { runId: string; toolCallId: string; questions: readonly QuestionItem[] }): Promise<RunQuestion> {
    const questions = parseQuestionItems({ questions: input.questions })
    await this.prepareRun(input.runId)
    return this.writeTransaction((transaction) => {
      const run = transaction.select().from(runs).where(eq(runs.id, input.runId)).get()
      const session = run && transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!run || !session) throw storageConflict('原任务不存在', 'RUN_NOT_FOUND')
      if (this.readRunExecution(run).origin.kind !== 'local') throw storageConflict('本任务不能使用 Web 提问', 'QUESTION_FORBIDDEN')
      const call = transaction.select(TOOL_SELECTION).from(toolInvocations).where(and(eq(toolInvocations.runId, run.id), eq(toolInvocations.toolCallId, input.toolCallId))).get()
      if (!call || call.resultRef || call.name !== QUESTION_TOOL_NAME || call.parentToolCallId ||
          JSON.stringify(parseQuestionItems(JSON.parse(mapToolInvocation(call,
            this.readContentIndex(run.sessionId, transaction as unknown as AgentDatabase)).arguments))) !== JSON.stringify(questions)) {
        throw storageConflict('问题与原工具调用不一致', 'QUESTION_FORBIDDEN')
      }
      const existing = transaction.select().from(runQuestions).where(and(eq(runQuestions.runId, run.id), eq(runQuestions.toolCallId, input.toolCallId))).get()
      const now = new Date().toISOString()
      if (isRunTerminalStatus(run.status) || isRunCancelPending(run) || this.isExpired(session)) throw storageConflict('原任务已停止或会话已过期', 'QUESTION_CONFLICT')
      if (existing) {
        mapQuestion(existing)
        if (existing.status === 'pending' && !isRunTerminalStatus(run.status) && !isRunCancelPending(run)) {
          transaction.update(toolInvocations).set({ status: 'waiting_input', updatedAt: now }).where(and(eq(toolInvocations.runId, run.id), eq(toolInvocations.toolCallId, input.toolCallId))).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
          if (run.status !== 'waiting_input') {
            transaction.update(runs).set({ status: 'waiting_input', updatedAt: now }).where(eq(runs.id, run.id)).run()
            this.insertEvent({ runId: run.id, seq: 0, type: 'run.status_changed', timestamp: now, data: { from: run.status, to: 'waiting_input', questionId: existing.id } }, transaction as unknown as AgentDatabase)
          }
        }
        return existing
      }
      if (transaction.select({ id: runQuestions.id }).from(runQuestions).where(and(eq(runQuestions.runId, run.id), eq(runQuestions.status, 'pending'))).get()) throw storageConflict('已有待回答的问题', 'QUESTION_CONFLICT')
      const question: RunQuestion = { id: `question_${randomUUID()}`, runId: run.id, toolCallId: input.toolCallId, questions, status: 'pending', answers: null, createdAt: now, resolvedAt: null }
      mapQuestion(question)
      transaction.insert(runQuestions).values(question).run()
      transaction.update(toolInvocations).set({ status: 'waiting_input', updatedAt: now }).where(and(eq(toolInvocations.runId, run.id), eq(toolInvocations.toolCallId, input.toolCallId))).returning(TOOL_STATE_SELECTION).all().forEach(assertToolInvocationState)
      transaction.update(runs).set({ status: 'waiting_input', updatedAt: now }).where(eq(runs.id, run.id)).run()
      const database = transaction as unknown as AgentDatabase
      this.insertEvent({ runId: run.id, seq: 0, type: 'question.requested', timestamp: now, data: { question } }, database)
      this.insertEvent({ runId: run.id, seq: 0, type: 'run.status_changed', timestamp: now, data: { from: run.status, to: 'waiting_input', questionId: question.id } }, database)
      return question
    })
  }

  async getQuestion(runId: string, questionId: string): Promise<RunQuestion | null> {
    const row = this.database.select().from(runQuestions).where(and(eq(runQuestions.runId, runId), eq(runQuestions.id, questionId))).get()
    return row ? mapQuestion(row) : null
  }
  async getQuestionByToolCall(runId: string, toolCallId: string): Promise<RunQuestion | null> {
    const row = this.database.select().from(runQuestions).where(and(eq(runQuestions.runId, runId), eq(runQuestions.toolCallId, toolCallId))).get()
    return row ? mapQuestion(row) : null
  }
  async getPendingQuestionByRun(runId: string): Promise<RunQuestion | null> {
    const row = this.database.select().from(runQuestions).where(and(eq(runQuestions.runId, runId), eq(runQuestions.status, 'pending'))).get()
    return row ? mapQuestion(row) : null
  }

  /** 整组回答/跳过使用条件事务；等待不设置时限，幂等重试不再追加事件。 */
  async resolveQuestionAtomic(runId: string, questionId: string, input: ResolveQuestionInput): Promise<RunQuestion> {
    await this.prepareRun(runId)
    return this.writeTransaction((transaction) => {
      const current = transaction.select().from(runQuestions).where(and(eq(runQuestions.runId, runId), eq(runQuestions.id, questionId))).get()
      if (!current) throw storageConflict('问题不存在', 'QUESTION_NOT_FOUND')
      mapQuestion(current)
      const run = transaction.select().from(runs).where(eq(runs.id, runId)).get()
      const session = run && transaction.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
      if (!run || !session || this.readRunExecution(run).origin.kind !== 'local') throw storageConflict('问题来源不允许回答', 'QUESTION_FORBIDDEN')
      const resolved = parseQuestionResolution(current, input)
      const status = resolved.action === 'answer' ? 'answered' : 'skipped'
      const answers = resolved.action === 'answer' ? resolved.answers : null
      if (current.status !== 'pending') {
        if (current.status === status && JSON.stringify(current.answers) === JSON.stringify(answers)) return current
        throw storageConflict('问题已处理或已失效', 'QUESTION_CONFLICT')
      }
      if (run.status !== 'waiting_input' || isRunCancelPending(run) || this.isExpired(session)) throw storageConflict('任务已停止或问题已过期', 'QUESTION_CONFLICT')
      const question: RunQuestion = { ...current, status, answers, resolvedAt: new Date().toISOString() }
      mapQuestion(question)
      if (Buffer.byteLength(questionResultOutput(question), 'utf8') > (this.configurationForRun(this.readRun(run))?.limits.maxToolOutputBytes ?? QUESTION_LIMITS.answerBytes)) throw storageConflict('答案超过本任务的工具输出上限', 'INVALID_ARGUMENTS')
      transaction.update(runQuestions).set({ status, answers, resolvedAt: question.resolvedAt }).where(and(eq(runQuestions.id, questionId), eq(runQuestions.status, 'pending'))).run()
      this.insertEvent({ runId, seq: 0, type: 'question.resolved', timestamp: question.resolvedAt!, data: { question } }, transaction as unknown as AgentDatabase)
      return question
    })
  }

  /** 在调用固定身份上投影审批；事务调用方必须传入当前事务连接。 */
  private selectApprovals(database: AgentDatabase = this.database) {
    return database.select(APPROVAL_SELECTION).from(runApprovals)
      .innerJoin(toolInvocations, eq(toolInvocations.id, runApprovals.toolInvocationId))
  }

  /** 审批申请与事件同事务；必须关联已登记且版本一致的调用，相同 ID 重试不重复发出事件。 */
  async createApprovalAtomic(approval: Approval, event: RunEvent): Promise<void> {
    if (event.runId !== approval.runId || event.type !== 'approval.requested') {
      throw storageConflict('Approval event belongs to another Run', 'INVALID_ARGUMENTS')
    }
    if (!approval.authorizationRequest || !isAccessMode(approval.authorizationRequest.mode)) {
      throw storageConflict('Approval authorization mode is missing or invalid', 'INVALID_ARGUMENTS')
    }
    await this.prepareRun(approval.runId)
    await this.writeTransaction((transaction) => {
      const run = transaction.select({ status: runs.status, sessionId: runs.sessionId, sessionKey: sessions.sessionKey })
        .from(runs).innerJoin(sessions, eq(sessions.id, runs.sessionId)).where(eq(runs.id, approval.runId)).get()
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return
      if (parseSessionKey(run.sessionKey).kind === 'automation' &&
          this.readRunExecution({ id: approval.runId, sessionId: run.sessionId }).origin.kind === 'automation') {
        throw storageConflict('自动化执行不创建人工审批', 'AUTOMATION_STATE_CONFLICT')
      }
      const database = transaction as unknown as AgentDatabase
      const invocation = transaction.select(TOOL_SELECTION).from(toolInvocations).where(and(
        eq(toolInvocations.runId, approval.runId), eq(toolInvocations.toolCallId, approval.toolCallId),
      )).get()
      if (!invocation || invocation.name !== approval.toolName || projectToolContexts(invocation).toolVersion !== approval.toolVersion) {
        throw storageConflict('Approval does not match its tool invocation', 'APPROVAL_CONFLICT')
      }
      const existing = this.selectApprovals(database)
        .where(eq(runApprovals.id, approval.id)).get()
      if (existing) {
        if (existing.runId !== approval.runId || existing.toolCallId !== approval.toolCallId ||
            existing.toolName !== approval.toolName ||
            existing.toolVersion !== approval.toolVersion ||
            existing.argumentsSummary !== approval.argumentsSummary ||
            existing.createdAt !== approval.createdAt || existing.expiresAt !== approval.expiresAt ||
            existing.action !== (approval.authorizationRequest.action ?? null) ||
            existing.mode !== approval.authorizationRequest.mode ||
            !isDeepStrictEqual(existing.targets, approval.authorizationRequest.targets ?? null)) {
          throw storageConflict('Approval ID points to another request', 'APPROVAL_CONFLICT')
        }
        return
      }
      const sameCall = transaction.select({ id: runApprovals.id }).from(runApprovals)
        .where(eq(runApprovals.toolInvocationId, invocation.id)).get()
      if (sameCall) throw storageConflict('Tool call already has another approval', 'APPROVAL_CONFLICT')
      transaction.insert(runApprovals).values({
        id: approval.id,
        toolInvocationId: invocation.id,
        argumentsSummary: approval.argumentsSummary,
        status: approval.status,
        createdAt: approval.createdAt,
        expiresAt: approval.expiresAt,
        decision: approval.decision ?? null,
        resolvedAt: approval.resolvedAt ?? null,
        action: approval.authorizationRequest.action ?? null,
        mode: approval.authorizationRequest.mode,
        targets: approval.authorizationRequest.targets ?? null,
      }).run()
      this.insertEvent(event, transaction as unknown as AgentDatabase)
    })
  }

  async getApproval(id: string): Promise<Approval | null> {
    const row = this.selectApprovals().where(eq(runApprovals.id, id)).get()
    return row ? mapApproval(row) : null
  }

  async getApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null> {
    const row = this.selectApprovals().where(and(
      eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, toolCallId),
    )).get()
    return row ? mapApproval(row) : null
  }

  async getPendingApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null> {
    const row = this.selectApprovals().where(and(
      eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, toolCallId),
      eq(runApprovals.status, 'pending'),
    )).get()
    return row ? mapApproval(row) : null
  }

  async getPendingApprovalByRun(runId: string): Promise<Approval | null> {
    const row = this.selectApprovals().where(and(
      eq(toolInvocations.runId, runId), eq(runApprovals.status, 'pending'),
    )).orderBy(desc(runApprovals.createdAt)).limit(1).get()
    return row ? mapApproval(row) : null
  }

  async listApprovalsByRun(runId: string): Promise<readonly Approval[]> {
    return this.selectApprovals().where(eq(toolInvocations.runId, runId))
      .orderBy(asc(runApprovals.createdAt)).all().map(mapApproval)
  }

  /** 仅在实际生效模式为 Auto 时恢复原审批；身份和有效期不变，旧回调不能扩大授权。 */
  async restoreSupersededApprovalAtomic(approvalId: string, timestamp: string): Promise<Approval | null> {
    const sessionId = await this.getEntitySessionId('approval', approvalId)
    if (sessionId) await this.content.prepare(this.agentId, sessionId)
    return this.writeTransaction((transaction) => {
      const approval = this.selectApprovals(transaction as unknown as AgentDatabase)
        .where(eq(runApprovals.id, approvalId)).get()
      if (!approval || approval.status !== 'superseded') return approval ? mapApproval(approval) : null
      const row = transaction.select().from(runs).where(eq(runs.id, approval.runId)).get()
      if (!row || isRunTerminalStatus(row.status) || isRunCancelPending(row)) return mapApproval(approval)
      const invocation = transaction.select(TOOL_SELECTION).from(toolInvocations).where(and(
        eq(toolInvocations.runId, approval.runId), eq(toolInvocations.toolCallId, approval.toolCallId),
      )).get()
      if (invocation?.resultRef || invocation?.status === 'running' || invocation?.status === 'unknown') {
        return mapApproval(approval)
      }
      const database = transaction as unknown as AgentDatabase
      const run = this.readRun(row, database)
      if (run.effectiveAccessPolicy?.mode !== 'auto') {
        return mapApproval(approval)
      }
      const expired = Date.parse(timestamp) >= Date.parse(approval.expiresAt)
      const status = expired ? 'expired' as const : 'pending' as const
      const resolvedAt = expired ? timestamp : null
      transaction.update(runApprovals).set({ status, resolvedAt })
        .where(and(eq(runApprovals.id, approvalId), eq(runApprovals.status, 'superseded'))).run()
      if (!expired) {
        this.insertEvent({
          runId: approval.runId, seq: 0, type: 'approval.requested', timestamp,
          data: {
            approvalId, toolCallId: approval.toolCallId, toolName: approval.toolName,
            toolVersion: approval.toolVersion, argumentsSummary: approval.argumentsSummary,
            expiresAt: approval.expiresAt, authorizationRequest: mapApproval(approval).authorizationRequest,
          },
        }, database)
      }
      return mapApproval({ ...approval, status, resolvedAt })
    })
  }

  async expireApprovalAtomic(approvalId: string, expiredAt: string): Promise<Approval | null> {
    return this.writeTransaction((transaction) => {
      const current = this.selectApprovals(transaction as unknown as AgentDatabase)
        .where(eq(runApprovals.id, approvalId)).get()
      if (!current) return null
      if (current.status !== 'pending' || Date.parse(expiredAt) < Date.parse(current.expiresAt)) {
        return mapApproval(current)
      }
      const run = transaction.select({ status: runs.status }).from(runs)
        .where(eq(runs.id, current.runId)).get()
      if (!run || isRunTerminalStatus(run.status)) return mapApproval(current)
      transaction.update(runApprovals).set({ status: 'expired', resolvedAt: expiredAt })
        .where(and(eq(runApprovals.id, approvalId), eq(runApprovals.status, 'pending'))).run()
      return mapApproval({ ...current, status: 'expired', resolvedAt: expiredAt })
    })
  }

  async cancelPendingApprovalsAtomic(runId: string, resolvedAt: string): Promise<readonly Approval[]> {
    return this.writeTransaction((transaction) => {
      const run = transaction.select({ status: runs.status }).from(runs)
        .where(eq(runs.id, runId)).get()
      if (!run || isRunTerminalStatus(run.status)) return []
      const pending = this.selectApprovals(transaction as unknown as AgentDatabase).where(and(
        eq(toolInvocations.runId, runId), eq(runApprovals.status, 'pending'),
      )).all()
      if (pending.length === 0) return []
      transaction.update(runApprovals).set({ status: 'cancelled', resolvedAt }).where(and(
        inArray(runApprovals.id, pending.map((approval) => approval.id)), eq(runApprovals.status, 'pending'),
      )).run()
      return pending.map((item) => mapApproval({
        ...item, status: 'cancelled', resolvedAt,
      }))
    })
  }

  /** 审批决定和 SSE 事件同事务，终态与取消请求均阻止迟到批准。 */
  async resolveApprovalAtomic(params: {
    approvalId: string
    decision: ApprovalDecision
    resolvedAt: string
    event: RunEvent
    isCurrent?: () => boolean
  }): Promise<Approval | null> {
    const { approvalId, decision, resolvedAt, event } = params
    await this.prepareRun(event.runId)
    return this.writeTransaction((transaction) => {
      if (params.isCurrent && !params.isCurrent()) return null
      const current = this.selectApprovals(transaction as unknown as AgentDatabase)
        .where(eq(runApprovals.id, approvalId)).get()
      if (!current) return null
      if (event.runId !== current.runId) {
        throw storageConflict('Approval decision event belongs to another Run', 'INVALID_ARGUMENTS')
      }
      const nextStatus = decision === 'approve' ? 'approved' : 'rejected'
      const parentRun = transaction.select({ sessionId: runs.sessionId }).from(runs)
        .where(eq(runs.id, current.runId)).get()
      const parentSession = parentRun ? transaction.select().from(sessions)
        .where(eq(sessions.id, parentRun.sessionId)).get() : null
      if (parentSession && this.isExpired(parentSession)) {
        throw storageConflict('Session history has expired', 'SESSION_EXPIRED')
      }
      if (current.status === nextStatus) return mapApproval(current)
      if (parentSession && parseSessionKey(parentSession.sessionKey).kind === 'automation' &&
          this.readRunExecution({ id: current.runId, sessionId: parentSession.id }).origin.kind === 'automation') {
        throw storageConflict('自动化执行不等待人工审批', 'AUTOMATION_STATE_CONFLICT')
      }
      if (current.status !== 'pending') {
        throw storageConflict('Approval cannot be resolved from its current status', 'APPROVAL_CONFLICT')
      }
      const run = transaction.select({
        status: runs.status,
      }).from(runs).where(eq(runs.id, current.runId)).get()
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) {
        throw storageConflict('Run no longer accepts approval decisions', 'APPROVAL_CONFLICT')
      }
      if (Date.parse(current.expiresAt) <= Date.parse(resolvedAt)) {
        throw storageConflict('Approval has expired', 'APPROVAL_EXPIRED')
      }
      transaction.update(runApprovals).set({
        status: nextStatus, decision, resolvedAt,
      }).where(and(eq(runApprovals.id, approvalId), eq(runApprovals.status, 'pending'))).run()
      this.insertEvent(event, transaction as unknown as AgentDatabase)
      return mapApproval({ ...current, status: nextStatus, decision, resolvedAt })
    })
  }

  async appendEvent(event: RunEvent): Promise<void> {
    await this.appendEvents([event])
  }

  /** 有界批次共享一次事务；末态或取消后迟到的增量不再写入。 */
  async appendEvents(events: readonly RunEvent[]): Promise<void> {
    if (!events.length) return
    if (events.length > 256 || events.some((event) => event.runId !== events[0]!.runId)) throw storageConflict('Invalid event batch', 'INVALID_ARGUMENTS')
    await this.prepareRun(events[0]!.runId)
    const deltas = events.every((event) => event.type === 'model.text_delta' || event.type === 'model.reasoning_delta')
    const owner = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, events[0]!.runId)).get()
    await this.writeTransaction((transaction) => {
      const run = transaction.select({
        status: runs.status, sessionId: runs.sessionId,
      }).from(runs).where(eq(runs.id, events[0]!.runId)).get()
      if (deltas && (!run || isRunTerminalStatus(run.status))) throw storageConflict('Stale stream execution', 'STORAGE_EXECUTION_STALE')
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run) &&
          events.some((event) => event.type !== 'model.text_delta' && event.type !== 'model.reasoning_delta')) return
      if (deltas) {
        this.content.flush({ id: run.sessionId, agentId: this.agentId })
        let seq = (this.sqlite.prepare('SELECT coalesce(max(seq), 0) AS seq FROM run_events WHERE session_id = ? AND run_id = ? AND seq IS NOT NULL')
          .get(run.sessionId, events[0]!.runId) as { seq: number }).seq
        this.deltaInsert ??= this.sqlite.prepare('INSERT INTO run_events (session_id, run_id, seq, type, timestamp, data) VALUES (?, ?, ?, ?, ?, ?)')
        for (const event of events) {
          seq = event.seq > 0 ? event.seq : seq + 1
          assertStoredRecord(this.sqlite, { sessionId: run.sessionId, runId: event.runId, seq, type: event.type, timestamp: event.timestamp, data: event.data })
          this.deltaInsert.run(run.sessionId, event.runId, seq, event.type, event.timestamp, stringifyStorageJson(event.data))
        }
        return
      }
      for (const event of events) this.insertEvent(event, transaction as unknown as AgentDatabase)
    }, deltas ? { affectsOverview: false, sessionId: owner?.sessionId, deltasOnly: true } : owner ? { sessionId: owner.sessionId } : undefined)
  }

  /** 同一 Bundle 的 Skill 加载事实最多投影一次。 */
  async appendSkillLoadedOnce(
    runId: string,
    data: SkillLoadedEventData,
    timestamp: string,
  ): Promise<boolean> {
    await this.prepareRun(runId)
    const owner = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    return this.writeTransaction((transaction) => {
      const run = transaction.select({
        status: runs.status,
      }).from(runs).where(eq(runs.id, runId)).get()
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return false
      const duplicate = transaction.select({ data: runEvents.data }).from(runEvents).where(and(
        this.eventRunScope(runId), eq(runEvents.type, 'skill.loaded'),
      )).all().some((row) => {
        const old = row.data as Partial<SkillLoadedEventData>
        return old.name === data.name && old.bundleId === data.bundleId
      })
      if (duplicate) return false
      this.insertEvent({ runId, seq: 0, type: 'skill.loaded', timestamp, data },
        transaction as unknown as AgentDatabase)
      return true
    }, { affectsOverview: false, sessionId: owner?.sessionId })
  }

  async getEvents(runId: string, afterSeq = 0, limit = 100): Promise<readonly RunEvent[]> {
    const events = this.database.select(EVENT_SELECTION).from(runEvents).where(and(
      this.eventRunScope(runId), isNotNull(runEvents.seq), inArray(runEvents.type, [...RUN_EVENT_TYPES]), gt(runEvents.seq, afterSeq),
    )).orderBy(asc(runEvents.seq)).limit(limit).all().map(publicEvent)
    if (!events.some((event) => event.type === 'tool.started' || event.type === 'tool.finished' || event.type === 'message.committed')) return events
    const run = this.database.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, runId)).get()
    const contents = run ? this.readContentIndex(run.sessionId) : new Map<string, ConversationContent>()
    return events.map((event) => projectToolEvent(event, contents, run?.sessionId))
  }

  /** 按会话内单调记录 ID 升序分页读取公开 Run 事件，命中 (session_id, id) 复合索引。 */
  async getSessionEvents(sessionId: string, afterId = '0', limit = 100): Promise<readonly (RunEvent & { recordId: string })[]> {
    const cursor = afterId === '0' ? 0n : conversationRecordId(afterId)
    const placeholders = RUN_EVENT_TYPES.map(() => '?').join(', ')
    const rows = this.sqlite.prepare(`
      SELECT CAST(id AS TEXT) AS recordId, session_id AS sessionId, run_id AS runId,
        tool_invocation_id AS toolInvocationId, seq, type, data_id AS dataId,
        entry_id AS entryId, parent_entry_id AS parentEntryId, timestamp, data
      FROM run_events
      WHERE session_id = ? AND id > ? AND seq IS NOT NULL AND type IN (${placeholders})
      ORDER BY id ASC
      LIMIT ?
    `).all(sessionId, cursor, ...RUN_EVENT_TYPES, limit) as Array<Omit<typeof runEvents.$inferSelect, 'id' | 'data'> & { recordId: string; data: string }>
    const events = rows.map((row) => publicEvent({ ...row, data: JSON.parse(row.data) }) as RunEvent & { recordId: string })
    if (!events.some((event) => event.type === 'tool.started' || event.type === 'tool.finished' || event.type === 'message.committed')) {
      return events
    }
    const contents = this.readContentIndex(sessionId)
    return events.map((event) => projectToolEvent(event, contents, sessionId) as RunEvent & { recordId: string })
  }

  /** 读取会话最新一条公开 Run 事件的精确记录 ID；无事件返回 "0"。 */
  async getLatestSessionRecordId(sessionId: string): Promise<string> {
    return this.readLatestSessionRecordId(sessionId)
  }

  private readLatestSessionRecordId(sessionId: string): string {
    const placeholders = RUN_EVENT_TYPES.map(() => '?').join(', ')
    const row = this.sqlite.prepare(`
      SELECT COALESCE((
        SELECT CAST(id AS TEXT) FROM run_events
        WHERE session_id = ? AND seq IS NOT NULL AND type IN (${placeholders})
        ORDER BY id DESC LIMIT 1
      ), '0') AS recordId
    `).get(sessionId, ...RUN_EVENT_TYPES) as { recordId: string } | undefined
    return row?.recordId ?? '0'
  }

  /** 只认最早 running 事件；旧事件按同一固定预算派生，不使用最近接管时间。 */
  getAutomationRunDeadline(runId: string): number | null {
    const row = this.sqlite.prepare(`SELECT timestamp, json_extract(data, '$.automationDeadlineAt') AS deadline
      FROM run_events WHERE session_id = (SELECT session_id FROM runs WHERE id = ?) AND run_id = ?
        AND type = 'run.status_changed' AND json_extract(data, '$.to') = 'running' ORDER BY seq ASC LIMIT 1`)
      .get(runId, runId) as { timestamp: string; deadline: string | null } | undefined
    if (!row) return null
    const deadline = Date.parse(row.timestamp) + AUTOMATION_RUN_TIMEOUT_MS
    if (!Number.isFinite(deadline) || (row.deadline !== null && Date.parse(row.deadline) !== deadline)) {
      throw storageConflict('自动化首次启动事件的截止时间无效', 'STORAGE_CONSISTENCY_ERROR')
    }
    return deadline
  }

  /** 只读最新已持久化提示，不扫描全量正文，也不依赖观察是否仍保留。 */
  async getRunObservation(runId: string): Promise<import('@keiko/protocol').TelemetryContext | undefined> {
    const owner = this.sqlite.prepare('SELECT session_id AS sessionId FROM runs WHERE id = ?').get(runId) as { sessionId: string } | undefined
    if (!owner) return undefined
    const row = this.sqlite.prepare(`SELECT json_extract(data, '$.observation') AS observation FROM run_events
      WHERE session_id = ? AND run_id = ? AND type IN ('run.created', 'run.status_changed') AND json_type(data, '$.observation') = 'object'
      ORDER BY id DESC LIMIT 1`).get(owner.sessionId, runId) as { observation: string } | undefined
    try { return row ? JSON.parse(row.observation) : undefined } catch { return undefined }
  }

  async getLastEventSeq(runId: string): Promise<number> {
    return this.database.select({ value: max(runEvents.seq) }).from(runEvents)
      .where(and(this.eventRunScope(runId), isNotNull(runEvents.seq), inArray(runEvents.type, [...RUN_EVENT_TYPES]))).get()?.value ?? 0
  }

  /** 批量按 (session_id, run_id, seq) 索引读取当前快照页内的公开事件，免临时排序。 */
  private readSnapshotEvents(sessionId: string, runIds: readonly string[]): RunEvent[] {
    if (!runIds.length) return []
    const runPlaceholders = runIds.map(() => '?').join(', ')
    const typePlaceholders = RUN_EVENT_TYPES.map(() => '?').join(', ')
    const rows = this.sqlite.prepare(`
      SELECT CAST(id AS TEXT) AS recordId, session_id AS sessionId, run_id AS runId,
        tool_invocation_id AS toolInvocationId, seq, type, data_id AS dataId,
        entry_id AS entryId, parent_entry_id AS parentEntryId, timestamp, data
      FROM run_events
      WHERE session_id = ? AND run_id IN (${runPlaceholders}) AND seq IS NOT NULL AND type IN (${typePlaceholders})
      ORDER BY run_id ASC, seq ASC
    `).all(sessionId, ...runIds, ...RUN_EVENT_TYPES) as Array<Omit<typeof runEvents.$inferSelect, 'id' | 'data'> & { recordId: string; data: string }>
    return rows.map((row) => publicEvent({ ...row, data: JSON.parse(row.data) }))
  }

  /** 直接从已批量加载的事件、正文和会话行组装快照内的 Run 列表，消除逐 Run 的 ~10 条独立 SQL。 */
  private hydrateSnapshotRuns(
    sessionRow: typeof sessions.$inferSelect,
    mappedSession: Session,
    sessionKind: ReturnType<typeof parseSessionKey>['kind'],
    selected: readonly RunRow[],
    eventsByRun: ReadonlyMap<string, readonly RunEvent[]>,
    contents: ContentIndex,
  ): Run[] {
    if (!selected.length) return []
    const automationEvidence = sessionKind === 'automation'
      ? this.readAutomationSessionEvidence(sessionRow.id, selected.map((row) => row.id)) : undefined
    const createdByRun = new Map<string, RunCreatedEventData | undefined>()
    const inputRefs: string[] = []
    for (const row of selected) {
      const runEventsForRow = eventsByRun.get(row.id) ?? []
      const created = runEventsForRow.find((event) => event.type === 'run.created')?.data as RunCreatedEventData | undefined
      createdByRun.set(row.id, created)
      if (!automationEvidence && created?.inputRef) inputRefs.push(created.inputRef)
    }

    const inboxByEventRef = new Map<string, InboxRow>()
    if (inputRefs.length > 0) {
      const uniqueRefs = [...new Set(inputRefs)]
      const placeholders = uniqueRefs.map(() => '?').join(', ')
      const inboxRows = this.sqlite.prepare(`SELECT ${inboxColumns} FROM channel_inbox_messages i
        WHERE i.session_id = ? AND i.message_kind = 'text' AND i.event_id IN (${placeholders})`)
        .all(sessionRow.id, ...uniqueRefs.map(conversationRecordId)) as InboxRow[]
      for (const inbound of inboxRows) {
        const ref = inbound.event_ref
        if (!ref) continue
        if (inboxByEventRef.has(ref)) {
          throw storageConflict('Run input event has multiple channel sources', 'STORAGE_CONSISTENCY_ERROR')
        }
        inboxByEventRef.set(ref, inbound)
      }
    }

    return selected.map((row) => {
      const runEventsForRow = eventsByRun.get(row.id) ?? []
      let modelTurns = 0
      let result: string | null = null
      let policy: RunAccessPolicy | undefined
      let errorDetails: string | undefined
      for (const event of runEventsForRow) {
        if (event.type === 'model.request_started') {
          const turn = (event.data as { turn?: unknown }).turn
          if (typeof turn === 'number' && turn > modelTurns) modelTurns = turn
        } else if (event.type === 'run.completed' && row.status === 'completed') {
          const value = (event.data as RunCompletedEventData).result
          result = typeof value === 'string' ? value : null
        } else if (event.type === 'run.access_policy_changed') {
          policy = (event.data as RunAccessPolicyChangedEventData).to
        } else if (event.type === 'run.failed' && row.status === 'failed') {
          errorDetails = (event.data as RunFailedEventData).errorDetails
        }
      }

      const created = createdByRun.get(row.id)
      const input = projectRunInput(row, created, contents)
      if (input.planImplementation && sessionKind !== 'local') {
        throw storageConflict('Implementation must belong to a local Session', 'STORAGE_CONSISTENCY_ERROR')
      }

      const inputRef = created?.inputRef
      const inbound = inputRef ? inboxByEventRef.get(inputRef) : undefined
      let execution: RunExecutionSnapshot
      if (automationEvidence) {
        execution = this.projectAutomationSessionExecution(mappedSession, row.id, automationEvidence.get(row.id), contents)
      } else if (inbound) {
        if (inbound.session_id !== sessionRow.id) {
          throw storageConflict('Run inbound binding is invalid', 'CHANNEL_ROUTE_INVALID')
        }
        const claimed = this.inputs.get(inputRef!, sessionRow.id).record
        if (claimed.webOrigin || claimed.state !== 'delivered' || claimed.delivery !== 'queue' || claimed.runId !== row.id) {
          throw storageConflict('Run input event is not its creation source', 'CHANNEL_ROUTE_INVALID')
        }
        execution = this.channelExecution(inbound, sessionRow.sessionKey)
      } else if (sessionKind === 'local') {
        execution = { version: 1, runtimeKey: sessionRow.sessionKey, baseSessionKey: sessionRow.sessionKey, origin: { kind: 'local' } }
      } else {
        const claimed = inputRef ? this.inputs.get(inputRef, sessionRow.id).record : null
        if (!claimed?.webOrigin || claimed.state !== 'delivered' || claimed.delivery !== 'queue' || claimed.runId !== row.id) {
          throw storageConflict('Run source cannot be derived from its Session', 'CHANNEL_ROUTE_INVALID')
        }
        execution = { version: 1, runtimeKey: sessionRow.sessionKey, baseSessionKey: sessionRow.sessionKey, origin: claimed.webOrigin }
      }
      assertRunExecutionSessionBinding(execution, mappedSession)

      return {
        ...mapRun(row, this.agentId),
        modelTurns,
        ...input,
        execution,
        result,
        ...(policy ? { effectiveAccessPolicy: policy } : {}),
        ...(errorDetails ? { errorDetails } : {}),
      }
    })
  }

  /** 从请求登记事件派生轮数与运行结果；统计观察缺失不影响执行恢复。 */
  private readRun(row: RunRow, database: AgentDatabase = this.database, contents?: ContentIndex): Run {
    // 普通请求在分发前持久化 turn；失败和中断仍计入，压缩与尚未登记的轮次不计。
    const modelTurns = database.select({ value: sql<number | null>`max(json_extract(${runEvents.data}, '$.turn'))` })
      .from(runEvents).where(and(this.eventRunScope(row.id), eq(runEvents.type, 'model.request_started'))).get()?.value ?? 0
    let result: string | null = null
    if (row.status === 'completed') {
      const completed = database.select({ data: runEvents.data }).from(runEvents).where(and(
        this.eventRunScope(row.id), eq(runEvents.type, 'run.completed'),
      )).orderBy(desc(runEvents.seq)).limit(1).get()
      const value = (completed?.data as RunCompletedEventData | undefined)?.result
      if (typeof value === 'string') result = value
    }
    const event = database.select({ data: runEvents.data }).from(runEvents).where(and(
      this.eventRunScope(row.id), eq(runEvents.type, 'run.access_policy_changed'),
    )).orderBy(desc(runEvents.seq)).limit(1).get()
    const policy = (event?.data as RunAccessPolicyChangedEventData | undefined)?.to
    let errorDetails: string | undefined
    if (row.status === 'failed') {
      const failed = database.select({ data: runEvents.data }).from(runEvents).where(and(
        this.eventRunScope(row.id), eq(runEvents.type, 'run.failed'),
      )).orderBy(desc(runEvents.seq)).limit(1).get()
      errorDetails = (failed?.data as RunFailedEventData | undefined)?.errorDetails
    }
    const input = this.readRunInputContent(row, database, contents)
    const execution = this.readRunExecution(row, database)
    if (input.planImplementation && execution.origin.kind !== 'local') {
      throw storageConflict('Implementation must belong to a local Session', 'STORAGE_CONSISTENCY_ERROR')
    }
    return {
      ...mapRun(row, this.agentId),
      modelTurns,
      ...input,
      execution,
      result,
      ...(policy ? { effectiveAccessPolicy: policy } : {}),
      ...(errorDetails ? { errorDetails } : {}),
    }
  }


  /** 原文与方案目标均从创建事件还原，不将展示投影写入 Run 表。 */
  private readRunInputContent(row: RunRow, database: AgentDatabase, contents?: ContentIndex) {
    const event = database.select({ data: runEvents.data }).from(runEvents).where(and(
      this.eventRunScope(row.id), eq(runEvents.type, 'run.created'),
    )).orderBy(asc(runEvents.seq)).get()
    return projectRunInput(row, event?.data as RunCreatedEventData | undefined, contents ?? this.readContentIndex(row.sessionId, database))
  }

  /** 查询期间仅按命中引用读取正文，局部结果随本次调用释放，不建立整会话缓存。 */
  private readContentIndex(sessionId: string, _database: AgentDatabase = this.database): ContentIndex {
    const cache = new Map<string, ConversationContent>()
    const session = { id: sessionId, agentId: this.agentId }
    const lookup = cache.get.bind(cache)
    cache.get = (reference) => {
      const existing = lookup(reference)
      if (existing) return existing
      const value = this.content.readReferences(session, [reference])[0]
      if (value) cache.set(reference, value)
      return value
    }
    return cache
  }

  /** 在单条和批量读取中使用相同的来源证据；只查询创建、直发回执及首条正式消息。 */
  private readAutomationSessionEvidence(sessionId: string, runIds: readonly string[]): ReadonlyMap<string, readonly SessionRecordEnvelope[]> {
    const rows = this.sqlite.prepare(`SELECT e.session_id AS sessionId, e.run_id AS runId, e.type, e.seq, e.data_id AS dataId,
        e.timestamp, e.data, CASE WHEN e.type = 'session.run_submission' THEN EXISTS (
          SELECT 1 FROM run_events other WHERE other.session_id = e.session_id AND other.type = e.type
            AND other.data_id = e.data_id AND other.id <> e.id) ELSE 0 END AS duplicateKey
      FROM run_events e WHERE e.session_id = ? AND e.run_id IN (${runIds.map(() => '?').join(',')})
      AND (e.type IN ('run.created', 'session.run_submission') OR
        (e.type = 'message.committed' AND (e.seq = 2 OR json_type(e.data, '$.inputRef') IS NOT NULL)))`)
      .all(sessionId, ...runIds) as Array<SessionRecordEnvelope & { runId: string; data: string; duplicateKey: number }>
    const evidence = new Map<string, SessionRecordEnvelope[]>()
    for (const row of rows) {
      if (row.duplicateKey) throw storageConflict('直发回执键重复', 'STORAGE_CONSISTENCY_ERROR')
      const record = { ...row, data: JSON.parse(row.data) as unknown }
      assertSessionRecord(record)
      const group = evidence.get(row.runId)
      if (group) group.push(record)
      else evidence.set(row.runId, [record])
    }
    return evidence
  }

  /** 有效自动化创建与有效人工直发互斥；缺失元数据不等于人工输入。 */
  private projectAutomationSessionExecution(session: Session, runId: string, evidence: readonly SessionRecordEnvelope[] = [], contents?: ContentIndex): RunExecutionSnapshot {
    const createdRows = evidence.filter((record) => record.type === 'run.created')
    const receipts = evidence.filter((record) => record.type === 'session.run_submission')
    const commits = evidence.filter((record) => record.type === 'message.committed')
    const data = createdRows[0]?.data as RunCreatedEventData | undefined
    const initial = commits[0]?.data as MessageCommittedEventData | undefined
    const invalid = () => storageConflict('自动化会话中的 Run 来源证据缺失或冲突', 'STORAGE_CONSISTENCY_ERROR')
    if (createdRows.length !== 1 || createdRows[0]!.seq !== 1 || !data || data.runId !== runId || data.sessionId !== session.id ||
        data.inputRef !== undefined || data.planImplementation !== undefined || commits.length !== 1 || commits[0]!.seq !== 2 ||
        initial?.inputRef !== undefined || initial?.messageCommit?.role !== 'user' ||
        !data.inputSourceRef || initial.messageCommit.sourceRef !== data.inputSourceRef) throw invalid()
    const base = { version: 1 as const, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey }
    if (data.automation !== undefined) {
      if (receipts.length || !data.automation) throw invalid()
      const { automationId, triggerId, source } = data.automation
      const execution = { ...base, origin: { kind: 'automation' as const, automationId, triggerId, source } }
      try { assertRunExecutionSessionBinding(execution, session) } catch { throw invalid() }
      return execution
    }
    const execution = { ...base, origin: { kind: 'local' as const } }
    if (receipts.length !== 1) throw invalid()
    const body = (contents ?? this.readContentIndex(session.id)).get(data.inputSourceRef)
    if (!body || body.runId !== runId || body.role !== 'user' || !isAutomationFollowupText(body.content) ||
        body.attachments?.length || body.references?.length || body.commandSpans?.length ||
        (receipts[0]!.data as RunSubmissionReceipt).requestHash !== automationFollowupRequestHash(body.content, execution)) throw invalid()
    return execution
  }

  /** 渠道会话按创建输入区分真实收件和 Web 续聊，目标收件只负责寻址。 */
  private readRunExecution(row: Pick<RunRow, 'id' | 'sessionId'>, database: AgentDatabase = this.database): RunExecutionSnapshot {
    const session = database.select().from(sessions).where(eq(sessions.id, row.sessionId)).get()
    if (!session) throw storageConflict('Run Session is unavailable', 'SESSION_NOT_FOUND')
    const kind = parseSessionKey(session.sessionKey).kind
    if (kind === 'automation') {
      return this.projectAutomationSessionExecution(mapSession(session), row.id, this.readAutomationSessionEvidence(row.sessionId, [row.id]).get(row.id))
    }
    const created = database.select({ data: runEvents.data }).from(runEvents).where(and(
      this.eventRunScope(row.id), eq(runEvents.type, 'run.created'),
    )).orderBy(asc(runEvents.seq)).get()
    const inputRef = (created?.data as RunCreatedEventData | undefined)?.inputRef
    const sources = inputRef ? this.sqlite.prepare(`SELECT ${inboxColumns} FROM channel_inbox_messages i
      WHERE i.event_id = ? AND i.session_id = ? AND i.message_kind = 'text' LIMIT 2`)
      .all(conversationRecordId(inputRef), row.sessionId) as InboxRow[] : []
    if (sources.length > 1) throw storageConflict('Run input event has multiple channel sources', 'STORAGE_CONSISTENCY_ERROR')
    const inbound = sources[0]
    let execution: RunExecutionSnapshot
    if (inbound) {
      if (inbound.session_id !== session.id) {
        throw storageConflict('Run inbound binding is invalid', 'CHANNEL_ROUTE_INVALID')
      }
      const input = this.inputs.get(inputRef!, session.id).record
      if (input.webOrigin || input.state !== 'delivered' || input.delivery !== 'queue' || input.runId !== row.id) {
        throw storageConflict('Run input event is not its creation source', 'CHANNEL_ROUTE_INVALID')
      }
      execution = this.channelExecution(inbound)
    } else {
      if (kind === 'local') {
        execution = { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: { kind: 'local' } }
      } else {
        const input = inputRef ? this.inputs.get(inputRef, session.id).record : null
        if (!input?.webOrigin || input.state !== 'delivered' || input.delivery !== 'queue' || input.runId !== row.id) {
          throw storageConflict('Run source cannot be derived from its Session', 'CHANNEL_ROUTE_INVALID')
        }
        execution = { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: input.webOrigin }
      }
    }
    assertRunExecutionSessionBinding(execution, mapSession(session))
    return execution
  }

  /** 从原始来源与 SessionKey 派生执行身份，校验所属 Agent，不使用当前配置替换历史事实。 */
  private channelExecution(source: InboxRow, sessionKeyOverride?: string): Extract<RunExecutionSnapshot, { origin: { kind: 'channel' } }> {
    const peer = { kind: source.peer_kind, id: source.peer_id }
    let route: ReturnType<typeof restoreChannelRoute>
    try {
      const sessionKey = sessionKeyOverride ??
        (this.sqlite.prepare('SELECT session_key FROM sessions WHERE id = ?').get(source.session_id) as { session_key: string } | undefined)?.session_key ?? ''
      route = restoreChannelRoute(this.agentId, {
        channelType: source.channel_type, accountId: source.account_id,
        sessionKey, peer,
      })
    } catch { throw storageConflict('Channel source has an invalid original route', 'CHANNEL_ROUTE_INVALID') }
    return {
      version: 1, runtimeKey: route.runtimeKey, baseSessionKey: route.baseSessionKey,
      ...(route.dmScope ? { dmScope: route.dmScope } : {}),
      origin: { kind: 'channel', channelType: source.channel_type, accountId: source.account_id,
        peer,
        senderId: source.sender_id ?? '', inboundMessageId: source.id },
    }
  }

  private assertSessionKey(sessionKey: SessionKey): SessionKey {
    const normalized = normalizeSessionKey(sessionKey)
    if (parseSessionKey(normalized).agentId !== this.agentId) {
      throw storageConflict('SessionKey belongs to another Agent', 'INVALID_ARGUMENTS')
    }
    return normalized
  }

  /** 历史用量与输入限额读取当前会话模型；执行中优先使用宿主持有的内存配置。 */
  private configurationForRun(run: Run) {
    const session = this.database.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()
    return session ? this.currentRunConfiguration(run, mapSession(session)) : undefined
  }

  private normalizeSession(session: Session): Session {
    if (normalizeAgentId(session.agentId) !== this.agentId) {
      throw storageConflict('Session belongs to another Agent', 'INVALID_ARGUMENTS')
    }
    const sessionKey = this.assertSessionKey(session.sessionKey)
    if (session.permissionMode != null && !isAccessMode(session.permissionMode)) {
      throw storageConflict('Invalid Session permission mode', 'INVALID_ARGUMENTS')
    }
    const sessionKind = parseSessionKey(sessionKey).kind
    if (session.projectId && sessionKind !== 'local' && sessionKind !== 'automation') {
      throw storageConflict('Only local or automation Sessions can belong to a project', 'INVALID_ARGUMENTS')
    }
    const executionMode = session.executionMode ?? 'host'
    if (!isAgentExecutionMode(executionMode)) {
      throw storageConflict('Invalid Session executionMode', 'INVALID_ARGUMENTS')
    }
    if (executionMode === 'sandbox') {
      if (sessionKind !== 'local') {
        throw storageConflict('Sandbox Sessions must be standalone local Sessions', 'INVALID_ARGUMENTS')
      }
      if (session.projectId != null) {
        throw storageConflict('Sandbox Sessions cannot belong to a project', 'INVALID_ARGUMENTS')
      }
      if (session.workDirectory != null) {
        throw storageConflict('Sandbox Sessions cannot bind a host workDirectory', 'INVALID_ARGUMENTS')
      }
      if (session.mode !== 'normal') {
        throw storageConflict('Sandbox Sessions only support normal mode', 'INVALID_ARGUMENTS')
      }
    }
    const normalized: Session = {
      id: session.id,
      createdAt: session.createdAt,
      agentId: this.agentId,
      sessionKey,
      executionMode,
      projectId: executionMode === 'sandbox' ? null : (session.projectId ?? null),
      workDirectory: executionMode === 'sandbox' ? null : (session.workDirectory ?? null),
      modelId: session.modelId ?? null,
      thinkingLevel: session.thinkingLevel ?? null,
      title: normalizeSessionTitle(session.title, 120),
      mode: session.mode,
      status: 'active' as const,
      permissionMode: session.permissionMode ?? null,
    }
    assertSessionState(normalized)
    return normalized
  }

  /** 事件保存消息身份与顺序，并引用同库的原生正文行。 */
  private withMessageCommit(event: RunEvent, message: Message, database: AgentDatabase, sourceRef?: string): RunEvent {
    const commit: import('@keiko/protocol').MessageCommit = {
      messageId: message.id, role: message.role, createdAt: message.createdAt,
      ...(sourceRef ? { sourceRef } : {}), ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
      ...(message.toolCalls?.length ? { toolNames: Object.fromEntries(message.toolCalls.map((call) => [call.toolCallId, call.name])) } : {}),
    }
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    return { ...event, type: 'message.committed', data: { ...data, messageCommit: commit } }
  }

  /** 在当前 SQLite 读事务捕获全部提交引用，未提交的 Pi Entry 不对外可见。 */
  private readMessageCommits(sessionId: string, runIds?: readonly string[], query?: { afterId?: string; limit?: number; messageId?: string }): Array<{ recordId: string; runId: string; commit: import('@keiko/protocol').MessageCommit }> {
    if (runIds?.length === 0) return []
    const after = query?.afterId === undefined || query.afterId === '0' ? 0n : conversationRecordId(query.afterId)
    if (query?.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 1000)) throw storageConflict('Invalid message limit', 'INVALID_ARGUMENTS')
    const rows = this.sqlite.prepare(`SELECT CAST(id AS TEXT) AS recordId, session_id AS sessionId, run_id AS runId, seq, type, timestamp,
      data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data FROM run_events
      WHERE session_id = ? AND type = 'message.committed' AND id > ?
      ${runIds ? `AND run_id IN (${runIds.map(() => '?').join(',')})` : ''}
      ${query?.messageId !== undefined ? 'AND data_id = ?' : ''}
      ORDER BY id${query?.limit === undefined ? '' : ' LIMIT ?'}`)
      .all(sessionId, after, ...(runIds ?? []), ...(query?.messageId === undefined ? [] : [query.messageId]),
        ...(query?.limit === undefined ? [] : [query.limit])) as MessageCommitRow[]
    if (query?.messageId !== undefined && rows.length > 1) throw storageConflict('Message identity is duplicated', 'STORAGE_CONSISTENCY_ERROR')
    return rows.map((row) => {
      const data = JSON.parse(row.data) as { messageCommit: import('@keiko/protocol').MessageCommit }
      assertSessionRecord({ ...row, data })
      return { recordId: row.recordId, runId: row.runId, commit: data.messageCommit }
    })
  }

  /** 按提交引用组合 SQLite 正文，内部 Entry 本身不授予正式消息可见性。 */
  private readSessionMessages(sessionId: string, contents: ContentIndex = this.readContentIndex(sessionId), runIds?: readonly string[], query?: { afterId?: string; limit?: number; messageId?: string }): Message[] {
    const session = this.database.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    if (!session) return []
    const sessionRunIds = new Set(this.database.select({ id: runs.id }).from(runs).where(and(eq(runs.sessionId, sessionId),
      runIds ? inArray(runs.id, [...runIds]) : undefined)).all().map((run) => run.id))
    return this.readMessageCommits(sessionId, runIds, query).map(({ recordId, runId, commit }) => {
      if (!sessionRunIds.has(runId)) throw storageConflict('Message commit has no Run', 'STORAGE_CONSISTENCY_ERROR')
      const body = commit.sourceRef ? contents.get(commit.sourceRef) : undefined
      if (!body || body.runId !== runId || body.role !== commit.role ||
          commit.role === 'tool' && body.toolCallId !== commit.toolCallId) {
        throw storageConflict('Committed message content is missing', 'STORAGE_CONSISTENCY_ERROR')
      }
      const calls = body.toolCalls?.map((call) => {
        const checkpoint = this.database.select(TOOL_SELECTION).from(toolInvocations)
          .where(and(eq(toolInvocations.runId, runId), eq(toolInvocations.toolCallId, call.toolCallId))).get()
        const invocation = checkpoint ? mapToolInvocation(checkpoint, contents) : undefined
        return { ...call, name: commit.toolNames?.[call.toolCallId] ?? invocation?.name ?? call.name,
          arguments: invocation?.arguments ?? call.arguments }
      })
      return { id: commit.messageId, sessionId, runId, recordId, role: commit.role,
        content: body.content,
        ...(commit.role === 'user' && body.commandSpans?.length ? { commandSpans: body.commandSpans } : {}),
        ...(commit.role === 'user' && body.references?.length ? { references: body.references } : {}),
        createdAt: commit.createdAt, ...(commit.role === 'user' ? { attachments: body.attachments ?? [] } : {}),
        ...(calls?.length ? { toolCalls: calls } : {}), ...(commit.toolCallId ? { toolCallId: commit.toolCallId } : {}) }
    })
  }
  /** 工具事件统一按固定调用 ID 关联；SSE 参数和正文引用保持既有公开契约。 */
  private insertEvent(event: RunEvent, database: AgentDatabase): string {
    const owner = database.select({
      sessionId: runs.sessionId,
      sessionTitle: sessions.title,
      sessionKey: sessions.sessionKey,
      errorReason: runs.errorReason,
    })
      .from(runs)
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(eq(runs.id, event.runId)).get()
    if (!owner) throw storageConflict('Event has no Run', 'STORAGE_CONSISTENCY_ERROR')
    this.content.flush({ id: owner.sessionId, agentId: this.agentId }, event.type === 'model.output_discarded')
    const current = database.select({ value: max(runEvents.seq) }).from(runEvents)
      .where(and(this.eventRunScope(event.runId), isNotNull(runEvents.seq))).get()?.value ?? 0
    let data = event.data
    let toolInvocationId: string | null = null
    if (['tool.started', 'tool.authorization', 'tool.finished'].includes(event.type)) {
      const identity = data as { toolCallId: string }
      const invocation = database.select(TOOL_SELECTION).from(toolInvocations).where(and(
        eq(toolInvocations.runId, event.runId), eq(toolInvocations.toolCallId, identity.toolCallId),
      )).get()
      if (!invocation) throw storageConflict('Tool event has no invocation', 'TOOL_INVOCATION_NOT_FOUND')
      toolInvocationId = invocation.id
      if (event.type === 'tool.started') {
        const { arguments: _arguments, ...started } = data as import('@keiko/protocol').ToolStartedEventData
        const inputSourceRef = started.inputSourceRef ?? invocation.inputRef
        if (!inputSourceRef) throw storageConflict('Tool event has no input content', 'STORAGE_CONSISTENCY_ERROR')
        data = { ...started, inputSourceRef }
      }
    }
    const persisted = { ...event, sessionId: owner.sessionId, toolInvocationId, data, seq: event.seq > 0 ? event.seq : current + 1 }
    assertStoredRecord(this.sqlite, persisted)
    const ref = insertStoredRecord(this.sqlite, persisted)
    if (['run.completed', 'run.cancelled', 'run.failed', 'approval.requested'].includes(event.type) ||
        event.type === 'run.status_changed' && (event.data as { to?: string }).to === 'interrupted') {
      saveChannelRunOutput(this.sqlite, event.runId, ref, event.timestamp, (sessionId) => Boolean(this.deletions.find(sessionId)))
    }
    if (!this.deletions.find(owner.sessionId)) {
      const sessionKind = (() => { try { return parseSessionKey(owner.sessionKey).kind } catch { return null } })()
      let automationId: string | undefined
      if (sessionKind === 'automation') {
        const created = database.select({ data: runEvents.data }).from(runEvents)
          .where(and(this.eventRunScope(event.runId), eq(runEvents.type, 'run.created')))
          .orderBy(asc(runEvents.seq)).get()
        const rawAutoId = (created?.data as RunCreatedEventData | undefined)?.automation?.automationId ?? null
        automationId = notificationAutomationId(rawAutoId)
      }
      // 只抑制调度触发的正常完成；独立会话中的人工续聊仍按普通对话通知。
      const skipAutomationCompletion = Boolean(automationId) && event.type === 'run.completed'
      const notification = skipAutomationCompletion
        ? null
        : buildNotificationEventPayload({
            agentId: this.agentId,
            sessionId: owner.sessionId,
            sessionTitle: owner.sessionTitle,
            ...(automationId ? { automationId } : {}),
            runErrorReason: owner.errorReason,
            recordId: ref,
            event,
          })
      if (notification) {
        const stagedExternally = this.notifications?.stage?.(notification) === true
        if (!stagedExternally) {
          this.localNotificationStack[this.localNotificationStack.length - 1]?.push(notification)
        }
      }
    }
    return ref
  }
}

function sanitizeNotificationText(raw: string | null | undefined, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const redacted = redactSensitiveText(raw)
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
  const compact = compactNotificationText(redacted, maxLength)
  return compact || undefined
}

function buildApprovalSummary(toolName: string | null | undefined, argumentsSummary: string | null | undefined): string | undefined {
  const safeArgs = sanitizeNotificationText(argumentsSummary, 100)
  if (safeArgs) return safeArgs
  const safeTool = compactNotificationText(toolName, 40)
  return safeTool || undefined
}

function extractFirstQuestionPromptFromJson(raw: string | null): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined
    const first = parsed[0] as { prompt?: unknown }
    return sanitizeNotificationText(typeof first?.prompt === 'string' ? first.prompt : undefined, 120)
  } catch {
    return undefined
  }
}

/** 仅从五类面向用户的已落库 Run 事件投影非敏感离散通知载荷；静默停机中断不产生事件。 */
function buildNotificationEventPayload(params: {
  agentId: string
  sessionId: string
  sessionTitle: string | null
  automationId?: string
  runErrorReason: string | null
  recordId: string
  event: RunEvent
}): NotificationEventPayload | null {
  const { agentId, sessionId, automationId, runErrorReason, recordId, event } = params
  const sessionTitle = normalizeSessionTitle(params.sessionTitle, 80)

  if (event.type === 'approval.requested') {
    const data = event.data as ApprovalRequestedEventData
    const toolName = compactNotificationText(data?.toolName, 40) || undefined
    const summary = sanitizeNotificationText(data?.argumentsSummary, 100)
    return {
      id: data?.approvalId ? `approval:${data.approvalId}` : `approval:${event.runId}:${recordId}`,
      kind: 'approval_requested',
      sessionId,
      agentId,
      runId: event.runId,
      ...(automationId ? { automationId } : {}),
      sessionTitle,
      timestamp: event.timestamp,
      ...(summary ? { summary } : {}),
      ...(toolName ? { toolName } : {}),
      ...(data?.approvalId ? { approvalId: data.approvalId } : {}),
    }
  }

  if (event.type === 'question.requested') {
    const data = event.data as { question?: RunQuestion }
    const question = data?.question
    const firstPrompt = sanitizeNotificationText(question?.questions?.[0]?.prompt, 120)
    return {
      id: question?.id ? `question:${question.id}` : `question:${event.runId}:${recordId}`,
      kind: 'question_requested',
      sessionId,
      agentId,
      runId: event.runId,
      ...(automationId ? { automationId } : {}),
      sessionTitle,
      timestamp: event.timestamp,
      ...(firstPrompt ? { summary: firstPrompt } : {}),
      ...(question?.id ? { questionId: question.id } : {}),
      ...(question?.questions?.length ? { questionCount: question.questions.length } : {}),
    }
  }

  if (event.type === 'run.completed') {
    const data = event.data as RunCompletedEventData
    const summary = sanitizeNotificationText(data?.result, 120)
    return {
      id: `completed:${event.runId}:${recordId}`,
      kind: 'run_completed',
      sessionId,
      agentId,
      runId: event.runId,
      ...(automationId ? { automationId } : {}),
      sessionTitle,
      timestamp: event.timestamp,
      ...(summary ? { summary } : {}),
    }
  }

  if (event.type === 'run.failed') {
    const data = event.data as RunFailedEventData
    const errorReason = compactNotificationText(data?.errorReason ?? runErrorReason, 80) || undefined
    const summary = sanitizeNotificationText(data?.errorDetails, 120)
    return {
      id: `failed:${event.runId}:${recordId}`,
      kind: 'run_failed',
      sessionId,
      agentId,
      runId: event.runId,
      ...(automationId ? { automationId } : {}),
      sessionTitle,
      timestamp: event.timestamp,
      ...(summary ? { summary } : {}),
      ...(errorReason ? { errorReason } : {}),
    }
  }

  if (event.type === 'run.status_changed' && (event.data as { to?: string })?.to === 'interrupted') {
    const errorReason = compactNotificationText(runErrorReason, 80) || undefined
    return {
      id: `interrupted:${event.runId}:${recordId}`,
      kind: 'run_interrupted',
      sessionId,
      agentId,
      runId: event.runId,
      ...(automationId ? { automationId } : {}),
      sessionTitle,
      timestamp: event.timestamp,
      ...(errorReason ? { errorReason } : {}),
    }
  }

  return null
}

function notificationAutomationId(fromEvent: string | null): string | undefined {
  return typeof fromEvent === 'string' && fromEvent.trim() ? fromEvent.trim() : undefined
}

/** Session 枚举在创建、读取和更新事务内核验；未知 execution_mode 绝不降级推断为 host。 */
function assertSessionState(session: Pick<Session, 'mode' | 'status' | 'permissionMode' | 'executionMode'>): void {
  assertStorageEnum(session.mode, ['normal', 'plan'], 'Session mode')
  assertStorageEnum(session.status, ['active', 'archived'], 'Session status')
  assertStorageEnum(session.executionMode, ['host', 'sandbox'], 'Session executionMode')
  if (session.permissionMode !== null) assertStorageEnum(session.permissionMode, ['auto', 'full'], 'Session permission mode')
}

/** 工具状态与完成时间必须一致，调用不得以自身作为父级；更新后校验失败由所属事务回滚。 */
function assertToolInvocationState(row: Pick<typeof toolInvocations.$inferSelect, 'id' | 'status' | 'parentInvocationId' | 'finishedAt'>): void {
  assertStorageEnum(row.status, ['pending', 'waiting_approval', 'waiting_input', 'running', 'succeeded', 'failed', 'unknown'], 'tool invocation status')
  if (row.parentInvocationId === row.id || row.finishedAt !== null && !['succeeded', 'failed', 'unknown'].includes(row.status)) {
    throw storageConflict('Tool invocation parent or completion state is invalid', 'STORAGE_CONSISTENCY_ERROR')
  }
}

/** 问题读取与状态提交共用枚举校验，答案内容仍由 Protocol 的解析函数约束。 */
function mapQuestion(row: RunQuestion): RunQuestion {
  assertStorageEnum(row.status, ['pending', 'answered', 'skipped', 'cancelled', 'expired'], 'question status')
  return row
}

function mapSession(row: typeof sessions.$inferSelect): Session {
  assertSessionState(row)
  return {
    id: row.id,
    sessionKey: row.sessionKey,
    agentId: row.agentId,
    executionMode: row.executionMode,
    projectId: row.projectId ?? null,
    workDirectory: row.workDirectory ?? null,
    modelId: row.modelId ?? null,
    thinkingLevel: row.thinkingLevel ?? null,
    title: row.title ?? null,
    mode: row.mode,
    createdAt: row.createdAt,
    status: row.status,
    permissionMode: row.permissionMode ?? null,
    revision: String(row.version ?? 1),
  }
}

/** 追问只可能是无附加载荷的本地直发；摘要核对回执确实绑定这条原文。 */
function automationFollowupRequestHash(input: string, execution: RunExecutionSnapshot): string {
  return createHash('sha256').update(serializeRunSubmissionRequest({ input, execution })).digest('hex')
}

/** 单轮与批量快照共用互斥校验；不能将普通消息引用损坏降级为空输入任务。 */
function projectRunInput(row: RunRow, created: RunCreatedEventData | undefined, contents: ContentIndex):
    Pick<Run, 'input' | 'planImplementation' | 'attachments' | 'references' | 'commandSpans'> {
  if (created?.planImplementation !== undefined) {
    if (!isPlanImplementationTarget(created.planImplementation) || created.runId !== row.id || created.sessionId !== row.sessionId ||
        created.inputSourceRef !== undefined || created.inputRef !== undefined) {
      throw storageConflict('Invalid plan implementation target', 'STORAGE_CONSISTENCY_ERROR')
    }
    return { input: '', planImplementation: created.planImplementation }
  }
  const content = created?.inputSourceRef ? contents.get(created.inputSourceRef) : undefined
  if (!content || content.runId !== row.id || content.role !== 'user') {
    throw storageConflict('Run input is missing from conversation storage', 'STORAGE_CONSISTENCY_ERROR')
  }
  return { input: content.content,
    ...(content.attachments?.length ? { attachments: content.attachments } : {}),
    ...(content.references?.length ? { references: content.references } : {}),
    ...(content.commandSpans?.length ? { commandSpans: content.commandSpans } : {}) }
}

function mapRun(row: RunRow, agentId: string): Omit<Run, 'result' | 'execution' | 'input' | 'planImplementation' | 'attachments' | 'references' | 'commandSpans' | 'modelTurns'> {
  return {
    id: row.id,
    sessionId: row.sessionId,
    status: row.status,
    agentId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    errorReason: row.errorReason,
  }
}

/** 仅从已提交引用还原工具正文；缺失或跨 Run 的 Entry 必须显式失败，不能当成未执行。 */
function mapToolInvocation(row: ToolInvocationSelection, contents: ContentIndex): ToolInvocationRecord {
  assertToolInvocationState(row)
  const { inputRef, resultRef, definitionContext, dispatchContext, authorizationContext, ...control } = row
  const input = inputRef ? contents.get(inputRef) : undefined
  const call = input?.toolCalls?.find((entry) => entry.toolCallId === row.toolCallId)
  const output = resultRef ? contents.get(resultRef) : undefined
  if (!call || input?.runId !== row.runId || input.role !== 'assistant' ||
      row.startedAt != null && !dispatchContext ||
      (!resultRef && (row.finishedAt || row.status === 'succeeded' || row.status === 'failed')) ||
      resultRef && (!output?.toolResult || output.runId !== row.runId || output.role !== 'tool' ||
        output.toolCallId !== row.toolCallId || output.toolResult.toolCallId !== row.toolCallId)) {
    throw storageConflict('Tool invocation content reference is invalid', 'STORAGE_CONSISTENCY_ERROR')
  }
  return { ...control, ...projectToolContexts({ definitionContext, dispatchContext, authorizationContext }),
    arguments: call.arguments, result: output?.toolResult }
}

/** 客户端仍接收完整参数，SQLite 的事件水位与同库调用正文通过不可变引用组合。 */
function projectToolEvent(event: RunEvent, contents: ContentIndex, sessionId?: string): RunEvent {
  if (event.type === 'message.committed') {
    const data = event.data as import('@keiko/protocol').MessageCommittedEventData
    const commit = data.messageCommit
    // 正式引导与助手提交均内联 Message；工具消息由 tool.finished 的结果展示。
    if (commit?.role === 'tool') return event
    const body = commit?.sourceRef ? contents.get(commit.sourceRef) : undefined
    if (!commit || !body || !sessionId || body.runId !== event.runId || body.role !== commit.role ||
        !['user', 'assistant'].includes(commit.role)) {
      throw storageConflict('Message event content reference is invalid', 'STORAGE_CONSISTENCY_ERROR')
    }
    const message: Message = { id: commit.messageId, sessionId, runId: event.runId, recordId: event.recordId!,
      role: commit.role, content: body.content, createdAt: commit.createdAt,
      ...(commit.role === 'user' ? { attachments: body.attachments ?? [], references: body.references ?? [] } : {}),
      ...(commit.role === 'user' && body.commandSpans?.length ? { commandSpans: body.commandSpans } : {}),
      ...(body.toolCalls?.length ? { toolCalls: body.toolCalls.map((call) => ({ ...call, name: commit.toolNames?.[call.toolCallId] ?? call.name })) } : {}) }
    return { ...event, data: { messageId: commit.messageId, messageCommit: commit, message,
      ...(data.inputRef ? { inputRef: data.inputRef } : {}) } }
  }
  if (event.type === 'tool.finished') {
    const data = event.data as import('@keiko/protocol').ToolFinishedEventData
    const body = data.resultSourceRef ? contents.get(data.resultSourceRef) : undefined
    const result = body?.toolResult
    if (!result || body?.runId !== event.runId || result.toolCallId !== data.toolCallId) {
      throw storageConflict('Tool result event reference is invalid', 'STORAGE_CONSISTENCY_ERROR')
    }
    const projected: ToolResult = { toolCallId: result.toolCallId, status: result.status, output: result.output,
      isTruncated: result.isTruncated, durationMs: result.durationMs,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.fileRef ? { fileRef: result.fileRef } : {}),
      ...(result.fileChange !== undefined ? { fileChange: result.fileChange === null ? null : {
        path: result.fileChange.path, kind: result.fileChange.kind, additions: result.fileChange.additions,
        deletions: result.fileChange.deletions, patch: result.fileChange.patch, patchTruncated: result.fileChange.patchTruncated,
      } } : {}) }
    return { ...event, data: { toolCallId: data.toolCallId, parentToolCallId: data.parentToolCallId,
      status: data.status, errorCode: data.errorCode, durationMs: data.durationMs, resultSourceRef: data.resultSourceRef, result: projected } }
  }
  if (event.type !== 'tool.started') return event
  const data = event.data as import('@keiko/protocol').ToolStartedEventData
  const input = data.inputSourceRef ? contents.get(data.inputSourceRef) : undefined
  const call = input?.toolCalls?.find((entry) => entry.toolCallId === data.toolCallId)
  if (!call || input?.runId !== event.runId || input.role !== 'assistant') {
    throw storageConflict('Tool event content reference is invalid', 'STORAGE_CONSISTENCY_ERROR')
  }
  return { ...event, data: { ...data, arguments: JSON.parse(call.arguments) } }
}

function mapApproval(row: ApprovalRow): Approval {
  if (!isAccessMode(row.mode)) throw storageConflict('Approval authorization mode is missing or invalid', 'STORAGE_CONSISTENCY_ERROR')
  if (row.toolVersion === null || projectToolContexts({ definitionContext: row.definitionContext,
      dispatchContext: null, authorizationContext: null }).toolVersion !== row.toolVersion) {
    throw storageConflict('Approval tool version is missing', 'STORAGE_CONSISTENCY_ERROR')
  }
  return {
    id: row.id,
    runId: row.runId,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    toolVersion: row.toolVersion,
    argumentsSummary: row.argumentsSummary,
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    decision: row.decision ?? null,
    resolvedAt: row.resolvedAt ?? null,
    authorizationRequest: { mode: row.mode, action: row.action ?? undefined, targets: row.targets ?? undefined },
  }
}

function storageConflict(message: string, code = 'SESSION_KEY_CONFLICT'): Error {
  return Object.assign(new Error(message), { code })
}

/** 仅发布白名单事件；recordId 为精确记录身份，内部行及存储投影不进入 SSE。 */
function publicEvent(row: Omit<typeof runEvents.$inferSelect, 'id'> & { recordId: string }): RunEvent {
  assertSessionRecord(row)
  if (row.runId === null || row.seq === null || !(RUN_EVENT_TYPES as readonly string[]).includes(row.type)) {
    throw storageConflict('Internal record cannot be published', 'STORAGE_CONSISTENCY_ERROR')
  }
  return { recordId: row.recordId, runId: row.runId, seq: row.seq, type: row.type as RunEvent['type'], timestamp: row.timestamp, data: row.data }
}
