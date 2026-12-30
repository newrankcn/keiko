import type {
  AutomationLogStatus,
  AutomationScheduleConfig,
  AutomationScheduleKind,
  AutomationSessionMode,
  AutomationStatus,
  AutomationStatusReason,
  RunStatus,
} from '@keiko/protocol/domain'
import type { AutomationScheduleInput } from '@keiko/protocol/gateway'

export type BadgeVariant = 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' | 'success'

/** 表单调度预设类型：底层仍归一为 once / interval / cron 三种模型。 */
export type AutomationSchedulePreset = 'once' | 'interval' | 'hourly' | 'daily' | 'weekly' | 'custom_cron'

/** 表单级调度编辑草稿状态。 */
export interface AutomationScheduleFormState {
  preset: AutomationSchedulePreset
  /** `datetime-local` 格式（YYYY-MM-DDTHH:mm），用于一次性计划。 */
  runAtLocal: string
  intervalEvery: number
  intervalUnit: 'minute' | 'hour'
  hourlyMinute: number
  /** `HH:mm` 格式，用于每天/每周计划。 */
  timeOfDay: string
  /** 星期几（0=周日, 1=周一 ... 6=周六），用于每周计划。 */
  weekdays: number[]
  /** 标准 5 段 Cron 表达式（分 时 日 月 周），用于自定义计划。 */
  customCron: string
}

export const AUTOMATION_STATUS_META: Readonly<Record<AutomationStatus, { label: string; variant: BadgeVariant }>> = {
  enabled: { label: '已启用', variant: 'success' },
  paused: { label: '已暂停', variant: 'secondary' },
  completed: { label: '一次性计划已结束', variant: 'outline' },
  archived: { label: '已归档', variant: 'outline' },
}

export const AUTOMATION_STATUS_REASON_LABELS: Readonly<Record<AutomationStatusReason, string>> = {
  MANUAL_PAUSE: '手动暂停',
  ONE_SHOT_COMPLETED: '一次性计划已执行完成',
  AUTH_REVOKED: '账号权限已变更或失效',
  AGENT_UNAVAILABLE: '执行智能体或模型不可用',
  PROJECT_UNAVAILABLE: '关联项目不可用',
  SESSION_DELETED: '专属会话已被手动删除',
  TOOL_OUTCOME_UNKNOWN: '工具副作用结果未知，需人工核对',
  RECONCILE_CONFLICT: '重启对账异常，需人工核对',
  BACKUP_RESTORED: '历史全量备份恢复后已自动暂停',
}

export const AUTOMATION_LOG_STATUS_META: Readonly<Record<AutomationLogStatus, { label: string; variant: BadgeVariant }>> = {
  queued: { label: '排队中', variant: 'default' },
  running: { label: '运行中', variant: 'default' },
  completed: { label: '已完成', variant: 'success' },
  failed: { label: '已失败', variant: 'destructive' },
  cancelled: { label: '已取消', variant: 'outline' },
  skipped: { label: '已跳过', variant: 'secondary' },
  missed: { label: '已错过', variant: 'warning' },
  blocked: { label: '本轮受阻', variant: 'warning' },
  needs_review: { label: '需核对', variant: 'warning' },
}

export const AUTOMATION_SESSION_MODE_LABELS: Readonly<Record<AutomationSessionMode, string>> = {
  reuse: '合并任务输出（复用同一专属会话）',
  isolated: '独立任务输出（每次创建新会话）',
}

export const WEEKDAY_OPTIONS: ReadonlyArray<{ value: number; shortLabel: string; label: string }> = [
  { value: 1, shortLabel: '一', label: '周一' },
  { value: 2, shortLabel: '二', label: '周二' },
  { value: 3, shortLabel: '三', label: '周三' },
  { value: 4, shortLabel: '四', label: '周四' },
  { value: 5, shortLabel: '五', label: '周五' },
  { value: 6, shortLabel: '六', label: '周六' },
  { value: 0, shortLabel: '日', label: '周日' },
]

export const COMMON_IANA_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Australia/Sydney',
]

/** 将运行日志的动态 Run 状态与落盘终态合并为面向用户的中文标签与徽标样式。 */
export function resolveAutomationLogDisplayStatus(
  status: AutomationLogStatus,
  liveRunStatus?: RunStatus | null,
): { label: string; variant: BadgeVariant } {
  if (status === 'running' && liveRunStatus) {
    if (liveRunStatus === 'waiting_approval') return { label: '待审批', variant: 'warning' }
    if (liveRunStatus === 'waiting_input') return { label: '待回答', variant: 'default' }
    if (liveRunStatus === 'interrupted') return { label: '已中断', variant: 'warning' }
    if (liveRunStatus === 'cancelling') return { label: '停止中', variant: 'warning' }
  }
  return AUTOMATION_LOG_STATUS_META[status]
}

/** 格式化计划摘要，供列表与详情页简明展示。 */
export function formatAutomationScheduleSummary(
  kind: AutomationScheduleKind,
  config: AutomationScheduleConfig,
  timeZone: string,
): string {
  if (kind === 'once' && 'runAt' in config) {
    return `一次性 · ${formatDateTimeInTimeZone(config.runAt, timeZone)}`
  }
  if (kind === 'interval' && 'every' in config) {
    const unit = config.unit === 'hour' ? '小时' : '分钟'
    return config.every === 1 ? `每${unit}` : `每 ${config.every} ${unit}`
  }
  if (kind === 'cron' && 'expression' in config) {
    const parsed = parsePresetFromCron(config.expression)
    if (parsed.preset === 'hourly') {
      return `每小时第 ${String(parsed.hourlyMinute).padStart(2, '0')} 分`
    }
    if (parsed.preset === 'daily') {
      return `每天 ${parsed.timeOfDay}`
    }
    if (parsed.preset === 'weekly' && parsed.weekdays) {
      const days = parsed.weekdays
        .map((day) => WEEKDAY_OPTIONS.find((item) => item.value === day)?.label ?? String(day))
        .join('、')
      return `每周${days.replace(/^周/, '')} ${parsed.timeOfDay}`
    }
    if (config.expression === '* * * * *') return '每分钟'
    return `Cron · ${config.expression}`
  }
  return '自定义计划'
}

/** 将 UTC ISO 时间格式化为指定 IANA 时区的可读字符串。 */
export function formatDateTimeInTimeZone(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
  } catch {
    return date.toLocaleString('zh-CN', { hour12: false })
  }
}

/** 将 UTC ISO 时间格式化为带秒的本地时间（用于执行日志起止时间）。 */
export function formatDateTimeWithSeconds(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date)
  } catch {
    return date.toLocaleString('zh-CN', { hour12: false })
  }
}

/** 构造新建表单的默认调度草稿（默认每天 09:00）。 */
export function createDefaultScheduleFormState(): AutomationScheduleFormState {
  const oneHourLater = new Date(Date.now() + 60 * 60 * 1000)
  oneHourLater.setSeconds(0, 0)
  return {
    preset: 'daily',
    runAtLocal: toLocalDateTimeInputValue(oneHourLater),
    intervalEvery: 30,
    intervalUnit: 'minute',
    hourlyMinute: 0,
    timeOfDay: '09:00',
    weekdays: [1],
    customCron: '0 9 * * *',
  }
}

/** 将持久化的规则计划反解析为表单编辑草稿。 */
export function scheduleConfigToFormState(
  kind: AutomationScheduleKind,
  config: AutomationScheduleConfig,
  timeZone: string,
): AutomationScheduleFormState {
  const base = createDefaultScheduleFormState()
  if (kind === 'once' && 'runAt' in config) {
    return {
      ...base,
      preset: 'once',
      runAtLocal: isoToTimeZoneLocalInput(config.runAt, timeZone),
    }
  }
  if (kind === 'interval' && 'every' in config) {
    return {
      ...base,
      preset: 'interval',
      intervalEvery: config.every,
      intervalUnit: config.unit,
    }
  }
  if (kind === 'cron' && 'expression' in config) {
    const parsed = parsePresetFromCron(config.expression)
    return {
      ...base,
      ...parsed,
      customCron: config.expression,
    }
  }
  return base
}

/** 将表单草稿序列化为服务端协议要求的 `AutomationScheduleInput`。 */
export function formStateToScheduleInput(state: AutomationScheduleFormState): AutomationScheduleInput | null {
  switch (state.preset) {
    case 'once': {
      if (!state.runAtLocal.trim()) return null
      return { kind: 'once', dateTime: state.runAtLocal.trim() }
    }
    case 'interval': {
      const every = Math.floor(Number(state.intervalEvery))
      if (!Number.isFinite(every) || every < 1) return null
      return { kind: 'interval', every, unit: state.intervalUnit }
    }
    case 'hourly': {
      const minute = Math.min(59, Math.max(0, Math.floor(Number(state.hourlyMinute) || 0)))
      return { kind: 'cron', expression: `${minute} * * * *` }
    }
    case 'daily': {
      const [hour, minute] = parseTimeOfDay(state.timeOfDay)
      return { kind: 'cron', expression: `${minute} ${hour} * * *` }
    }
    case 'weekly': {
      if (!state.weekdays.length) return null
      const [hour, minute] = parseTimeOfDay(state.timeOfDay)
      const sortedDays = [...new Set(state.weekdays)].sort((a, b) => a - b).join(',')
      return { kind: 'cron', expression: `${minute} ${hour} * * ${sortedDays}` }
    }
    case 'custom_cron': {
      const trimmed = state.customCron.trim()
      if (!trimmed) return null
      return { kind: 'cron', expression: trimmed }
    }
  }
}

function parseTimeOfDay(value: string): [number, number] {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return [9, 0]
  return [
    Math.min(23, Math.max(0, Number(match[1]))),
    Math.min(59, Math.max(0, Number(match[2]))),
  ]
}

function parsePresetFromCron(expression: string): Partial<AutomationScheduleFormState> & { preset: AutomationSchedulePreset } {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return { preset: 'custom_cron' }
  const [minPart, hourPart, domPart, monPart, dowPart] = parts as [string, string, string, string, string]
  if (/^\d{1,2}$/.test(minPart) && hourPart === '*' && domPart === '*' && monPart === '*' && dowPart === '*') {
    const minute = Number(minPart)
    if (minute >= 0 && minute <= 59) return { preset: 'hourly', hourlyMinute: minute }
  }
  if (/^\d{1,2}$/.test(minPart) && /^\d{1,2}$/.test(hourPart) && domPart === '*' && monPart === '*') {
    const minute = Number(minPart)
    const hour = Number(hourPart)
    if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const timeOfDay = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
      if (dowPart === '*') {
        return { preset: 'daily', timeOfDay }
      }
      if (/^[0-7](,[0-7])*$/.test(dowPart)) {
        const weekdays = [...new Set(dowPart.split(',').map((raw) => (Number(raw) === 7 ? 0 : Number(raw))))]
        return { preset: 'weekly', timeOfDay, weekdays }
      }
    }
  }
  return { preset: 'custom_cron' }
}

function toLocalDateTimeInputValue(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d}T${hh}:${mm}`
}

function isoToTimeZoneLocalInput(iso: string, timeZone: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return toLocalDateTimeInputValue(new Date(Date.now() + 60 * 60 * 1000))
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date)
    const map = new Map(parts.map((part) => [part.type, part.value]))
    const hour = map.get('hour') === '24' ? '00' : (map.get('hour') ?? '00')
    return `${map.get('year')}-${map.get('month')}-${map.get('day')}T${hour}:${map.get('minute')}`
  } catch {
    return toLocalDateTimeInputValue(date)
  }
}

/** 面向用户的执行日志原因码中文翻译。 */
export function formatAutomationReasonCode(code: string | null | undefined): string | null {
  if (!code) return null
  const labels: Readonly<Record<string, string>> = {
    ACTIVE_SLOT_BUSY: '上一轮执行尚未结束，跳过本分钟触发',
    CAPACITY_QUEUED_BUSY: '上一轮仍在等待执行容量，跳过本分钟触发',
    MINUTE_OCCUPIED: '上一轮刚在该计划分钟内释放，跳过本次触发',
    OVERLAP_ACTIVE_RUN: '上一轮执行尚未结束，跳过本分钟触发',
    OVERLAP_RECENT_RELEASE: '上一轮刚在该计划分钟内释放，跳过本次触发',
    OFFLINE_MISSED: '服务离线或就绪前错过计划时间',
    GRACE_EXPIRED: '超过 60 秒调度宽限，已标记错过',
    USER_CANCELLED: '用户手动停止',
    AUTH_REVOKED: '创建者权限已失效',
    AGENT_NOT_FOUND: '目标智能体不存在',
    MODEL_NOT_FOUND: '目标模型未配置或不可用',
    PROJECT_NOT_FOUND: '关联项目不可用',
    PERMISSION_DENIED: '缺少免审批 Full 模式权限（chat:full_access）',
    AUTOMATION_RUN_BLOCKED: '必要步骤无法安全完成，打开本轮结果查看原因与下一步',
    AUTOMATION_RUN_TIMEOUT: '本轮达到 30 分钟，已停止发起新步骤',
    TOOL_OUTCOME_UNKNOWN: '工具副作用结果无法确认，需人工核对',
    BACKUP_RESTORED: '全量备份恢复后暂停待核对',
    RECONCILE_CONFLICT: '重启对账异常，需人工核对',
  }
  return labels[code] ?? code
}
