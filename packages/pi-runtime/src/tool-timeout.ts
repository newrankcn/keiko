import { MAX_TOOL_TIMEOUT_MS, type ToolCall } from '@keiko/protocol'
import {
  WEB_FETCH_DEFAULT_TIMEOUT_SECONDS,
  WEB_FETCH_MAX_TIMEOUT_SECONDS,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_DEFAULT_TIMEOUT_MS,
  WEB_SEARCH_TOOL_NAME,
} from './web-tools.js'

/**
 * 本地 Shell 工具超时发出中止信号后，等待进程树退出并刷出部分输出的最大宽限时间（毫秒）。
 * 覆盖 Unix SIGKILL + stdio 空闲排空及 Windows taskkill /F /T 的常见退出耗时。
 */
export const SHELL_TIMEOUT_TERMINATION_GRACE_MS = 5_000

const SHELL_TIMEOUT_TRUNCATION_PREFIX = '[Keiko: output truncated]\n'

/** 仅内置命令工具使用秒级 timeout 参数，不解释 MCP 或扩展的同名业务字段。 */
export function isShellTool(name: string): boolean {
  return name === 'bash' || name === 'powershell'
}

/**
 * 合并配置、30 分钟硬上限、Shell 秒级 timeout 以及网络工具默认/参数超时。
 * 参数解析失败或时限非法时保留默认/宿主限额，由工具分发前的参数校验返回稳定错误。
 */
export function resolveToolTimeoutMs(configuredTimeoutMs: number, call?: ToolCall): number {
  const timeoutMs = Math.min(configuredTimeoutMs, MAX_TOOL_TIMEOUT_MS)
  if (!call) return timeoutMs
  if (call.name === WEB_SEARCH_TOOL_NAME) {
    return Math.min(timeoutMs, WEB_SEARCH_DEFAULT_TIMEOUT_MS)
  }
  if (call.name === WEB_FETCH_TOOL_NAME) {
    const requested = readPositiveTimeoutSeconds(call.arguments)
    const fetchTimeoutMs = requested !== undefined
      ? Math.ceil(Math.min(requested, WEB_FETCH_MAX_TIMEOUT_SECONDS) * 1_000)
      : WEB_FETCH_DEFAULT_TIMEOUT_SECONDS * 1_000
    return Math.min(timeoutMs, fetchTimeoutMs)
  }
  if (!isShellTool(call.name)) return timeoutMs
  const requested = readPositiveTimeoutSeconds(call.arguments)
  return requested !== undefined ? Math.min(timeoutMs, requested * 1_000) : timeoutMs
}

function readPositiveTimeoutSeconds(argumentsJson: string): number | undefined {
  let input: unknown
  try { input = JSON.parse(argumentsJson || '{}') }
  catch { return undefined }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const requested = (input as Record<string, unknown>).timeout
  return typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? requested
    : undefined
}

/**
 * 将本地 Shell 超时终止后捕获的原始错误文本规整为面向模型与审计的超时结果。
 * 保留终止前已产生的尾部 stdout/stderr（便于定位卡死步骤），并在字节上限内始终保留超时与副作用核对提示。
 *
 * @param rawOutput Pi 工具层与 ToolRuntime 包装后的原始错误输出
 * @param timeoutMs 本次命令生效的超时阈值（毫秒）
 * @param maxBytes 允许保留的最大 UTF-8 字节数（非负整数）
 * @returns 规整后的输出正文及是否发生截断
 */
export function formatShellTimeoutOutput(
  rawOutput: string,
  timeoutMs: number,
  maxBytes: number,
): { output: string; isTruncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes))
  const partial = extractShellPartialOutput(rawOutput)
  const notice = `Command timed out after ${timeoutMs}ms and was terminated. Partial local side effects may have occurred before termination; verify workspace state before retrying or increasing timeout.`
  const full = partial ? `${partial}\n\n${notice}` : notice
  if (Buffer.byteLength(full, 'utf8') <= limit) {
    return { output: full, isTruncated: false }
  }
  if (!partial) {
    return { output: sliceUtf8Head(notice, limit), isTruncated: true }
  }
  const suffix = `\n\n${notice}`
  const overhead = Buffer.byteLength(SHELL_TIMEOUT_TRUNCATION_PREFIX, 'utf8') + Buffer.byteLength(suffix, 'utf8')
  if (limit > overhead) {
    const kept = sliceUtf8Tail(partial, limit - overhead)
    if (kept) {
      return { output: `${SHELL_TIMEOUT_TRUNCATION_PREFIX}${kept}${suffix}`, isTruncated: true }
    }
  }
  if (limit >= Buffer.byteLength(notice, 'utf8')) {
    return { output: notice, isTruncated: true }
  }
  return { output: sliceUtf8Head(notice, limit), isTruncated: true }
}

/** 剥离 ToolRuntime 统一错误前缀及 Pi bash 中止尾标，还原命令在被终止前的实际输出。 */
function extractShellPartialOutput(rawOutput: string): string {
  let text = rawOutput
  if (text.startsWith('Tool execution failed: ')) {
    text = text.slice('Tool execution failed: '.length)
  }
  if (text === 'Command aborted' || text === 'aborted' || text === 'Tool execution cancelled') {
    return ''
  }
  if (text.endsWith('\n\nCommand aborted')) {
    text = text.slice(0, -'\n\nCommand aborted'.length)
  }
  return text.trimEnd()
}

function sliceUtf8Head(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

function sliceUtf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}
