import type { Project, ProjectDirectoryBinding, UpdateProjectInput } from '../domain/workspace.js'
import type { Session, SessionSummary, UpdateSessionInput, Run, RunExecutionConfig, RunStatus, Message } from '../domain/session.js'
import type { ToolResult, ToolInvocationStatus } from '../domain/tool.js'
import type { RunQuestion, QuestionItem, ResolveQuestionInput } from '../domain/question.js'
import type { Approval, ApprovalDecision, AuthorizationDecision } from '../domain/approval.js'
import type { RunEvent, RunCancelRequestedEventData, RunReopenedEventData } from '../domain/event.js'
import type { SkillLoadedEventData } from '../domain/event.js'
import type { SessionKey } from '../domain/session-key.js'
import type { SessionTaskGroup, SessionTaskGroupPage, TaskGroupChangeReason, WriteTaskGroupInput } from '../domain/todo.js'
import type { NotificationAttentionItem, NotificationEventPayload } from '../gateway/notifications.js'

/** 高频状态/归属查询不加载输入正文、结果或模型上下文。 */
export type RunState = Pick<Run, 'id' | 'sessionId' | 'agentId' | 'status' | 'errorReason'>

/** 本地直发的首次受理身份；仅保存摘要，编辑和继续不能更改原请求的重放结果。 */
export interface RunSubmissionReceipt { keyHash: string; requestHash: string }

/** 固定受理摘要的序列化顺序；创建与独立输出原文核验必须使用相同表示。 */
export function serializeRunSubmissionRequest(input: Pick<import('./task-runtime.js').StartRunInput,
  'input' | 'execution' | 'commandSpans' | 'attachmentIds' | 'references' | 'inputRef' | 'planImplementation'>): string {
  return JSON.stringify([input.input, ...(input.commandSpans?.length ? [input.commandSpans] : []), input.attachmentIds ?? [],
    input.references ?? [], input.execution, input.inputRef ?? null, input.planImplementation ?? null])
}

/** 正式消息的轻量提交索引；不包含历史正文或尚未提交的模型参数。 */
export interface SessionMessageIndex {
  latestRecordId: string
  toolNames: readonly string[]
}

/** 稳定 SessionKey 对应的当前会话指针；指针为空时不回退到历史实体。 */
export interface SessionRouteSnapshot {
  sessionKey: SessionKey
  currentSessionId: string | null
  session: Session | null
}

/** 主会话入口使用的原子指针能力；普通 SessionStore 实现可按宿主选择实现。 */
export interface SessionRouteStore {
  getSessionRoute(sessionKey: SessionKey): Promise<SessionRouteSnapshot | null>
  getOrCreateSessionRoute(params: {
    sessionKey: SessionKey
    session: Session
  }): Promise<{ session: Session; created: boolean }>
  resetSessionRoute(params: {
    sessionKey: SessionKey
    expectedSessionId: string
    session: Session
  }): Promise<Session>
}

/** 调用控制、内部执行上下文与同库正文组合的快照，不对应单表字段。 */
export interface ToolInvocationRecord {
  /** 扩展提供方和副作用来自分发时的受信执行配置，而非调用参数或后续配置。 */
  extensionProvider?: import('../extension/runtime.js').ExtensionToolProvider | null
  /** Keiko 内部调用记录主键，用于持久化关联；与模型侧 toolCallId 区分。 */
  id: string
  runId: string
  /** 原始声明事件的精确 SQLite 行 ID，与实际参数引用独立。 */
  eventId: string
  /** 直接父调用内部身份；公开 parentToolCallId 从该关系推导。 */
  parentInvocationId: string | null
  /** 调用时确认的副作用；历史无法确认时为空，不从新配置补造。 */
  effect?: import('../domain/tool.js').ToolEffect | null
  toolCallId: string
  /** 同 Run 的 Code Mode 父调用；顶层调用为空，登记后不可更改。 */
  parentToolCallId?: string | null
  name: string
  /** 首次确认的工具版本；无法确认的历史调用为 null，恢复与状态更新不得覆盖。 */
  toolVersion: string | null
  /** 调用正文通过关联的 tool.started 事件定位，不存入工具执行表。 */
  arguments: string
  status: ToolInvocationStatus
  result?: ToolResult
  createdAt: string
  updatedAt: string
  /** 首次进入分发门禁的时间；只登记意图或等待审批时保持 null。 */
  startedAt?: string | null
  /** 子调用表示自身结果提交；根调用表示结果与全部后代均已收口。 */
  finishedAt?: string | null
  /** MCP 执行身份；内置工具保持 null。 */
  mcpServerId?: string | null
  mcpCredentialVersion?: number | null
  mcpConfigFingerprint?: string | null
  /** 实际进入授权判定后记录的事实。 */
  authorization?: AuthorizationDecision | null
}

/** 对话投影的一次 Run 原始事实；调用方不得将这些记录重新送入执行器。 */
export interface ConversationRunSource {
  run: Run
  /** 此轮 Web 回答的发件回执，同对话页在一个事务内读取。 */
  reply?: import('../domain/session-input.js').WebReplyStatus
  messages: readonly Message[]
  events: readonly RunEvent[]
  tools: readonly ToolInvocationRecord[]
  pendingApproval: Approval | null
}

/** SQLite 读事务捕获的提交水位与消息引用；正文按引用从同一 SQLite 事务读取，编辑会覆盖最后一轮。 */
export interface ConversationReadSnapshot {
  session: Session
  runs: readonly ConversationRunSource[]
  /** 本次读取解析的当前模型窗口；独立于会话级统计，未配置时为 null。 */
  contextWindow: number | null
  activeRunId: string | null
  /** 同一读事务内最新一条公开 Run 事件的记录 ID（无事件时为 "0"）。 */
  latestRecordId?: string
  nextCursor: string | null
  /** 存在更新方向历史页时返回，用于锚点定位页向最新方向翻页。 */
  prevCursor?: string | null
  /** 当前页是否已包含会话最新一轮。 */
  isLatestPage?: boolean
  /** 同一读事务内的待发送状态。 */
  inputQueue: import('../domain/session-input.js').SessionInputSnapshot
  /** 同一读事务内的当前任务组（active 优先，否则最近 paused，否则 null）。 */
  currentTaskGroup: SessionTaskGroup | null
}

/**
 * 持久化执行契约；原子方法保证所在 SQLite 库的控制事实提交。
 * 正式助手正文保存在 SQLite Pi Entry，以事件中的不可变 Entry 引用与控制水位关联。
 */
export interface SessionStore {
  /** 项目资料由全局库持久化；更新和删除须与 Session 引用准入协调，携带 expectedRevision 时执行乐观锁校验。 */
  createProject(project: Project): Promise<Project>
  getProject(id: string): Promise<Project | null>
  listProjects(agentId?: string): Promise<readonly Project[]>
  /**
   * 更新项目资料；传入 expectedRevision 且与当前版本不一致时抛出 RESOURCE_VERSION_CONFLICT。
   * @throws RESOURCE_VERSION_CONFLICT | PROJECT_IN_USE
   */
  updateProject(id: string, input: UpdateProjectInput, expectedRevision?: string): Promise<Project | null>
  /**
   * 删除项目资料及空闲的归属会话，并把仅选用该项目目录的空闲会话改回默认目录。
   * 任一引用该项目的会话仍在执行时抛出 SESSION_BUSY，且不修改项目或会话；不删除用户目录。
   * @throws RESOURCE_VERSION_CONFLICT | SESSION_BUSY
   */
  deleteProject(id: string, expectedRevision?: string): Promise<boolean>

  // --- Session ---
  createSession(session: Session): Promise<Session>
  /**
   * 按稳定 SessionKey 原子获取或创建会话，避免渠道侧 get-then-insert 竞态。
   * `created` 用于让 HTTP 层区分 201（新建）与 200（复用）。
   */
  getOrCreateSessionByKey(params: {
    sessionKey: SessionKey
    session: Session
    /** false 表示调用方省略项目归属，命中已有路由时沿用原归属。 */
    projectSpecified?: boolean
    /** 已校验创建幂等键的 SHA-256 摘要；与最终采用的 Session 同事务绑定。 */
    creationKeyHash?: string
  }): Promise<{ session: Session; created: boolean }>
  /** 同键跨 Agent / 路由查询；清理未结束时拒绝重建，不返回已删除实体。 */
  getSessionByCreationKey(keyHash: string): Promise<Session | null>
  /** 已知归属时只读取指定 Agent；未提供时沿公开 ID 验证全局归属。 */
  getSession(id: string, agentId?: string): Promise<Session | null>
  /** 按稳定 SessionKey 查询当前实体；指针为空不回退历史，本地一次性路由直接查实体。 */
  getSessionByKey(sessionKey: SessionKey): Promise<Session | null>
  /** 按创建时间倒序返回全部 Session；用于与工作目录解耦的新式客户端。 */
  listSessions(projectId?: string): Promise<readonly Session[]>
  /** 单次聚合查询返回全部 Session 及其当前未结束 Run 状态，避免列表与概览流 N+1 查询。 */
  listSessionsWithActiveStatus(projectId?: string): Promise<readonly (Session & { activeRunStatus: RunStatus | null })[]>
  /** 按实体 ID 聚合历史与活动状态；同一路由的历史实体可单独清理。 */
  listSessionSummaries(projectId?: string): Promise<readonly SessionSummary[]>
  /** 校验不可执行状态；到期后由宿主原子冻结，抛出 SESSION_EXPIRED。 */
  assertSessionUsable(sessionId: string, agentId?: string): Promise<void>
  /**
   * 更新会话元数据与偏好，不存在返回 null；权限可运行中切换并原子保存审计，其他执行偏好仍要求空闲。
   * @throws RESOURCE_VERSION_CONFLICT | SESSION_BUSY
   */
  updateSession(id: string, input: UpdateSessionInput, expectedRevision?: string): Promise<Session | null>
  /**
   * 删除没有未结束 Run 的 Session 及其关联记录。
   * @returns Session 存在并删除时返回 true，不存在时返回 false
   * @throws RESOURCE_VERSION_CONFLICT | SESSION_BUSY 当版本冲突或 Session 仍有未结束 Run
   */
  deleteSession(id: string, expectedRevision?: string): Promise<boolean>

  // --- Run ---
  getRunState(id: string): Promise<RunState | null>
  /** 在解析附件前核实直发回执；键相同而请求不同必须报幂等冲突。 */
  findRunSubmission?(sessionId: string, receipt: RunSubmissionReceipt): Promise<Run | null>
  /**
   * 原子检查占用和 MCP 依赖，创建 Run 与事件；普通 Run 同时提交原始用户消息，方案实施只记录目标。
   * Runtime 合并并发；本地直发消息与首次受理摘要同事务提交。
   * @throws WORKSPACE_BUSY 或 MCP_VERSION_CONFLICT
   */
  createRunAtomic(params: {
    run: Run
    submission?: RunSubmissionReceipt
    /** 仅供独立输出人工续聊的最终鉴权，不写入 Run 或回执。 */
    automationFollowupOperatorId?: string
    /** 本次装配值仅用于准入校验与标题任务，不写入 Run。 */
    config: RunExecutionConfig
    /** 普通 Run 必填；方案实施不创建正式用户输入。 */
    userMessage?: Message
    createdEvent: RunEvent
    /** 持久输入开始准备 Run 时捕获的认领版本。 */
    inputRevision?: number
    /** 项目目录准备值，仅用于提交前检查；不写入 Run。 */
    projectDirectory?: ProjectDirectoryBinding
  }): Promise<Run>

  /** 原子重开最后一个本地 Run；编辑覆盖 SQLite 原文 并清除本轮旧执行记录，继续保留已提交事实。 */
  reopenRunAtomic(params: {
    runId: string
    input: import('./task-runtime.js').ReopenRunInput
    attachments?: Run['attachments']
    config: RunExecutionConfig
    projectDirectory?: ProjectDirectoryBinding
  }): Promise<{ run: Run; changed: boolean }>
  /** 当前执行段的显式重开边界；不存在时为首次执行。 */
  getRunReopen(runId: string): Promise<RunEvent<RunReopenedEventData> | null>
  /** 最近一次取消意图事实；首次登记后不再覆盖，用于取消终态与事件时间线。 */
  getRunCancelRequest(runId: string): Promise<RunEvent<RunCancelRequestedEventData> | null>
  getRun(id: string, agentId?: string): Promise<Run | null>
  /** 查询指定 Session 对应会话的活动 Run。 */
  getActiveRunBySession(sessionId: string, agentId?: string): Promise<Run | null>
  listActiveRuns(): Promise<readonly Run[]>

  /**
   * 复核本次资源准入，原子记录执行权限和审计事件；目录及完整配置仅驻留内存，Full 模式同时取代未决 Auto 审批。
   * 终态或已请求取消时返回 false；相同策略重试不重复记录，拒绝与取消决定保持不变。
   */
  persistRunExecutionAtomic(params: {
    runId: string
    config: RunExecutionConfig
    projectDirectory?: ProjectDirectoryBinding
    timestamp: string
  }): Promise<boolean>

  /**
   * 基于预期状态列表原子转换状态并写入事件；完成须携带 run.completed，结果由其投影。
   */
  /**
   * 基于预期状态列表原子转换状态并写入事件；完成须携带 run.completed，结果由其投影。
   * 已记录取消意图的 Run 只接受 cancelled 终态。
   */
  transitionRunStatus(params: {
    runId: string
    fromStatuses: readonly RunStatus[]
    toStatus: RunStatus
    patch?: Partial<Pick<Run, 'errorReason'>>
    event?: RunEvent
    /** 终态/取消转换需要暂停关联任务组时的原因覆写（如启动恢复传 restarted）。 */
    taskGroupPauseReason?: Extract<TaskGroupChangeReason, 'run_ended' | 'stopped' | 'failed' | 'restarted'>
  }): Promise<boolean>

  // --- Message ---
  /** 在读事务捕获 Run、提交引用和展示水位；正文按引用读取，不暴露未提交 Entry。 */
  getConversationSnapshot(
    sessionId: string,
    before?: string,
    limit?: number,
    options?: { after?: string; anchorRunId?: string },
  ): Promise<ConversationReadSnapshot | null>
  /** 按正式提交行 ID 升序分页；省略 afterId 或传 "0" 从首条开始。 */
  getMessagesBySession(sessionId: string, afterId?: string, limit?: number): Promise<readonly Message[]>
  /** 执行恢复只读取所属 Run 的正式消息，不装载其他轮次正文。 */
  getMessagesByRun(runId: string): Promise<readonly Message[]>
  /** 工具名映射与压缩水位只依赖统一正式提交元数据，不扫描完整正文。 */
  getSessionMessageIndex(sessionId: string): Promise<SessionMessageIndex>
  /** 正文、引用与提交事件同事务保存；模型回答必须显式要求完整原生 Pi Entry。 */
  saveMessageAtomic(message: Message, event?: RunEvent, options?: { requireNative: boolean }): Promise<void>

  // --- Tool Invocation & Checkpoint ---
  /**
   * 首次意图、参数正文及唯一 tool.started 同事务提交；可选事件只接受开始或授权事件。
   * 同一 runId + toolCallId 的工具名称和完整参数必须保持一致，变化时返回 TOOL_CALL_CONFLICT；审批复用依赖该身份约束。
   */
  recordToolInvocation(record: {
    runId: string
    toolCallId: string
    /** 首次登记子调用时必填；后续状态更新省略时保留原归属。 */
    parentToolCallId?: string | null
    name: string
    /** 首次解析工具时补齐版本；省略或后续配置变化均不能覆盖已固定的值。 */
    toolVersion?: string | null
    /** 受信工具定义的副作用，保存在调用关联的内部上下文。 */
    effect?: import('../domain/tool.js').ToolEffect | null
    arguments: string
    status: 'pending' | 'waiting_approval' | 'waiting_input' | 'running'
    /** 当前执行器确认的扩展身份与副作用；作为调用事实保留，不能从后续配置推断。 */
    extensionProvider?: import('../extension/runtime.js').ExtensionToolProvider | null
    mcpServerId?: string | null
    mcpCredentialVersion?: number | null
    mcpConfigFingerprint?: string | null
    authorization?: AuthorizationDecision | null
  }, event?: RunEvent): Promise<void>

  /** 完整结果、结果引用、消息提交身份和事件在同一事务提交；子调用不进入主对话。返回最终实际落库的结果。 */
  saveToolResultAtomic(params: {
    runId: string
    toolCallId: string
    result: ToolResult
    toolMessage?: Message
    event: RunEvent
    /** MCP 暂存文件进入事务前复核调用的取消信号；不写入记录。 */
    fileCommitSignal?: AbortSignal
    /** todowrite 成功执行时的任务组写入意向；由存储层在同一 SQLite 写事务内校验并提交。 */
    taskGroupWrite?: WriteTaskGroupInput
  }): Promise<ToolResult>

  // --- Session Task Groups ---
  /** 读取当前会话优先任务组（active 优先，否则最近 paused，否则 null）。 */
  getCurrentTaskGroup(sessionId: string): Promise<SessionTaskGroup | null>
  /** 按业务 groupId 读取指定会话的完整任务组；不存在返回 null。 */
  getTaskGroup(sessionId: string, groupId: string): Promise<SessionTaskGroup | null>
  /** 按更新时间倒序分页读取会话任务组摘要；游标水位失效抛出 TASK_GROUP_CURSOR_INVALID。 */
  listTaskGroups(sessionId: string, cursor?: string): Promise<SessionTaskGroupPage>

  getToolInvocation(runId: string, toolCallId: string): Promise<ToolInvocationRecord | null>
  /** 可按 Run 事件边界仅返回本执行段登记的工具；省略时返回全部事实。 */
  listToolInvocationsByRun(runId: string, afterEventSeq?: number): Promise<readonly ToolInvocationRecord[]>

  /** 原子创建/复用本地提问、等待状态和事件；保留原调用身份，不设置人工答复期限。 */
  createQuestionAtomic(input: { runId: string; toolCallId: string; questions: readonly QuestionItem[] }): Promise<RunQuestion>
  /** 问题 ID 必须携带原 Run 定位，不存在返回 null。 */
  getQuestion(runId: string, questionId: string): Promise<RunQuestion | null>
  getQuestionByToolCall(runId: string, toolCallId: string): Promise<RunQuestion | null>
  getPendingQuestionByRun(runId: string): Promise<RunQuestion | null>
  /** 同答案重试幂等，不同答案或取消后的迟到提交抛 QUESTION_CONFLICT。 */
  resolveQuestionAtomic(runId: string, questionId: string, input: ResolveQuestionInput): Promise<RunQuestion>

  // --- Approval ---
  createApprovalAtomic(approval: Approval, event: RunEvent): Promise<void>
  getApproval(id: string): Promise<Approval | null>
  getApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null>
  getPendingApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null>
  getPendingApprovalByRun(runId: string, agentId?: string): Promise<Approval | null>
  listApprovalsByRun(runId: string): Promise<readonly Approval[]>
  /** 当前模式重新变为 Auto 时恢复被 Full 取代的原审批；保留身份、参数和原有效期。 */
  restoreSupersededApprovalAtomic(approvalId: string, timestamp: string): Promise<Approval | null>
  /** 到达截止时间后原子地把 pending 审批收口为 expired；其他状态保持不变。 */
  expireApprovalAtomic(approvalId: string, expiredAt: string): Promise<Approval | null>
  /**
   * 在 Run 取消前原子收口其全部 pending 审批，阻止迟到批准继续执行工具。
   * @returns 本次实际从 pending 转为 cancelled 的审批记录
   */
  cancelPendingApprovalsAtomic(runId: string, resolvedAt: string): Promise<readonly Approval[]>
  /** 外部回调可传入事务内准入复核；回调已失效时返回 null。 */
  resolveApprovalAtomic(params: {
    approvalId: string
    decision: ApprovalDecision
    resolvedAt: string
    event: RunEvent
    isCurrent?: () => boolean
  }): Promise<Approval | null>

  // --- Events (SSE 续读与持久化) ---
  appendEvent(event: RunEvent): Promise<void>
  /** 同 Run 的有界流式事件批次；序号仅在事务成功后对订阅者可见。 */
  appendEvents(events: readonly RunEvent[]): Promise<void>
  /** 唤醒仅提示重新补读已提交事件；调用方负责注销，不把通知作为事实。 */
  subscribeEvents(agentId: string, listener: () => void): () => void
  /** 按会话范围订阅已提交事件唤醒；不携带正文，调用方须重新读取持久化事实。 */
  subscribeSessionEvents(
    agentId: string,
    sessionId: string,
    listener: (notice?: { deltasOnly?: boolean }) => void,
  ): () => void
  /** 订阅跨所有 Agent 的会话概览与活跃状态变更唤醒（屏蔽高频流式 delta）。 */
  subscribeOverviewChanges(listener: (agentId?: string) => void): () => void
  /** 聚合所有 Agent 当前处于待审批、待回答或中断状态的待处理提醒清单。 */
  listNotificationAttentionItems?(): Promise<readonly NotificationAttentionItem[]>
  /** 订阅事务提交后发布的实时离散通知事件（审批、提问、完成、失败、显式中断）。 */
  subscribeNotificationEvents?(listener: (event: NotificationEventPayload) => void): () => void
  /** 原子追加一次 Skill 加载事实；终态、取消或同 Bundle 重复加载时返回 false。 */
  appendSkillLoadedOnce(runId: string, data: SkillLoadedEventData, timestamp: string): Promise<boolean>
  getEvents(runId: string, afterSeq?: number, limit?: number, agentId?: string): Promise<readonly RunEvent[]>
  /** 按会话内单调记录 ID 升序分页读取公开 Run 事件，供跨 Run 持续订阅续读。 */
  getSessionEvents(sessionId: string, afterId?: string, limit?: number, agentId?: string): Promise<readonly (RunEvent & { recordId: string })[]>
  /** 读取会话最新一条公开 Run 事件的精确记录 ID；无事件时返回 "0"。 */
  getLatestSessionRecordId(sessionId: string, agentId?: string): Promise<string>
  getLastEventSeq(runId: string): Promise<number>
  /** 读取自动化首次 running 的绝对截止时间（毫秒）；没有实际启动事件时返回 null。 */
  getAutomationRunDeadline?(runId: string, agentId: string): Promise<number | null>
  /** 读取最近宿主观察提示用于恢复 Link；缺失返回 undefined，不访问观察库。 */
  getRunObservation(runId: string): Promise<import('../domain/trace.js').TelemetryContext | undefined>
}
