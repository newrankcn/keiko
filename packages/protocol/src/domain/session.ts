import { isThinkingLevel } from './model.js'
import { classifyInput } from './command.js'
import type { AccessMode, AgentConfig, AgentLimits } from './agent.js'
import { isAutomationOrigin, type AutomationOrigin } from './automation.js'
import type { ToolCall } from './tool.js'
import { isWebInputOrigin, type WebInputOrigin } from './session-input.js'
import {
  buildChannelRuntimeKey,
  buildChannelSessionKey,
  parseSessionKey,
  type SessionKey,
} from './session-key.js'
import type { McpRunSnapshot } from './mcp.js'
import type { SkillCatalogSnapshot } from './skill.js'
import type { PlanImplementationTarget, SessionMode } from './planning.js'
import type {
  ChannelInboundRecord,
  ChannelPeer,
  DmScope,
  SessionHistoryCleanupSettings,
} from './channel.js'

/**
 * 从会话、持久输入或真实入站关联派生执行来源；渠道会话可由 Web 另起一轮。
 */
export type RunExecutionSnapshot =
  | {
      version: 1
      runtimeKey: string
      baseSessionKey: SessionKey
      origin: { kind: 'local' } | WebInputOrigin | AutomationOrigin
    }
  | {
      version: 1
      runtimeKey: string
      baseSessionKey: SessionKey
      /** 渠道私信必填；群组和频道省略。 */
      dmScope?: DmScope
      origin: {
        kind: 'channel'
        channelType: string
        accountId: string
        peer: ChannelPeer
        senderId: string
        inboundMessageId: string
      }
    }

/**
 * 校验执行来源快照的结构边界；不验证宿主持久化入站事实的存在性。
 * @throws INVALID_ARGUMENTS 快照缺失、版本未知或动态字段为空时。
 */
export function assertRunExecutionSnapshot(execution: RunExecutionSnapshot): void {
  if (
    !execution || execution.version !== 1 || !isStableRuntimeKey(execution.runtimeKey) ||
    !execution.origin || typeof execution.origin !== 'object'
  ) {
    throw invalidExecution('Run execution snapshot is invalid')
  }
  let baseParts: ReturnType<typeof parseSessionKey>
  try {
    baseParts = parseSessionKey(execution.baseSessionKey)
  } catch {
    throw invalidExecution('Run execution baseSessionKey is invalid')
  }
  if (execution.origin.kind === 'local') {
    if (
      execution.runtimeKey !== execution.baseSessionKey ||
      ('dmScope' in execution && execution.dmScope !== undefined) ||
      (baseParts.kind !== 'local' && baseParts.kind !== 'automation')
    ) {
      throw invalidExecution('Local execution source or runtime identity is invalid')
    }
    return
  }
  if (execution.origin.kind === 'web') {
    if (!isWebInputOrigin(execution.origin) || baseParts.kind === 'local' || baseParts.kind === 'automation' ||
        execution.runtimeKey !== execution.baseSessionKey ||
        ('dmScope' in execution && execution.dmScope !== undefined)) throw invalidExecution('Invalid Web input origin')
    return
  }
  if (execution.origin.kind === 'automation') {
    if (!isAutomationOrigin(execution.origin) || baseParts.kind !== 'automation' ||
        execution.runtimeKey !== execution.baseSessionKey ||
        ('dmScope' in execution && execution.dmScope !== undefined) ||
        (baseParts.routeId !== execution.origin.automationId && baseParts.routeId !== execution.origin.triggerId)) {
      throw invalidExecution('Invalid automation execution origin')
    }
    return
  }
  if (execution.origin.kind !== 'channel') {
    throw invalidExecution('Run execution origin is invalid')
  }
  const channelExecution = execution as Extract<RunExecutionSnapshot, { origin: { kind: 'channel' } }>
  if (
    !isStableRuntimeKey(channelExecution.origin.channelType) ||
    !isStableRuntimeKey(channelExecution.origin.accountId) ||
    !isStableRuntimeKey(channelExecution.origin.senderId) ||
    !isStableRuntimeKey(channelExecution.origin.inboundMessageId) ||
    !isPeerKind(channelExecution.origin.peer?.kind) ||
    !isStableRuntimeKey(channelExecution.origin.peer?.id) ||
    (channelExecution.origin.peer.kind === 'direct' && !isDmScope(channelExecution.dmScope)) ||
    (channelExecution.origin.peer.kind !== 'direct' && channelExecution.dmScope !== undefined)
  ) {
    throw invalidExecution('Channel execution origin is invalid')
  }
  try {
    const expectedRuntimeKey = buildChannelRuntimeKey({
      agentId: baseParts.agentId,
      channel: channelExecution.origin.channelType,
      accountId: channelExecution.origin.accountId,
      peer: channelExecution.origin.peer,
    })
    if (execution.runtimeKey !== expectedRuntimeKey) throw new Error()
    const expectedBaseSessionKey = buildChannelSessionKey({
      agentId: baseParts.agentId,
      channel: channelExecution.origin.channelType,
      accountId: channelExecution.origin.accountId,
      peer: channelExecution.origin.peer,
      dmScope: channelExecution.dmScope ?? 'main',
    })
    if (expectedBaseSessionKey !== execution.baseSessionKey) throw new Error()
  } catch {
    throw invalidExecution('Channel execution runtimeKey is invalid')
  }
}

/**
 * 校验执行快照与实体 Session 的不可变归属关系。
 * @throws INVALID_ARGUMENTS 来源 Agent、基础键或来源形态不匹配时。
 */
export function assertRunExecutionSessionBinding(
  execution: RunExecutionSnapshot,
  session: Session,
): void {
  assertRunExecutionSnapshot(execution)
  try {
    const sessionParts = parseSessionKey(session.sessionKey)
    const baseParts = parseSessionKey(execution.baseSessionKey)
    if (
      session.agentId !== sessionParts.agentId ||
      session.agentId !== baseParts.agentId ||
      session.sessionKey !== execution.baseSessionKey ||
      (execution.origin.kind === 'automation' && sessionParts.kind !== 'automation') ||
      ((execution.origin.kind === 'web' || execution.origin.kind === 'channel') &&
        (sessionParts.kind === 'local' || sessionParts.kind === 'automation'))
    ) {
      throw new Error()
    }
  } catch {
    throw invalidExecution('Run execution does not match its Session binding')
  }
}

/** 独立自动化输出的直发原文只接受普通文字，不解析聊天控制命令或技能指令。 */
export function isAutomationFollowupText(input: string): boolean {
  const { plan, control, skills, invalidSkill } = classifyInput(input)
  return Boolean(input.trim()) && !plan && !control && skills.length === 0 && !invalidSkill
}

/** 判断渠道执行快照是否与持久化入站事实逐字段一致。 */
export function matchesChannelExecutionSnapshot(
  execution: RunExecutionSnapshot,
  record: ChannelInboundRecord,
): boolean {
  try {
    assertRunExecutionSnapshot(execution)
    if (execution.origin.kind !== 'channel') return false
    const channelExecution = execution as Extract<RunExecutionSnapshot, { origin: { kind: 'channel' } }>
    return record.id === channelExecution.origin.inboundMessageId &&
      record.channelType === channelExecution.origin.channelType &&
      record.accountId === channelExecution.origin.accountId &&
      record.peer.kind === channelExecution.origin.peer.kind &&
      record.peer.id === channelExecution.origin.peer.id &&
      record.senderId === channelExecution.origin.senderId &&
      record.baseSessionKey === channelExecution.baseSessionKey &&
      record.runtimeKey === channelExecution.runtimeKey &&
      record.dmScope === (channelExecution.dmScope ?? null)
  } catch {
    return false
  }
}

function isStableRuntimeKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value)
}

function isDmScope(value: unknown): value is DmScope {
  return value === 'main' ||
    value === 'per-channel-peer' || value === 'per-account-channel-peer'
}

function isPeerKind(value: unknown): value is ChannelPeer['kind'] {
  return value === 'direct' || value === 'group' || value === 'channel'
}

function invalidExecution(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

/** 会话业务生命周期；删除进度由独立任务管理，只有归档历史参与自动清退。 */
export type SessionStatus = 'active' | 'archived'

/**
 * Session 实体契约
 */
export interface Session {
  /** Session 唯一标识 */
  id: string
  /** 逻辑路由的稳定键；同一路由的当前与历史会话实体共享此值。 */
  sessionKey: SessionKey
  /** 绑定的 Agent 标识（不可变） */
  agentId: string
  /** 会话创建时从 Agent 继承并固化的执行模式（不可变）；旧数据缺省投影为 host。 */
  executionMode?: import('./sandbox.js').AgentExecutionMode
  /** 普通本地会话的固定项目归属；主会话、渠道会话和沙盒会话为 null。 */
  projectId: string | null
  /** 会话显式选择的目录路径；null 或缺失时依次继承所属项目、Agent 默认目录，仅影响后续执行。 */
  workDirectory?: string | null
  /** 会话模型覆盖；null 或缺失时继承当前 Agent。 */
  modelId?: string | null
  /** 会话思考等级；null 或缺失时继承当前模型默认值。 */
  thinkingLevel?: import('./model.js').ThinkingLevel | null
  /** 持续的工作模式，由创建入口明确初始化。 */
  mode: SessionMode
  /** 会话权限偏好；null 或缺失时继承 Agent，显式切换实时作用于当前执行尚未准入的工具。 */
  permissionMode?: AccessMode | null
  /** 会话显示标题；未命名或未设置时为 null。 */
  title?: string | null
  /** 创建时间（ISO 8601） */
  createdAt: string
  /** 由宿主管理的生命周期；执行中、待审批等状态属于 Run。 */
  status: SessionStatus
  /** 宿主按当前启动策略投影的预计清理时间，不作为持久化输入。 */
  expiresAt?: string | null
  /** 宿主按入站记录投影的只读实际渠道标识（如 wecom、mixed），不作为持久化写入字段。 */
  channel?: string | null
  /** 持久化乐观锁修订令牌（不透明字符串，回传至 If-Match）；新建入参可省略。 */
  revision?: string
}

/** 只更新明确提交的字段；权限可运行中修改，模型、等级、目录与工作模式仍要求空闲。 */
export interface UpdateSessionInput {
  /** 会话模型覆盖；null 清除覆盖，省略保留现值；修改模型未提交等级时清除旧等级。 */
  modelId?: string | null
  /** 会话思考等级；null 继承当前模型默认值，省略保留现值。 */
  thinkingLevel?: import('./model.js').ThinkingLevel | null
  title?: string | null
  /** 后续本地执行的目录路径；null 继承所属项目或 Agent，省略保留；渠道不能覆盖。 */
  workDirectory?: string | null
  mode?: SessionMode
  /** null 清除会话覆盖并应用当前 Agent 默认权限；保存成功后尚未准入的工具立即生效。 */
  permissionMode?: AccessMode | null
}

/**
 * 规范化会话标题：折叠换行与连续空白并截断至最大长度，空内容返回 null。
 * @param raw 原始标题或首条用户消息文本
 * @param maxLength 最大 Unicode 码点数（默认 80），避免截断代理对
 */
export function normalizeSessionTitle(raw: string | null | undefined, maxLength = 80): string | null {
  if (typeof raw !== 'string') return null
  const compact = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!compact) return null
  const characters = Array.from(compact)
  return characters.length > maxLength ? characters.slice(0, maxLength).join('').trim() : compact
}

/**
 * Run 生命周期状态
 */
export type RunStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'interrupted'
  /** 已记录取消意图，正在等待工具与模型收口；只允许迁移到 cancelled。 */
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'

/** 可登记取消意图的状态；进入 cancelling 后只允许收口为 cancelled。 */
export const RUN_CANCELLABLE_STATUSES = [
  'pending',
  'running',
  'waiting_approval',
  'waiting_input',
  'interrupted',
] as const satisfies readonly RunStatus[]

/** Session 列表的只读活动摘要；历史实体仍按 ID 唯一定位。 */
export interface SessionSummary extends Session {
  expiresAt: string | null
  channel: string | null
  dmScope: DmScope | null
  /** 当前会话模型覆盖；实际历史模型仍以模型调用记录为准。 */
  modelId: string | null
  messageCount: number
  updatedAt: string
  /** 当前未结束 Run 的活动状态；无活跃任务时为 null。 */
  activeRunStatus: RunStatus | null
  isCurrent: boolean
}

/** 仅归档历史按创建时间计算到期；已有删除请求时，到期投影不晚于请求时间，策略变更不能撤销清退。 */
export function getSessionExpiresAt(session: Pick<Session, 'status' | 'createdAt'>,
  settings: SessionHistoryCleanupSettings, deletionRequestedAt?: string): string | null {
  if (session.status === 'active' || (!settings.enabled && !deletionRequestedAt)) return null
  return new Date(Math.min(8.64e15,
    Date.parse(session.createdAt) + settings.retentionDays * 86_400_000,
    deletionRequestedAt ? Date.parse(deletionRequestedAt) : Infinity)).toISOString()
}

/** 会话偏好优先于 Agent 默认值；只解析模式，不改写已有 Run 的授权事实。 */
export function resolveSessionPermissionMode(session: Pick<Session, 'permissionMode'>,
  agent: Pick<AgentConfig, 'accessMode'>): AccessMode {
  return session.permissionMode ?? agent.accessMode ?? 'auto'
}

/** 取消意图的稳定原因；自动清退不能伪装为用户取消。 */
export type RunCancelReason = 'USER_CANCELLED' | 'SESSION_EXPIRED'

/** 从持久化取消意图恢复用户取消或会话到期原因。 */
export function getRunCancelReason(run: Pick<Run, 'errorReason'>): RunCancelReason {
  return run.errorReason === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'USER_CANCELLED'
}

/**
 * 判断 Run 是否为终态
 */
export function isRunTerminalStatus(status: RunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/**
 * 判断 Run 是否已记录取消意图但尚未收口；此阶段拒绝一切新的控制面写入。
 */
export function isRunCancelPending(run: Pick<Run, 'status'>): boolean {
  return run.status === 'cancelling'
}

/** Run 操作的即时状态快照，不等待后台执行结束。 */
export interface RunHandle {
  runId: string
  sessionId: string
  status: RunStatus
}

/** 当前生效的访问策略；接管及会话实时切换记录变更事件，不改写已准入调用的授权事实。 */
export interface RunAccessPolicy {
  version: 1
  mode: AccessMode
  rulesVersion: string
}

/** 每次新建或恢复执行时从当前依赖装配的内存配置；不持久化，不用于历史配置重放。 */
export interface RunExecutionConfig {
  agentId: string
  /** 本次执行的不可变执行模式；由 Session 固化决定。 */
  executionMode?: import('./sandbox.js').AgentExecutionMode
  /** 本次执行生效的 Agent 工具能力组。 */
  toolCapabilities?: import('./sandbox.js').ResolvedAgentToolCapabilities
  modelId: string
  thinkingLevel?: import('./model.js').ThinkingLevel
  /** 装配期间校验供应商身份，不作为跨执行恢复条件。 */
  modelConfigFingerprint: string
  /** 本次执行的显式上下文上限；省略时不限制，也不自动压缩。 */
  contextWindow?: number
  /** 宿主在本次执行中装配的固定规则、档案及上下文，不是 Agent 可配置字段。 */
  systemPrompt: string
  sessionMode?: SessionMode
  contextDocuments?: import('./memory.js').AgentContextSnapshot
  accessPolicy: RunAccessPolicy
  workingDirectory: import('./workspace.js').WorkingDirectorySnapshot
  resourceAccess: import('./workspace.js').ResourceAccessSnapshot
  toolVersions: Readonly<Record<string, string>>
  /** 仅本次执行使用，历史未完成调用禁止重新绑定到新代际。 */
  extensionTools?: readonly import('../extension/runtime.js').ExtensionToolSnapshot[]
  codemode?: { version: 1; toolVersion: string }
  mcp?: McpRunSnapshot
  skills?: SkillCatalogSnapshot
  execution: RunExecutionSnapshot
  limits: AgentLimits
}

/**
 * Run 实体契约
 */
export interface Run {
  /** Run 唯一标识 */
  id: string
  /** 所属 Session 标识 */
  sessionId: string
  /** 当前状态 */
  status: RunStatus
  /** 从 SQLite 输入引用投影的原始提交，不对应 runs 表字段；方案实施时为空。 */
  input: string
  /** 方案卡片发起的目标，从创建事件投影，不对应正式用户消息。 */
  planImplementation?: PlanImplementationTarget
  /** 从原始输入记录投影的有序附件元数据，不对应 runs 表字段；无附件时可省略。 */
  attachments?: readonly import('./attachment.js').ChatAttachment[]
  /** 从原始输入 JSON 投影的有序引用快照，不对应 runs 表字段。 */
  references?: readonly import('./content-reference.js').ContentReference[]
  /** 用户确认的命令在原文中的位置。 */
  commandSpans?: readonly import('./command.js').CommandSpan[]
  /** 从所属 Session 投影的固定 Agent 归属。 */
  agentId: string
  /** 从 Session 与渠道入站关联派生的来源；Run 表不保存副本。 */
  execution: RunExecutionSnapshot
  /** 最近一次接管执行时记录的访问策略，仅用于审计和审批状态判断。 */
  effectiveAccessPolicy?: RunAccessPolicy
  /** 从普通请求登记事件的最大 turn 派生；含失败和中断，压缩不计，编辑清除事件后归零。 */
  modelTurns: number
  /** 创建时间（ISO 8601） */
  createdAt: string
  /** 更新时间（ISO 8601） */
  updatedAt: string
  /** 完成事件投影的最终回答；仅 completed 状态可见，不对应 runs 表字段。 */
  result: string | null
  /** 失败或异常终止的原因码与描述（如 MODEL_TIMEOUT、TOOL_OUTCOME_UNKNOWN） */
  errorReason: string | null
  /** 失败事件中的错误详情；凭据脱敏并由持久化事件投影，未取得详情时省略。 */
  errorDetails?: string
}

/**
 * 消息角色
 */
export type MessageRole = 'user' | 'assistant' | 'tool'

/** 由提交引用与同库正文或原始执行检查点组合得到的正式消息。 */
export interface Message {
  /** 消息唯一标识 */
  id: string
  /** 所属 Session 标识 */
  sessionId: string
  /** 产生的 Run 标识 */
  runId: string
  /** 正式提交记录的精确十进制 ID；仅提交前的临时消息使用 "0"。 */
  recordId: string
  /** 角色 */
  role: MessageRole
  /** 消息文本正文 */
  content: string
  /** 用户显式提交的附件，正文不包含 Base64 或本地路径。 */
  attachments?: readonly import('./attachment.js').ChatAttachment[]
  /** 用户显式提交的引用资料，与正文及其授权语义分开保存。 */
  references?: readonly import('./content-reference.js').ContentReference[]
  /** 用户确认的命令在原文中的位置。 */
  commandSpans?: readonly import('./command.js').CommandSpan[]
  /** assistant 角色发起的工具调用清单（若有） */
  toolCalls?: readonly ToolCall[]
  /** tool 角色对应的 toolCallId */
  toolCallId?: string
  /** 创建时间（ISO 8601） */
  createdAt: string
}

/** 消息的提交位置；用户及助手正文在 SQLite Pi Entry，工具正文可复用工具结果检查点。 */
export interface MessageCommit {
  messageId: string
  role: Message['role']
  createdAt: string
  sourceRef?: string
  toolCallId?: string
  /** 供应商别名仅在展示时还原；参数仍从原 Entry 或工具检查点读取。 */
  toolNames?: Record<string, string>
}

/** Pi 上下文压缩完成后投影到 SSE 的观察数据。 */
export interface ContextCompactionEventData {
  /** 压缩发生时已提交的最后一条 Session 消息记录 ID。 */
  throughRecordId: string
  summary: string
  /** 本次 Pi 压缩事件标识。 */
  modelAttemptId: string
  /** Pi 返回的压缩前后 Token 估算。 */
  estimatedTokensBefore: number
  estimatedTokensAfter: number
}

/** Pi 上下文压缩未完成时投影到 SSE 的结束数据。 */
export interface ContextCompactionFailedEventData {
  /** 与 context.compacting 对应的压缩尝试标识。 */
  modelAttemptId: string
  /** 稳定错误码；具体 Run 终态仍以 Run 事件为准。 */
  errorCode: string
  /** 是否因取消或超时信号中止。 */
  aborted: boolean
}

/**
 * 保留期内会话模型观察的上下文统计；切换模型或新请求缺少计量时沿用最近有效样本。
 * 缓存率按输入计量完整的已结束 Span 累计，不受历史分页影响，允许随观察清理而减少。
 */
export interface ConversationContextUsage {
  /** 最近成功操作的有效用量或压缩估算，无可用样本时为 null。 */
  contextTokens: number | null
  /** 本地配置的上下文上限；未设置或模型不可用时为 null，不回退默认窗口。 */
  contextWindow: number | null
  measurement: 'usage' | 'estimate' | null
  inputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  /** 已采集且输入、缓存计量完整的请求输入总和（含缓存）；无有效样本时为 null。 */
  totalInputTokens: number | null
  /** 与 totalInputTokens 使用同一批请求样本；无有效样本时为 null。 */
  totalCacheReadTokens: number | null
  /** 实际采集且仍保留的已结束请求数，含重试和压缩，不代表执行轮数。 */
  modelCalls: number
}

/** 解析明确提交的会话执行偏好；null 清除覆盖，省略保留原值。模型可用性在执行装配时校验。 */
export function parseSessionExecutionSettings(input: {
  modelId?: unknown; thinkingLevel?: unknown; workDirectory?: unknown
}): Pick<UpdateSessionInput, 'modelId' | 'thinkingLevel' | 'workDirectory'> {
  if (input.modelId != null && (typeof input.modelId !== 'string' || !input.modelId.trim() || input.modelId.trim() !== input.modelId)) {
    throw invalidExecution('Invalid Session modelId')
  }
  if (input.thinkingLevel != null && !isThinkingLevel(input.thinkingLevel)) {
    throw invalidExecution('Invalid Session thinkingLevel')
  }
  if (input.workDirectory != null && (typeof input.workDirectory !== 'string' || !input.workDirectory.trim() ||
      input.workDirectory.trim() !== input.workDirectory || input.workDirectory.length > 4096 || input.workDirectory.includes('\0'))) {
    throw invalidExecution('Invalid Session workDirectory')
  }
  return {
    ...(input.modelId !== undefined ? { modelId: input.modelId as string | null } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel as import('./model.js').ThinkingLevel | null } : {}),
    ...(input.workDirectory !== undefined ? { workDirectory: input.workDirectory as string | null } : {}),
  }
}
