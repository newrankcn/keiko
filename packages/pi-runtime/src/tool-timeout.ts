import { MAX_TOOL_TIMEOUT_MS, type ToolCall } from '@keiko/protocol'

/** 仅内置命令工具使用秒级 timeout 参数，不解释 MCP 或扩展的同名业务字段。 */
export function isShellTool(name: string): boolean {
  return name === 'bash' || name === 'powershell'
}

/**
 * 合并配置、30 分钟硬上限与 Shell 的秒级 timeout；未指定参数时使用宿主限额。
 * 参数解析失败或时限非法时保留宿主限额，由工具分发前的参数校验返回稳定错误。
 */
export function resolveToolTimeoutMs(configuredTimeoutMs: number, call?: ToolCall): number {
  const timeoutMs = Math.min(configuredTimeoutMs, MAX_TOOL_TIMEOUT_MS)
  if (!call || !isShellTool(call.name)) return timeoutMs
  let input: unknown
  try { input = JSON.parse(call.arguments || '{}') }
  catch { return timeoutMs }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return timeoutMs
  const requested = (input as Record<string, unknown>).timeout
  return typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? Math.min(timeoutMs, requested * 1_000)
    : timeoutMs
}
