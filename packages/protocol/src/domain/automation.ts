/** 自动化会话输出模式：reuse 合并复用单一专属会话，isolated 每次执行新建独立会话。 */
export type AutomationSessionMode = 'reuse' | 'isolated'

/** 自动化底层调度模型；与 UI 快捷预设解耦，扩充新预设无需改表结构。 */
export type AutomationScheduleKind = 'once' | 'interval' | 'cron'

/** 间隔调度的时间单位。 */
export type AutomationIntervalUnit = 'minute' | 'hour'

/** Cron 调度可选 UI 预设标识，仅用于表单回显，调度计算统一基于 expression。 */
export type AutomationCronPreset = 'hourly' | 'daily' | 'weekly' | 'custom'

/** 一次性调度配置。 */
export interface AutomationOnceScheduleConfig {
  /** 解析后的精确 UTC 整分触发时间（ISO 8601）。 */
  runAt: string
}

/** 固定间隔调度配置；按锚点步进，支持任意整分钟或整小时，避免 Cron 非整除误差。 */
export interface AutomationIntervalScheduleConfig {
  every: number
  unit: AutomationIntervalUnit
  /** 整分对齐的 UTC 锚点时间（ISO 8601）。 */
  anchorAt: string
}

/** 标准 5 段 Cron 调度配置（分 时 日 月 星期，不含秒）。 */
export interface AutomationCronScheduleConfig {
  expression: string
  preset?: AutomationCronPreset
  /** 仅用于 hourly / daily / weekly 表单回显。 */
  hour?: number
  minute?: number
  /** 星期几数组（0 = 周日，1–6 = 周一至周六）。 */
  weekdays?: readonly number[]
}

/** 自动化调度配置判别联合。 */
export type AutomationScheduleConfig =
  | AutomationOnceScheduleConfig
  | AutomationIntervalScheduleConfig
  | AutomationCronScheduleConfig

/** 自动化规则生命周期状态。 */
export type AutomationStatus = 'enabled' | 'paused' | 'completed' | 'archived'

/** 通用状态原因码（不与 block 绑定）；正常启用或普通手动暂停可为 null。 */
export type AutomationStatusReason =
  | 'MANUAL_PAUSE'
  | 'ONE_SHOT_COMPLETED'
  | 'AUTH_REVOKED'
  | 'SESSION_DELETED'
  | 'TOOL_OUTCOME_UNKNOWN'
  | 'BACKUP_RESTORED'
  | 'RECONCILE_CONFLICT'
  | 'AGENT_UNAVAILABLE'
  | 'PROJECT_UNAVAILABLE'

/** 从首次实际开始执行算起的固定墙钟预算；首次排队不计入。 */
export const AUTOMATION_RUN_TIMEOUT_MS = 30 * 60 * 1_000
export const AUTOMATION_RUN_TIMEOUT = 'AUTOMATION_RUN_TIMEOUT'
export const AUTOMATION_RUN_BLOCKED = 'AUTOMATION_RUN_BLOCKED'
export const AUTOMATION_APPROVAL_REQUIRED = 'AUTOMATION_APPROVAL_REQUIRED'

/** 自动化触发来源。 */
export type AutomationTriggerSource = 'schedule' | 'manual'

/** 自动化独立执行日志状态；queued/running 占执行位，其余均为独立终态记录。 */
export type AutomationLogStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'needs_review'
  | 'skipped'
  | 'missed'

/** 自动化 Run 来源事实；由宿主注入并写入 run.created，不可由普通聊天入口伪造。 */
export interface AutomationOrigin {
  kind: 'automation'
  automationId: string
  triggerId: string
  source: AutomationTriggerSource
}

/** 核对全局日志与 Agent 库的原 Run，不能把同会话的人工续聊误认为计划执行。 */
export function matchesAutomationRun(log: AutomationLog, run: Pick<import('./session.js').Run, 'id' | 'sessionId' | 'agentId' | 'execution'>): boolean {
  const origin = run.execution.origin
  return run.id === log.runId && run.sessionId === log.sessionId && run.agentId === log.agentId &&
    origin.kind === 'automation' && origin.automationId === log.automationId && origin.triggerId === log.id && origin.source === log.source
}

/** 自动化规则领域实体。 */
export interface Automation {
  id: string
  title: string
  description: string
  agentId: string
  projectId: string | null
  sessionMode: AutomationSessionMode
  scheduleKind: AutomationScheduleKind
  scheduleConfig: AutomationScheduleConfig
  timeZone: string
  status: AutomationStatus
  statusReason: AutomationStatusReason | null
  statusMessage: string | null
  /** 仅 reuse 模式记录当前复用的专属 Session ID；isolated 模式为 null。 */
  sessionId: string | null
  nextRunAt: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  /** 乐观锁修订令牌（不透明字符串，回传至 If-Match）；推进 nextRunAt 不递增。 */
  revision: string
}

/** 自动化独立执行日志领域实体。 */
export interface AutomationLog {
  id: string
  automationId: string
  source: AutomationTriggerSource
  status: AutomationLogStatus
  scheduledAt: string | null
  agentId: string
  sessionId: string | null
  runId: string | null
  reasonCode: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

/** 规则标题最大码点数。 */
export const AUTOMATION_TITLE_MAX_LENGTH = 80
/** 规则描述最大 UTF-8 字节数（32 KiB）。 */
export const AUTOMATION_DESCRIPTION_MAX_BYTES = 32 * 1024
/** 触发高频二次确认阈值（分钟）：小于 5 分钟间隔需用户显式确认。 */
export const AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES = 5

const VALID_SESSION_MODES = new Set<string>(['reuse', 'isolated'])
const VALID_SCHEDULE_KINDS = new Set<string>(['once', 'interval', 'cron'])
const VALID_STATUSES = new Set<string>(['enabled', 'paused', 'completed', 'archived'])
const VALID_LOG_STATUSES = new Set<string>([
  'queued', 'running', 'completed', 'failed', 'cancelled', 'blocked', 'needs_review', 'skipped', 'missed',
])
const VALID_ACTIVE_LOG_STATUSES = new Set<AutomationLogStatus>(['queued', 'running'])

/** 判断是否为合法会话输出模式。 */
export function isAutomationSessionMode(value: unknown): value is AutomationSessionMode {
  return typeof value === 'string' && VALID_SESSION_MODES.has(value)
}

/** 判断是否为合法底层调度模型。 */
export function isAutomationScheduleKind(value: unknown): value is AutomationScheduleKind {
  return typeof value === 'string' && VALID_SCHEDULE_KINDS.has(value)
}

/** 判断是否为合法规则状态。 */
export function isAutomationStatus(value: unknown): value is AutomationStatus {
  return typeof value === 'string' && VALID_STATUSES.has(value)
}

/** 判断是否为合法日志状态。 */
export function isAutomationLogStatus(value: unknown): value is AutomationLogStatus {
  return typeof value === 'string' && VALID_LOG_STATUSES.has(value)
}

/** 判断日志状态是否仍在占用单执行位。 */
export function isAutomationLogActive(status: AutomationLogStatus): boolean {
  return VALID_ACTIVE_LOG_STATUSES.has(status)
}

/** 判断规则是否处于允许手动试跑的状态（enabled 或普通手动暂停）。 */
export function canManualRunAutomation(
  automation: Pick<Automation, 'status' | 'statusReason'>,
): boolean {
  if (automation.status === 'enabled' || automation.status === 'completed') return true
  if (automation.status === 'paused') {
    return automation.statusReason === null || automation.statusReason === 'MANUAL_PAUSE'
  }
  return false
}

/** 规范化自动化规则标题：去除控制字符、折叠空白，空字符串或超长返回 null / 截断。 */
export function normalizeAutomationTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const compact = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!compact) return null
  const chars = Array.from(compact)
  return chars.length > AUTOMATION_TITLE_MAX_LENGTH
    ? chars.slice(0, AUTOMATION_TITLE_MAX_LENGTH).join('').trim()
    : compact
}

/** 校验并规范化自动化规则描述；拒绝空内容、NUL 字节或超长正文。 */
export function assertAutomationDescription(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw automationInvalid('INVALID_ARGUMENTS', '自动化描述必须为字符串')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw automationInvalid('INVALID_ARGUMENTS', '自动化描述不能为空')
  }
  if (trimmed.includes('\0')) {
    throw automationInvalid('INVALID_ARGUMENTS', '自动化描述不能包含空字节')
  }
  if (Buffer.byteLength(trimmed, 'utf8') > AUTOMATION_DESCRIPTION_MAX_BYTES) {
    throw automationInvalid('INVALID_ARGUMENTS', '自动化描述不能超过 32 KiB')
  }
  return trimmed
}

/** 校验给定字符串是否为当前 Node 运行时支持的合法 IANA 时区。 */
export function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > 100 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return false
  }
  if (trimmed === 'UTC' || trimmed === 'Etc/UTC') return true
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
    return typeof resolved === 'string' && resolved.length > 0
  } catch {
    return false
  }
}

/** 校验 AutomationOrigin 结构是否合法。 */
export function isAutomationOrigin(value: unknown): value is AutomationOrigin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<AutomationOrigin>
  return candidate.kind === 'automation' &&
    typeof candidate.automationId === 'string' && candidate.automationId.trim().length > 0 &&
    candidate.automationId.trim() === candidate.automationId &&
    typeof candidate.triggerId === 'string' && candidate.triggerId.trim().length > 0 &&
    candidate.triggerId.trim() === candidate.triggerId &&
    (candidate.source === 'schedule' || candidate.source === 'manual')
}

function automationInvalid(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
