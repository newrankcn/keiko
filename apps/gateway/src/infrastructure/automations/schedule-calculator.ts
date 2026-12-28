import {
  AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES,
  isValidIanaTimeZone,
  type AutomationCronScheduleConfig,
  type AutomationIntervalScheduleConfig,
  type AutomationOnceScheduleConfig,
  type AutomationScheduleConfig,
  type AutomationScheduleKind,
  type SystemTimeZone,
} from '@keiko/protocol'
import type {
  AutomationScheduleInput,
  PreviewAutomationScheduleResponse,
} from '@keiko/protocol/gateway'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const MAX_CRON_SEARCH_YEARS = 8
const MAX_INTERVAL_MINUTES = 1440
const MAX_INTERVAL_HOURS = 168

interface ZonedMinuteParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: number
}

interface ParsedCronField {
  readonly wildcard: boolean
  readonly values: readonly number[]
  readonly set: ReadonlySet<number>
}

export interface ParsedCronExpression {
  readonly raw: string
  readonly minute: ParsedCronField
  readonly hour: ParsedCronField
  readonly dayOfMonth: ParsedCronField
  readonly month: ParsedCronField
  readonly dayOfWeek: ParsedCronField
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

/** 解析服务默认的 IANA 时区；沿用现有 keiko.json 的 timeZone（system / UTC），不扩展其取值范围。 */
export function resolveDefaultIanaTimeZone(configuredTimeZone?: SystemTimeZone): string {
  if (configuredTimeZone === 'UTC') return 'UTC'
  const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return isValidIanaTimeZone(systemZone) ? systemZone : 'UTC'
}

/** 校验并返回规范时区字符串；省略时使用服务默认时区。 */
export function resolveAutomationTimeZone(
  input: unknown,
  configuredTimeZone?: SystemTimeZone,
): string {
  if (input === undefined || input === null || input === '') {
    return resolveDefaultIanaTimeZone(configuredTimeZone)
  }
  if (!isValidIanaTimeZone(input)) {
    throw scheduleError('AUTOMATION_TIMEZONE_INVALID', `不支持的 IANA 时区: ${String(input)}`)
  }
  return input
}

/** 将毫秒时间戳向下对齐至 UTC 整分。 */
export function floorToUtcMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS
}

/**
 * 解析并校验标准 5 段 Cron 表达式（分 时 日 月 星期，精确到分钟，不支持秒级或非标准宏）。
 * @throws AUTOMATION_SCHEDULE_INVALID 表达式段数、字符、范围或步长不合法时。
 */
export function parseCronExpression(raw: string): ParsedCronExpression {
  if (typeof raw !== 'string') {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', 'Cron 表达式必须为字符串')
  }
  const normalized = raw.trim().replace(/\s+/g, ' ')
  if (!normalized || normalized.startsWith('@')) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '请提供标准 5 段 Cron 表达式（分 时 日 月 星期）')
  }
  const parts = normalized.split(' ')
  if (parts.length !== 5) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '仅支持标准 5 段 Cron（分 时 日 月 星期），不支持秒级表达式')
  }
  return {
    raw: normalized,
    minute: parseCronField(parts[0]!, 0, 59, false, '分钟'),
    hour: parseCronField(parts[1]!, 0, 23, false, '小时'),
    dayOfMonth: parseCronField(parts[2]!, 1, 31, false, '日期'),
    month: parseCronField(parts[3]!, 1, 12, false, '月份'),
    dayOfWeek: parseCronField(parts[4]!, 0, 7, true, '星期'),
  }
}

/**
 * 将前端提交的调度输入规范化为持久化底层模型（once | interval | cron）及配置。
 * @param input 结构化调度输入
 * @param timeZone 已校验的 IANA 时区
 * @param nowMs 当前时间（毫秒，可注入可控时钟）
 * @param requireFutureOnce 启用一次性计划时是否强校验触发时间晚于当前时间
 */
export function normalizeAutomationScheduleInput(
  input: AutomationScheduleInput,
  timeZone: string,
  nowMs: number,
  requireFutureOnce = false,
): {
  scheduleKind: AutomationScheduleKind
  scheduleConfig: AutomationScheduleConfig
  cronExpression: string | null
  highFrequency: boolean
  warnings: string[]
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '调度计划不能为空')
  }

  if (input.kind === 'once') {
    const runAt = parseOnceDateTime(input.dateTime, timeZone)
    const runAtMs = Date.parse(runAt)
    if (requireFutureOnce && runAtMs <= nowMs) {
      throw scheduleError('AUTOMATION_ONE_SHOT_IN_PAST', '一次性计划触发时间必须晚于当前时间')
    }
    const config: AutomationOnceScheduleConfig = { runAt }
    const warnings = runAtMs <= nowMs ? ['所选一次性时间早于当前时间，保存为暂停后需调整时间才能启用。'] : []
    return {
      scheduleKind: 'once',
      scheduleConfig: config,
      cronExpression: null,
      highFrequency: false,
      warnings,
    }
  }

  if (input.kind === 'interval') {
    const unit = input.unit
    const every = input.every
    if (unit !== 'minute' && unit !== 'hour') {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '间隔单位仅支持分钟（minute）或小时（hour）')
    }
    if (!Number.isSafeInteger(every) || every < 1) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '间隔数值必须为正整数')
    }
    if (unit === 'minute' && every > MAX_INTERVAL_MINUTES) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `分钟间隔不能超过 ${MAX_INTERVAL_MINUTES} 分钟`)
    }
    if (unit === 'hour' && every > MAX_INTERVAL_HOURS) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `小时间隔不能超过 ${MAX_INTERVAL_HOURS} 小时`)
    }
    // 锚点固定对齐至当前时间之后的下一个整分，保证启用后从未来整分起按步长稳定触发。
    const anchorMs = floorToUtcMinute(nowMs) + MINUTE_MS
    const config: AutomationIntervalScheduleConfig = {
      every,
      unit,
      anchorAt: new Date(anchorMs).toISOString(),
    }
    const highFrequency = unit === 'minute' && every < AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES
    const warnings = highFrequency
      ? [`每 ${every} 分钟执行会产生高频模型调用与会话历史增长（每分钟约 43,200 轮 / 30 天），建议为智能体配置模型上下文窗口。`]
      : []
    return {
      scheduleKind: 'interval',
      scheduleConfig: config,
      cronExpression: null,
      highFrequency,
      warnings,
    }
  }

  if (input.kind === 'cron') {
    const preset = input.preset ?? (input.expression ? 'custom' : undefined)
    let expression: string
    let config: AutomationCronScheduleConfig

    if (preset === 'hourly') {
      const minute = assertIntRange(input.minute, 0, 59, '每小时触发分钟必须在 0 到 59 之间')
      expression = `${minute} * * * *`
      config = { expression, preset: 'hourly', minute }
    } else if (preset === 'daily') {
      const hour = assertIntRange(input.hour, 0, 23, '每天触发小时必须在 0 到 23 之间')
      const minute = assertIntRange(input.minute, 0, 59, '每天触发分钟必须在 0 到 59 之间')
      expression = `${minute} ${hour} * * *`
      config = { expression, preset: 'daily', hour, minute }
    } else if (preset === 'weekly') {
      const hour = assertIntRange(input.hour, 0, 23, '每周触发小时必须在 0 到 23 之间')
      const minute = assertIntRange(input.minute, 0, 59, '每周触发分钟必须在 0 到 59 之间')
      if (!Array.isArray(input.weekdays) || input.weekdays.length === 0) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '每周计划至少选择一个星期')
      }
      const uniqueDays = [...new Set(input.weekdays.map((day) => {
        const value = assertIntRange(day, 0, 6, '星期取值必须为 0（周日）到 6（周六）')
        return value
      }))].sort((a, b) => a - b)
      expression = `${minute} ${hour} * * ${uniqueDays.join(',')}`
      config = { expression, preset: 'weekly', hour, minute, weekdays: uniqueDays }
    } else {
      if (typeof input.expression !== 'string' || !input.expression.trim()) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '自定义 Cron 计划必须填写 5 段表达式')
      }
      const parsed = parseCronExpression(input.expression)
      expression = parsed.raw
      config = { expression, preset: 'custom' }
    }

    const parsed = parseCronExpression(expression)
    // 验证在有效日历范围内存在至少一次可触发时刻（拒绝如 2 月 31 日等永不触发的表达式）。
    const first = findNextCronRun(parsed, timeZone, nowMs)
    if (first === null) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '该 Cron 表达式在可调度日历范围内没有任何有效触发时间')
    }
    const highFrequency = isCronHighFrequency(parsed)
    const warnings = highFrequency
      ? ['该 Cron 触发间隔小于 5 分钟，会显著增加模型调用与历史数据增长，请谨慎启用。']
      : []
    return {
      scheduleKind: 'cron',
      scheduleConfig: config,
      cronExpression: expression,
      highFrequency,
      warnings,
    }
  }

  throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '不支持的自动化调度类型')
}

/** 判断已持久化的调度配置是否属于高频触发（< 5 分钟）。 */
export function isHighFrequencySchedule(
  scheduleKind: AutomationScheduleKind,
  scheduleConfig: AutomationScheduleConfig,
): boolean {
  if (scheduleKind === 'once') return false
  if (scheduleKind === 'interval') {
    const cfg = scheduleConfig as AutomationIntervalScheduleConfig
    return cfg.unit === 'minute' && cfg.every < AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES
  }
  const cfg = scheduleConfig as AutomationCronScheduleConfig
  return isCronHighFrequency(parseCronExpression(cfg.expression))
}

/**
 * 计算严格晚于 `afterUtcMs` 的下一次计划触发 UTC 时间（ISO 8601）；无后续触发时返回 null。
 * - `once`：`runAt > afterUtcMs` 返回 `runAt`，否则返回 null；
 * - `interval`：O(1) 算术步进直接跳至未来，离线任意时长无循环；
 * - `cron`：按 IANA 时区计算，DST 缺失时刻自动跳过，DST 重复时刻只取第一次。
 */
export function computeNextRunAt(
  scheduleKind: AutomationScheduleKind,
  scheduleConfig: AutomationScheduleConfig,
  timeZone: string,
  afterUtcMs: number,
): string | null {
  if (scheduleKind === 'once') {
    const runAtMs = Date.parse((scheduleConfig as AutomationOnceScheduleConfig).runAt)
    if (!Number.isFinite(runAtMs) || runAtMs <= afterUtcMs) return null
    return new Date(floorToUtcMinute(runAtMs)).toISOString()
  }

  if (scheduleKind === 'interval') {
    const cfg = scheduleConfig as AutomationIntervalScheduleConfig
    const stepMs = cfg.every * (cfg.unit === 'hour' ? HOUR_MS : MINUTE_MS)
    const anchorMs = floorToUtcMinute(Date.parse(cfg.anchorAt))
    if (!Number.isFinite(anchorMs) || stepMs < MINUTE_MS) return null
    if (afterUtcMs < anchorMs) return new Date(anchorMs).toISOString()
    const steps = Math.floor((afterUtcMs - anchorMs) / stepMs) + 1
    return new Date(anchorMs + steps * stepMs).toISOString()
  }

  const parsed = parseCronExpression((scheduleConfig as AutomationCronScheduleConfig).expression)
  const nextMs = findNextCronRun(parsed, timeZone, afterUtcMs)
  return nextMs === null ? null : new Date(nextMs).toISOString()
}

/** 计算调度预览（未来 N 次触发时间、规范 Cron 及告警提示）。 */
export function previewAutomationSchedule(
  input: AutomationScheduleInput,
  timeZone: string,
  nowMs: number,
  count = 5,
): PreviewAutomationScheduleResponse {
  const limit = Math.max(1, Math.min(10, Math.trunc(count)))
  const normalized = normalizeAutomationScheduleInput(input, timeZone, nowMs, false)
  const nextRunTimes: string[] = []
  let cursor = nowMs
  for (let i = 0; i < limit; i++) {
    const next = computeNextRunAt(normalized.scheduleKind, normalized.scheduleConfig, timeZone, cursor)
    if (!next) break
    nextRunTimes.push(next)
    cursor = Date.parse(next)
    if (normalized.scheduleKind === 'once') break
  }
  return {
    scheduleKind: normalized.scheduleKind,
    scheduleConfig: normalized.scheduleConfig,
    timeZone,
    cronExpression: normalized.cronExpression,
    nextRunTimes,
    highFrequency: normalized.highFrequency,
    warnings: normalized.warnings,
  }
}

/** 生成用于列表展示的简短可读计划摘要。 */
export function formatScheduleSummary(
  scheduleKind: AutomationScheduleKind,
  scheduleConfig: AutomationScheduleConfig,
): string {
  if (scheduleKind === 'once') {
    return '一次性'
  }
  if (scheduleKind === 'interval') {
    const cfg = scheduleConfig as AutomationIntervalScheduleConfig
    return cfg.unit === 'hour' ? `每 ${cfg.every} 小时` : `每 ${cfg.every} 分钟`
  }
  const cfg = scheduleConfig as AutomationCronScheduleConfig
  const pad = (n: number) => String(n).padStart(2, '0')
  if (cfg.preset === 'hourly' && cfg.minute !== undefined) {
    return `每小时 :${pad(cfg.minute)}`
  }
  if (cfg.preset === 'daily' && cfg.hour !== undefined && cfg.minute !== undefined) {
    return `每天 ${pad(cfg.hour)}:${pad(cfg.minute)}`
  }
  if (cfg.preset === 'weekly' && cfg.hour !== undefined && cfg.minute !== undefined && cfg.weekdays?.length) {
    const labels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    const days = cfg.weekdays.map((day) => labels[day] ?? String(day)).join('、')
    return `每${days} ${pad(cfg.hour)}:${pad(cfg.minute)}`
  }
  return `Cron: ${cfg.expression}`
}

function parseOnceDateTime(raw: unknown, timeZone: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划必须提供日期和时间')
  }
  const trimmed = raw.trim()
  // 允许本地无时区格式 YYYY-MM-DDTHH:mm（或带 :00 秒），按指定 IANA 时区精确反解并校验 DST。
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed)
  if (localMatch) {
    const year = Number(localMatch[1])
    const month = Number(localMatch[2])
    const day = Number(localMatch[3])
    const hour = Number(localMatch[4])
    const minute = Number(localMatch[5])
    const second = localMatch[6] !== undefined ? Number(localMatch[6]) : 0
    if (second !== 0) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划精确到分钟，不支持秒级设置')
    }
    if (!isValidCalendarDate(year, month, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划日期或时间不合法')
    }
    const resolved = resolveLocalMinuteToUtc({ year, month, day, hour, minute }, timeZone)
    if (resolved === null) {
      throw scheduleError('AUTOMATION_DST_NONEXISTENT', `所选时间 ${trimmed} 在时区 ${timeZone} 中因夏令时跳变不存在`)
    }
    return new Date(resolved).toISOString()
  }

  // 允许带显式偏移或 Z 的 ISO 8601 字符串，要求精确到整分（秒和毫秒均为 0）。
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
    const parsedMs = Date.parse(trimmed)
    if (!Number.isFinite(parsedMs)) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划时间格式不合法')
    }
    if (parsedMs % MINUTE_MS !== 0) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划精确到分钟，不支持秒或毫秒')
    }
    return new Date(parsedMs).toISOString()
  }

  throw scheduleError('AUTOMATION_SCHEDULE_INVALID', '一次性计划时间格式应为 YYYY-MM-DDTHH:mm 或整分 ISO 8601 UTC')
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  normalizeSevenToZero: boolean,
  label: string,
): ParsedCronField {
  const wildcard = token === '*'
  const values = new Set<number>()
  for (const segment of token.split(',')) {
    if (!segment) throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段包含空条目`)
    const slashParts = segment.split('/')
    if (slashParts.length > 2) {
      throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段步长语法不合法: ${segment}`)
    }
    const rangeExpr = slashParts[0]!
    let step = 1
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1]!)) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段步长必须为正整数: ${segment}`)
      }
      step = Number(slashParts[1])
      if (step < 1) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段步长必须大于 0: ${segment}`)
      }
    }

    let start: number
    let end: number
    if (rangeExpr === '*') {
      start = min
      end = normalizeSevenToZero ? 6 : max
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-')
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段范围语法不合法: ${segment}`)
      }
      start = Number(bounds[0])
      end = Number(bounds[1])
      if (start < min || end > max || start > end) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段范围越界: ${segment}`)
      }
    } else {
      if (!/^\d+$/.test(rangeExpr)) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段数值不合法: ${segment}`)
      }
      start = Number(rangeExpr)
      if (start < min || start > max) {
        throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段数值越界: ${segment}`)
      }
      end = slashParts.length === 2 ? (normalizeSevenToZero ? 6 : max) : start
    }

    for (let value = start; value <= end; value += step) {
      values.add(normalizeSevenToZero && value === 7 ? 0 : value)
    }
  }
  if (values.size === 0) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', `Cron ${label}段无有效值`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  return { wildcard, values: sorted, set: new Set(sorted) }
}

function isCronHighFrequency(parsed: ParsedCronExpression): boolean {
  const mins = parsed.minute.values
  if (mins.length <= 1) return false
  for (let i = 1; i < mins.length; i++) {
    if (mins[i]! - mins[i - 1]! < AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES) return true
  }
  // 跨小时边界（如 :58 与下一小时 :01）且连续小时均允许触发时也属高频。
  const wrapGap = 60 - mins[mins.length - 1]! + mins[0]!
  if (wrapGap < AUTOMATION_HIGH_FREQUENCY_THRESHOLD_MINUTES) {
    const hours = parsed.hour.values
    for (let i = 0; i < hours.length; i++) {
      const nextHour = (hours[i]! + 1) % 24
      if (parsed.hour.set.has(nextHour)) return true
    }
  }
  return false
}

/** 按指定 IANA 时区的本地日历查找严格晚于 `afterUtcMs` 的下一个有效 Cron 整分。 */
function findNextCronRun(
  parsed: ParsedCronExpression,
  timeZone: string,
  afterUtcMs: number,
): number | null {
  const startUtcMs = floorToUtcMinute(afterUtcMs) + MINUTE_MS
  const startLocal = getZonedParts(startUtcMs, timeZone)
  const maxYear = startLocal.year + MAX_CRON_SEARCH_YEARS

  let year = startLocal.year
  let month = startLocal.month
  let day = startLocal.day
  let hour = startLocal.hour
  let minute = startLocal.minute

  while (year <= maxYear) {
    const nextMonth = firstGreaterOrEqual(parsed.month.values, month)
    if (nextMonth === null) {
      year++
      month = parsed.month.values[0]!
      day = 1
      hour = parsed.hour.values[0]!
      minute = parsed.minute.values[0]!
      continue
    }
    if (nextMonth !== month) {
      month = nextMonth
      day = 1
      hour = parsed.hour.values[0]!
      minute = parsed.minute.values[0]!
    }

    const daysInMonth = getDaysInMonth(year, month)
    if (day > daysInMonth) {
      month++
      if (month > 12) {
        year++
        month = 1
      }
      day = 1
      hour = parsed.hour.values[0]!
      minute = parsed.minute.values[0]!
      continue
    }

    if (!matchesCronDay(parsed, year, month, day)) {
      day++
      hour = parsed.hour.values[0]!
      minute = parsed.minute.values[0]!
      continue
    }

    const nextHour = firstGreaterOrEqual(parsed.hour.values, hour)
    if (nextHour === null) {
      day++
      hour = parsed.hour.values[0]!
      minute = parsed.minute.values[0]!
      continue
    }
    if (nextHour !== hour) {
      hour = nextHour
      minute = parsed.minute.values[0]!
    }

    const nextMinute = firstGreaterOrEqual(parsed.minute.values, minute)
    if (nextMinute === null) {
      hour++
      if (hour > 23) {
        day++
        hour = parsed.hour.values[0]!
      }
      minute = parsed.minute.values[0]!
      continue
    }
    minute = nextMinute

    // 将本地日历整分映射回 UTC：DST 缺失时段自动跳过；DST 重复时段固定取第一次。
    const resolvedUtc = resolveLocalMinuteToUtc({ year, month, day, hour, minute }, timeZone)
    if (resolvedUtc !== null && resolvedUtc > afterUtcMs) {
      return resolvedUtc
    }

    // 推进到下一个候选本地分钟（若 DST 第一次已被消费，不会重取同一本地时刻的第二次重复）。
    minute++
    if (minute > 59) {
      hour++
      minute = parsed.minute.values[0]!
      if (hour > 23) {
        day++
        hour = parsed.hour.values[0]!
      }
    }
  }
  return null
}

function matchesCronDay(parsed: ParsedCronExpression, year: number, month: number, day: number): boolean {
  const domMatch = parsed.dayOfMonth.set.has(day)
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const dowMatch = parsed.dayOfWeek.set.has(dow)
  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) return true
  if (parsed.dayOfMonth.wildcard) return dowMatch
  if (parsed.dayOfWeek.wildcard) return domMatch
  return domMatch || dowMatch
}

function firstGreaterOrEqual(sorted: readonly number[], target: number): number | null {
  for (const value of sorted) {
    if (value >= target) return value
  }
  return null
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    })
    if (formatterCache.size > 256) formatterCache.clear()
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

function getZonedParts(utcMs: number, timeZone: string): ZonedMinuteParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs))
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let weekday = 0
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value)
    else if (part.type === 'month') month = Number(part.value)
    else if (part.type === 'day') day = Number(part.value)
    else if (part.type === 'hour') hour = Number(part.value) === 24 ? 0 : Number(part.value)
    else if (part.type === 'minute') minute = Number(part.value)
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0
  }
  return { year, month, day, hour, minute, weekday }
}

/**
 * 将本地整分精确解析为 UTC 毫秒：
 * - DST 缺失时段返回 null；
 * - DST 回拨重复时段返回较早的第一次 UTC 毫秒。
 */
export function resolveLocalMinuteToUtc(
  local: Pick<ZonedMinuteParts, 'year' | 'month' | 'day' | 'hour' | 'minute'>,
  timeZone: string,
): number | null {
  const targetAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return targetAsUtc

  // 采样基准及前后 2 小时偏移，覆盖全球所有标准及半小时/双小时 DST 跳变。
  const probes = [-2 * HOUR_MS, -HOUR_MS, 0, HOUR_MS, 2 * HOUR_MS]
  const matches = new Set<number>()
  for (const delta of probes) {
    const sample = targetAsUtc + delta
    const sampleLocal = getZonedParts(sample, timeZone)
    const offset = Date.UTC(
      sampleLocal.year, sampleLocal.month - 1, sampleLocal.day, sampleLocal.hour, sampleLocal.minute,
    ) - sample
    const candidate = floorToUtcMinute(targetAsUtc - offset)
    const verify = getZonedParts(candidate, timeZone)
    if (
      verify.year === local.year &&
      verify.month === local.month &&
      verify.day === local.day &&
      verify.hour === local.hour &&
      verify.minute === local.minute
    ) {
      matches.add(candidate)
    }
  }
  if (matches.size === 0) return null
  return Math.min(...matches)
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1) return false
  return day <= getDaysInMonth(year, month)
}

function assertIntRange(value: unknown, min: number, max: number, message: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw scheduleError('AUTOMATION_SCHEDULE_INVALID', message)
  }
  return value
}

function scheduleError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
