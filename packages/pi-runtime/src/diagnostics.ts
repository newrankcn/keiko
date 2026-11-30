import type { RunFailureDiagnostic } from '@keiko/protocol'

/** 保留异常消息与 cause/聚合原因中的错误码；不序列化请求、响应或凭据对象，循环原因只读取一次。 */
export function formatErrorDetails(error: unknown): string {
  const seen = new Set<unknown>()
  const describe = (value: unknown, depth: number): string => {
    if (seen.has(value) || depth > 5) return ''
    seen.add(value)
    if (!value || typeof value !== 'object') return String(value)
    const detail = value as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown }
    const code = typeof detail.code === 'string' || typeof detail.code === 'number' ? String(detail.code) : ''
    const message = typeof detail.message === 'string' ? detail.message : 'Unknown error'
    const lines = [code && !message.includes(code) ? `${code}: ${message}` : message]
    const causes = detail.cause === undefined ? [] : [detail.cause]
    if (value instanceof AggregateError && Array.isArray(detail.errors)) causes.push(...detail.errors)
    for (const cause of causes) {
      const causeDetails = describe(cause, depth + 1)
      if (causeDetails) lines.push(`原因: ${causeDetails}`)
    }
    return lines.join('\n')
  }
  return describe(error, 0)
}

/** 诊断属于尽力而为的旁路；宿主日志不可用或回调抛错不得改变已提交的任务状态。 */
export function reportRunFailure(
  listener: ((diagnostic: RunFailureDiagnostic) => void) | undefined,
  diagnostic: RunFailureDiagnostic,
): void {
  try {
    listener?.(diagnostic)
  } catch {
    // 失败状态由存储事务决定，日志异常不能触发第二次收口。
  }
}
