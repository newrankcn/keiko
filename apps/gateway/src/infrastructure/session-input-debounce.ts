import { classifyInput, type CommandSpan, type SessionInputRecord } from '@keiko/protocol'

/** 普通输入静音窗口；持久化接收时间只决定是否到期，不被轮询重置。 */
export const SESSION_INPUT_DEBOUNCE_QUIET_MS = 800
/** 防止持续连发无限延迟执行的最大窗口。 */
export const SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS = 2_500
/** 合并正文的最大 UTF-8 载荷；不影响防抖启动时机。 */
export const SESSION_INPUT_MERGED_MAX_BYTES = 32 * 1024

/** 仅宿主控制指令免除普通文本防抖与合并。 */
export function isSessionInputControl(input: string, spans?: readonly CommandSpan[]): boolean {
  const normalized = input.trim()
  return ['/compact', '/new', '/clear'].includes(normalized) || classifyInput(input, spans).plan
}

/** 普通文本到期时间由最后一条静音窗口与首条最大等待窗口共同限定。 */
export function isSessionInputDebounceElapsed(firstReceivedAt: string, lastReceivedAt: string, now: string): boolean {
  return Date.parse(now) >= sessionInputDebounceDeadline(firstReceivedAt, lastReceivedAt)
}

/** 批次一旦被认领就保存该时点，容量不足重新入队时不延长静音窗口。 */
export function sessionInputDebounceDeadline(firstReceivedAt: string, lastReceivedAt: string): number {
  const first = Date.parse(firstReceivedAt)
  const last = Date.parse(lastReceivedAt)
  return Math.min(last + SESSION_INPUT_DEBOUNCE_QUIET_MS, first + SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS)
}

/** 下一条消息仍属于首条消息的同一防抖窗口时才可合并或 steer。 */
export function isWithinSessionInputDebounceWindow(firstReceivedAt: string, previousReceivedAt: string, nextReceivedAt: string): boolean {
  const first = Date.parse(firstReceivedAt)
  const previous = Date.parse(previousReceivedAt)
  const next = Date.parse(nextReceivedAt)
  return [first, previous, next].every(Number.isFinite) && next >= previous &&
    next - previous < SESSION_INPUT_DEBOUNCE_QUIET_MS &&
    next - first < SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS
}

/** 含附件、引用、标签或显式技能前缀的输入仍防抖，但不与相邻文本拼接。 */
export function isMergeableSessionInput(record: SessionInputRecord): boolean {
  return record.input !== null && !record.commandSpans?.length && !record.input.trimStart().startsWith('/skill:') && !isSessionInputControl(record.input) &&
    record.attachmentIds.length === 0 && record.references.length === 0
}

/** 仅在载荷上限内合并，消息长度不改变防抖截止时间。 */
export function appendSessionInputText(current: string, next: string): string | null {
  const combined = `${current}\n${next}`
  return Buffer.byteLength(combined, 'utf8') <= SESSION_INPUT_MERGED_MAX_BYTES ? combined : null
}
