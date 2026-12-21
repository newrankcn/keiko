import type { SessionModelStatistics, TelemetrySpan } from '@keiko/protocol'

/** 未采集、已清除或观察不可用时保持未知，调用数仅表示实际取得的样本数。 */
export function emptyModelStatistics(): SessionModelStatistics {
  return {
    contextUsage: { contextTokens: null, measurement: null, inputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0 },
    performance: { averageFirstTokenMs: null, tokensPerSecond: null },
  }
}

/** 单次 Worker 查询的流式聚合器；不持久化副本、不读取业务库或回填缺失观察。 */
export class ModelStatisticsAccumulator {
  private readonly result = emptyModelStatistics()
  private meteredCalls = 0
  private latencySamples = 0
  private latencyTotal = 0
  private outputTotal = 0
  private requestDurationTotal = 0
  private latestUsage: { time: number; key: string } | undefined
  private latestContext: { time: number; key: string } | undefined

  constructor(private readonly agentId: string, private readonly sessionId: string, private readonly modelId: string | null) {}

  /** 仅统计宿主模型区间；失败样本可贡献已知用量，性能与上下文只取成功样本。 */
  add(span: TelemetrySpan): void {
    const attrs = span.attributes
    if (!span.endTime || span.scope.name !== '@keiko/pi-runtime' ||
        attrs['keiko.agent.id'] !== this.agentId || attrs['keiko.session.id'] !== this.sessionId ||
        !['keiko.model.request', 'keiko.model.compaction'].includes(span.name)) return
    const usage = this.result.contextUsage
    if (attrs['keiko.model.finish_reason'] === 'not_needed') return
    usage.modelCalls++
    const number = (key: string): number | null => {
      const value = attrs[key]
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
    }
    const input = number('gen_ai.usage.input_tokens')
    const cacheRead = number('keiko.model.cache_read_tokens')
    const cacheWrite = number('keiko.model.cache_write_tokens')
    if (input !== null && cacheRead !== null && cacheWrite !== null) {
      this.meteredCalls++
      usage.totalInputTokens = (usage.totalInputTokens ?? 0) + input
      usage.totalCacheReadTokens = (usage.totalCacheReadTokens ?? 0) + cacheRead
    }
    const reason = attrs['keiko.model.finish_reason']
    const success = span.statusCode !== 'ERROR' && attrs['keiko.error.code'] === undefined &&
      typeof reason === 'string' && reason !== 'error' && reason !== 'aborted'
    if (!success) return
    if (span.name === 'keiko.model.request') {
      const latency = number('keiko.model.first_token_ms')
      if (latency !== null) { this.latencySamples++; this.latencyTotal += latency }
      const output = number('gen_ai.usage.output_tokens'), duration = number('keiko.model.request_duration_ms')
      if (output !== null && output > 0 && duration !== null && duration > 0) {
        this.outputTotal += output; this.requestDurationTotal += duration
      }
    }
    const order = { time: span.endTime[0] * 1000 + span.endTime[1] / 1e6, key: `${span.context.traceId}:${span.context.spanId}` }
    const newer = (prior: typeof order | undefined) => !prior || order.time > prior.time || order.time === prior.time && order.key > prior.key
    if (span.name === 'keiko.model.request' && newer(this.latestUsage)) {
      this.latestUsage = order
      usage.inputTokens = input; usage.cacheReadTokens = cacheRead; usage.cacheWriteTokens = cacheWrite
    }
    if (newer(this.latestContext)) {
      this.latestContext = order
      usage.contextTokens = attrs['keiko.model.id'] === this.modelId
        ? number(span.name === 'keiko.model.compaction' ? 'keiko.model.context_tokens' : 'keiko.model.total_tokens') : null
      usage.measurement = usage.contextTokens === null ? null : span.name === 'keiko.model.compaction' ? 'estimate' : 'usage'
    }
  }

  /** 无有效样本保持 null；速度分子分母始终来自同一批请求的端到端输出与耗时。 */
  finish(): SessionModelStatistics {
    if (!this.meteredCalls) {
      this.result.contextUsage.totalInputTokens = null
      this.result.contextUsage.totalCacheReadTokens = null
    }
    this.result.performance.averageFirstTokenMs = this.latencySamples ? this.latencyTotal / this.latencySamples : null
    this.result.performance.tokensPerSecond = this.requestDurationTotal > 0 ? this.outputTotal * 1000 / this.requestDurationTotal : null
    return this.result
  }
}
