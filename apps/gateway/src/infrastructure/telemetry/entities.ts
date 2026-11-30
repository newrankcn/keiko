import type { TelemetryAttributes, TelemetryQuery } from '@keiko/protocol'

/** 关联投影与查询共用白名单；业务 ID 只从宿主核验后的 Span 属性取得。 */
export const TELEMETRY_ENTITIES = [
  ['agent', 'keiko.agent.id', 'agentId'],
  ['session', 'keiko.session.id', 'sessionId'],
  ['run', 'keiko.run.id', 'runId'],
  ['model', 'keiko.model.attempt_id', 'modelAttemptId'],
  ['tool', 'keiko.tool.call_id', 'toolCallId'],
  ['extension', 'keiko.extension.id', 'extensionId'],
  ['extension_call', 'keiko.extension.request_id', 'extensionRequestId'],
] as const

/** 工具和模型调用以唯一 Run 为作用域；缺失或多 Run 时留空，不推断数组之间的配对。 */
export function entityScope(type: string, attributes: TelemetryAttributes): string {
  if (type !== 'tool' && type !== 'model') return ''
  const run = attributes['keiko.run.id']
  if (typeof run === 'string') return run
  if (Array.isArray(run)) {
    const first = run[0]
    if (typeof first === 'string' && first && run.every((id) => id === first)) return first
  }
  return ''
}

/** 调用 ID 单独筛选时跨 Run 搜索；指定 Run 后必须匹配该作用域。 */
export function entityQueryScope(type: string, query: TelemetryQuery): string | undefined {
  return type === 'tool' || type === 'model' ? query.runId : ''
}
