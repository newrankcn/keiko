import type {
  Automation,
  AutomationCronPreset,
  AutomationIntervalUnit,
  AutomationLog,
  AutomationLogStatus,
  AutomationScheduleConfig,
  AutomationScheduleKind,
  AutomationSessionMode,
  AutomationStatus,
  AutomationStatusReason,
} from '../domain/automation.js'
import type { AccessMode } from '../domain/agent.js'
import type { RunStatus } from '../domain/session.js'

/** 前端表单提交的调度定义；服务端负责生成规范 Cron、解析 UTC 时点与校验 DST。 */
export type AutomationScheduleInput =
  | {
      kind: 'once'
      /** 本地日期时间（YYYY-MM-DDTHH:mm）或完整 ISO 8601 UTC 字符串。 */
      dateTime: string
    }
  | {
      kind: 'interval'
      every: number
      unit: AutomationIntervalUnit
    }
  | {
      kind: 'cron'
      preset?: AutomationCronPreset
      /** preset 为 custom 时必填标准 5 段表达式；其他预设可由服务端按字段生成。 */
      expression?: string
      hour?: number
      minute?: number
      weekdays?: readonly number[]
    }

/** 自动化规则公开视图（附带最近执行摘要与实时 Agent 权限状态）。 */
export interface AutomationView extends Automation {
  /** 所属 Agent 当前生效访问模式（缺失表示 Agent 暂不可用）。 */
  effectiveAccessMode: AccessMode | null
  /** 当前规则是否允许由所有者触发手动试跑。 */
  canManualRun: boolean
  /** 最近一条执行日志的轻量摘要（无历史时为 null）。 */
  lastLog: Pick<AutomationLog, 'id' | 'source' | 'status' | 'scheduledAt' | 'sessionId' | 'runId' | 'reasonCode' | 'createdAt' | 'startedAt' | 'finishedAt'> | null
  /** 若当前存在运行中日志，合并 Agent 库实时 Run 状态（如 waiting_approval / waiting_input）。 */
  activeRunStatus: RunStatus | null
  /** 仅 reuse 模式：当前绑定会话是否可用（uncreated / available / deleted）。 */
  sessionAvailability: 'uncreated' | 'available' | 'deleted'
}

/** 自动化列表响应。 */
export interface AutomationListResponse {
  automations: readonly AutomationView[]
  /** 服务端默认解析的 IANA 时区（供新建表单初始化）。 */
  defaultTimeZone: string
}

/** 创建自动化请求体。 */
export interface CreateAutomationInput {
  title: string
  description: string
  agentId?: string
  projectId?: string | null
  sessionMode?: AutomationSessionMode
  schedule: AutomationScheduleInput
  timeZone?: string
  /** 创建后初始状态：enabled（创建并启用）或 paused（保存为暂停），默认 paused。 */
  initialStatus?: 'enabled' | 'paused'
  /** 高频计划（间隔 < 5 分钟）直接启用时须显式确认。 */
  confirmHighFrequency?: boolean
}

/** 编辑自动化请求体；已绑定 reuse 会话后禁止改 agentId、projectId 与 sessionMode。 */
export interface UpdateAutomationInput {
  title?: string
  description?: string
  agentId?: string
  projectId?: string | null
  sessionMode?: AutomationSessionMode
  schedule?: AutomationScheduleInput
  timeZone?: string
  confirmHighFrequency?: boolean
}

/** 启用自动化请求体。 */
export interface EnableAutomationInput {
  confirmHighFrequency?: boolean
}

/** 调度预览请求体。 */
export interface PreviewAutomationScheduleInput {
  schedule: AutomationScheduleInput
  timeZone?: string
  /** 返回的未来预览次数（默认 5，上限 10）。 */
  count?: number
}

/** 调度预览响应体。 */
export interface PreviewAutomationScheduleResponse {
  scheduleKind: AutomationScheduleKind
  scheduleConfig: AutomationScheduleConfig
  timeZone: string
  /** 规范 5 段 Cron 表达式（仅 cron 模型返回，其余为 null）。 */
  cronExpression: string | null
  /** 服务端计算的未来触发 UTC 时点列表。 */
  nextRunTimes: readonly string[]
  /** 是否属于高频调度（< 5 分钟），前端据此提示二次确认。 */
  highFrequency: boolean
  /** 脱敏提示列表（如 DST 跳空提示、高频用量提醒）。 */
  warnings: readonly string[]
}

/** AI 优化草稿请求体。 */
export interface OptimizeAutomationDraftInput {
  agentId?: string
  title: string
  description: string
}

/** AI 优化草稿响应体。 */
export interface OptimizeAutomationDraftResponse {
  optimizedDescription: string
  modelId: string
}

/** 立即运行响应体。 */
export interface RunAutomationNowResponse {
  automation: AutomationView
  log: AutomationLogView
  /** 若请求时已有在途执行，返回该在途日志并标记 true，不重复新建。 */
  alreadyRunning: boolean
}

/** 日志列表条目（在途时合并 Agent 库实时 Run 状态与会话可用性）。 */
export interface AutomationLogView extends AutomationLog {
  /** 仅 status === 'running' 且存在 runId 时由 Agent 库实时投影的细粒度状态。 */
  liveRunStatus: RunStatus | null
  /** 关联会话当前是否可打开。 */
  sessionAvailable: boolean
}

/** 自动化日志分页响应。 */
export interface AutomationLogListResponse {
  logs: readonly AutomationLogView[]
  nextCursor: string | null
}

/** 删除自动化响应。 */
export interface DeleteAutomationResponse {
  deleted: boolean
  automationId: string
  deletedSessionIds: readonly string[]
}

/** 自动化查询筛选参数。 */
export interface ListAutomationsQuery {
  status?: AutomationStatus
  agentId?: string
  projectId?: string
  createdBy?: string
}

/** 自动化单条状态摘要（供轻量事件唤醒与错误辅助使用）。 */
export interface AutomationChangeEvent {
  automationId?: string
  logId?: string
  reason: 'created' | 'updated' | 'status_changed' | 'deleted' | 'log_updated' | 'reconciled'
  status?: AutomationStatus
  statusReason?: AutomationStatusReason | null
  logStatus?: AutomationLogStatus
  timestamp: string
}
