import type { TelemetryContext } from './trace.js'
import type {
  MessageCommit,
  ContextCompactionEventData,
  ContextCompactionFailedEventData,
  RunStatus,
  RunAccessPolicy,
} from './session.js'
import type { ApprovalDecision } from './approval.js'
import type { RunQuestion } from './question.js'
import type { PlanImplementationTarget } from './planning.js'
import type { AutomationTriggerSource } from './automation.js'
import type { SessionTaskGroup, TaskGroupChangeReason } from './todo.js'

/**
 * Run 事件类型枚举
 */
export const RUN_EVENT_TYPES = [
  'run.created',
  'run.reopened',
  'run.status_changed',
  'run.cancel_requested',
  'run.access_policy_changed',
  'model.reasoning_delta',
  'model.text_delta',
  'model.output_discarded',
  'model.retry',
  'model.request_started',
  'model.request_finished',
  'context.compacting',
  'context.compacted',
  'context.compaction_failed',
  'message.committed',
  'tool.started',
  'tool.authorization',
  'tool.finished',
  'task_group.updated',
  'skill.loaded',
  'approval.requested',
  'approval.resolved',
  'approval.superseded',
  'question.requested',
  'question.resolved',
  'run.completed',
  'run.failed',
  'run.cancelled',
] as const

export type RunEventType = typeof RUN_EVENT_TYPES[number]

/**
 * run.created 事件载荷
 */
export interface RunCreatedEventData {
  /** 已消费本地输入的内部记录引用，不能由普通 HTTP 客户端指定。 */
  inputRef?: string
  /** 用户原始提交在 SQLite 中的正文引用；编辑覆盖原文，继续沿用原引用。 */
  inputSourceRef?: string
  /** 方案实施没有正式用户输入，与两个输入引用互斥。 */
  planImplementation?: PlanImplementationTarget
  /** 仅由宿主为自动化 Run 写入的可信来源事实；不接受普通 HTTP 客户端注入。 */
  automation?: {
    automationId: string
    triggerId: string
    source: AutomationTriggerSource
  }
  /** 仅作为恢复观察关联，不参与恢复执行决策。 */
  observation?: TelemetryContext
  runId: string
  sessionId: string
}

/** 显式重开同一 Run 的边界；编辑丢弃旧回答，继续保留已提交内容。 */
export interface RunReopenedEventData {
  kind: 'edit' | 'continue'
  idempotencyKey: string
}

/**
 * run.status_changed 事件载荷
 */
export interface RunStatusChangedEventData {
  /** 暂停或执行分段的观察关联提示。 */
  observation?: TelemetryContext
  /** 自动化首次进入 running 时固定的绝对截止时间，恢复不重置。 */
  automationDeadlineAt?: string
  from: RunStatus
  to: RunStatus
  approvalId?: string
  questionId?: string
}

/** 接管及运行期权限切换的持久事实；首次记录时 from 为 null，to 为当前生效策略。 */
export interface RunAccessPolicyChangedEventData {
  from: RunAccessPolicy | null
  to: RunAccessPolicy
}

/** Full access 取代未决 Auto 审批；不表示用户批准，也不能覆盖拒绝或取消。 */
export interface ApprovalSupersededEventData {
  approvalId: string
  reason: 'access_mode_full'
}

/**
 * model.text_delta 事件载荷
 */
export interface ModelTextDeltaEventData {
  delta: string
}

/** model.reasoning_delta 事件载荷；仅保存模型供应商实际返回的可见推理内容。 */
export interface ModelReasoningDeltaEventData {
  delta: string
}

/**
 * model.output_discarded 事件载荷
 */
export interface ModelOutputDiscardedEventData {
  reason?: string
  /** 失败响应已保存的可见正文；仅供展示与显式接续，不代表完整模型消息或工具调用。 */
  partialText?: string
}

/** Pi 重试过程的白名单观察，不携带供应商错误原文。 */
export interface ModelRetryEventData {
  phase: 'auto_retry_start' | 'auto_retry_end' | 'summarization_retry_scheduled' | 'summarization_retry_attempt_start' | 'summarization_retry_finished'
  attempt?: number
  maxAttempts?: number
  delayMs?: number
  success?: boolean
}

/** 实际普通模型流调用开始的观察；不表示模型响应已提交。 */
export interface ModelRequestStartedEventData {
  modelAttemptId: string
  turn: number
}

/** 模型真实流调用的单调时钟耗时；未收到有效增量时首段和生成耗时均为 null。 */
export interface ModelRequestTiming {
  requestDurationMs: number
  firstTokenMs: number | null
  generationDurationMs: number | null
}

/** 单次模型请求结束的观察数据，不表示 Run 终态，也不携带模型正文或工具参数。 */
export interface ModelRequestFinishedEventData extends ModelRequestTiming {
  /** Orca 返回的非敏感调用号，用于与积分账单核对。 */
  orcaRequestId?: string
  modelAttemptId: string
  turn: number
  finishReason: string
  errorCode: string | null
  outputTokens: number | null
}

/**
 * message.committed 事件载荷
 */
export interface MessageCommittedEventData {
  /** 实际进入当前执行段的引导输入。 */
  inputRef?: string
  messageId?: string
  messageCommit?: MessageCommit
  /** 读取时从已提交正文投影，供客户端直接校准消息；事件落库不复制这份正文。 */
  message?: import('./session.js').Message
}

/**
 * tool.started 事件载荷
 */
export interface ToolStartedEventData {
  toolCallId: string
  /** 嵌套工具所属的 Code Mode 调用；顶层调用省略。 */
  parentToolCallId?: string
  name: string
  arguments?: unknown
  /** SQLite 只保存同库完整 Entry 引用；对外事件读取时再投影 arguments。 */
  inputSourceRef?: string
}

/** tool.authorization 事件载荷；用于展示最终授权来源和原因。 */
export interface ToolAuthorizationEventData {
  toolCallId: string
  parentToolCallId?: string
  toolName: string
  mode: 'auto' | 'full'
  action: 'allow' | 'ask' | 'deny'
  source: 'auto_mode' | 'full_mode' | 'tool_policy' | 'human_approval' | 'hard_constraint'
  reasons: readonly string[]
  approvalId?: string
}

/**
 * tool.finished 事件载荷
 */
export interface ToolFinishedEventData {
  toolCallId: string
  parentToolCallId?: string
  status: 'succeeded' | 'failed'
  errorCode?: string
  durationMs?: number
  /** 持久事件仅保存结果引用，读取时投影 result。 */
  resultSourceRef?: string
  /** 已提交结果的公开字段，供客户端更新输出、耗时和文件差异。 */
  result?: import('./tool.js').ToolResult
}

/** 会话任务组变更事件载荷；由存储层在写事务内同批提交，供客户端实时同步当前任务组。 */
export interface TaskGroupUpdatedEventData {
  reason: TaskGroupChangeReason
  group: SessionTaskGroup
  /** 变更后当前会话应优先展示的任务组（active 优先，否则最近 paused，否则 null）。 */
  currentTaskGroup: SessionTaskGroup | null
}

/** Skill 入口开始向模型披露的事实；不包含正文或参数。 */
export interface SkillLoadedEventData {
  name: string
  source: import('./skill.js').SkillSource
  bundleId: string
  trigger: 'explicit' | 'model'
  toolCallId?: string
}

/**
 * approval.requested 事件载荷
 */
export interface ApprovalRequestedEventData {
  approvalId: string
  toolCallId: string
  toolName: string
  toolVersion: string
  argumentsSummary: string
  expiresAt: string
  authorizationRequest: import('./approval.js').AuthorizationRequest
}

/**
 * approval.resolved 事件载荷
 */
export interface ApprovalResolvedEventData {
  approvalId: string
  decision: ApprovalDecision
}

/**
 * 与完成状态同事务保存的结果事实；公开 Run.result 从此事件投影。
 */
export interface RunCompletedEventData {
  result?: string | null
}

/**
 * run.failed 事件载荷
 */
export interface RunFailedEventData {
  errorReason: string
  /** 模型或运行时返回的错误详情；凭据脱敏并保留换行，不替代稳定错误码。 */
  errorDetails?: string
}

/**
 * run.cancelled 事件载荷
 */
export interface RunCancelledEventData {
  reason?: string
}

/**
 * run.cancel_requested 事件载荷：用户或系统已登记取消意图，收口结果仍由 run.cancelled 表达。
 */
export interface RunCancelRequestedEventData {
  reason?: string
}

/**
 * Run 持久化事件基础契约
 */
export interface RunEvent<T = unknown> {
  /** 已提交记录的精确 ID；仅构造待提交事件时省略。 */
  recordId?: string
  /** 所属 Run 标识 */
  runId: string
  /** Run 内单调递增序号（1-indexed，直接作为 SSE id） */
  seq: number
  /** 事件类型 */
  type: RunEventType
  /** 发生时间（ISO 8601） */
  timestamp: string
  /** 结构化载荷数据 */
  data: T
}

/**
 * 强类型判别联合 Run 事件定义
 */
export type TypedRunEvent =
  | (RunEvent<RunCreatedEventData> & { type: 'run.created' })
  | (RunEvent<RunReopenedEventData> & { type: 'run.reopened' })
  | (RunEvent<RunStatusChangedEventData> & { type: 'run.status_changed' })
  | (RunEvent<RunAccessPolicyChangedEventData> & { type: 'run.access_policy_changed' })
  | (RunEvent<ModelReasoningDeltaEventData> & { type: 'model.reasoning_delta' })
  | (RunEvent<ModelTextDeltaEventData> & { type: 'model.text_delta' })
  | (RunEvent<ModelOutputDiscardedEventData> & { type: 'model.output_discarded' })
  | (RunEvent<ModelRetryEventData> & { type: 'model.retry' })
  | (RunEvent<ModelRequestStartedEventData> & { type: 'model.request_started' })
  | (RunEvent<ModelRequestFinishedEventData> & { type: 'model.request_finished' })
  | (RunEvent<{ modelAttemptId: string }> & { type: 'context.compacting' })
  | (RunEvent<ContextCompactionEventData> & { type: 'context.compacted' })
  | (RunEvent<ContextCompactionFailedEventData> & { type: 'context.compaction_failed' })
  | (RunEvent<MessageCommittedEventData> & { type: 'message.committed' })
  | (RunEvent<ToolStartedEventData> & { type: 'tool.started' })
  | (RunEvent<ToolAuthorizationEventData> & { type: 'tool.authorization' })
  | (RunEvent<ToolFinishedEventData> & { type: 'tool.finished' })
  | (RunEvent<TaskGroupUpdatedEventData> & { type: 'task_group.updated' })
  | (RunEvent<SkillLoadedEventData> & { type: 'skill.loaded' })
  | (RunEvent<ApprovalRequestedEventData> & { type: 'approval.requested' })
  | (RunEvent<ApprovalResolvedEventData> & { type: 'approval.resolved' })
  | (RunEvent<ApprovalSupersededEventData> & { type: 'approval.superseded' })
  | (RunEvent<{ question: RunQuestion }> & { type: 'question.requested' | 'question.resolved' })
  | (RunEvent<RunCompletedEventData> & { type: 'run.completed' })
  | (RunEvent<RunFailedEventData> & { type: 'run.failed' })
  | (RunEvent<RunCancelledEventData> & { type: 'run.cancelled' })
  | (RunEvent<RunCancelRequestedEventData> & { type: 'run.cancel_requested' })
