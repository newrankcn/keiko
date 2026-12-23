import type { SessionModelStatistics, TelemetrySpan } from '@keiko/protocol'

/** 性能统计滑动窗口：仅取最近 20 次有效成功普通模型调用，避免长会话被早期样本稀释。 */
export const MODEL_PERFORMANCE_WINDOW = 20

interface ModelPerformanceSample {
  readonly startTimeMs: number
  readonly key: string
  readonly firstTokenMs: number | null
  readonly outputTokens: number | null
  readonly requestDurationMs: number | null
}

/** 未采集、已清除或观察不可用时保持未知，调用数仅表示实际取得的样本数。 */
export function emptyModelStatistics(): SessionModelStatistics {
  return {
    contextUsage: { contextTokens: null, measurement: null, inputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0 },
    performance: { averageFirstTokenMs: null, tokensPerSecond: null },
  }
}

/** 单次 Worker 查询的流式聚合器；支持克隆缓存基线并按最近 20 次窗口统计性能。 */
export class ModelStatisticsAccumulator {
  private readonly result = emptyModelStatistics()
  private meteredCalls = 0
  private performanceSamples: ModelPerformanceSample[] = []
  private latestUsage: { time: number; key: string } | undefined
  private latestContext: { time: number; key: string } | undefined

  constructor(private readonly agentId: string, private readonly sessionId: string, private readonly modelId: string | null) {}

  /** 复制当前聚合基线，供 Worker 缓存叠加内存未落盘 Span 而不污染缓存状态。 */
  clone(): ModelStatisticsAccumulator {
    const copy = new ModelStatisticsAccumulator(this.agentId, this.sessionId, this.modelId)
    Object.assign(copy.result.contextUsage, this.result.contextUsage)
    Object.assign(copy.result.performance, this.result.performance)
    copy.meteredCalls = this.meteredCalls
    copy.performanceSamples = this.performanceSamples.slice()
    copy.latestUsage = this.latestUsage ? { ...this.latestUsage } : undefined
    copy.latestContext = this.latestContext ? { ...this.latestContext } : undefined
    return copy
  }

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
    const spanKey = `${span.context.traceId}:${span.context.spanId}`
    if (span.name === 'keiko.model.request') {
      const firstTokenMs = number('keiko.model.first_token_ms')
      const output = number('gen_ai.usage.output_tokens')
      const duration = number('keiko.model.request_duration_ms')
      const hasThroughput = output !== null && output > 0 && duration !== null && duration > 0
      if (firstTokenMs !== null || hasThroughput) {
        this.recordPerformanceSample({
          startTimeMs: span.startTime[0] * 1000 + span.startTime[1] / 1e6,
          key: spanKey,
          firstTokenMs,
          outputTokens: hasThroughput ? output : null,
          requestDurationMs: hasThroughput ? duration : null,
        })
      }
    }
    const order = { time: span.endTime[0] * 1000 + span.endTime[1] / 1e6, key: spanKey }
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

  /** 无有效样本保持 null；性能仅取最近 20 次有效样本，速度分子分母来自同一批端到端请求。 */
  finish(): SessionModelStatistics {
    if (!this.meteredCalls) {
      this.result.contextUsage.totalInputTokens = null
      this.result.contextUsage.totalCacheReadTokens = null
    }
    let latencySamples = 0
    let latencyTotal = 0
    let outputTotal = 0
    let requestDurationTotal = 0
    for (const sample of this.performanceSamples) {
      if (sample.firstTokenMs !== null) {
        latencySamples++
        latencyTotal += sample.firstTokenMs
      }
      if (sample.outputTokens !== null && sample.requestDurationMs !== null) {
        outputTotal += sample.outputTokens
        requestDurationTotal += sample.requestDurationMs
      }
    }
    this.result.performance.averageFirstTokenMs = latencySamples ? latencyTotal / latencySamples : null
    this.result.performance.tokensPerSecond = requestDurationTotal > 0 ? outputTotal * 1000 / requestDurationTotal : null
    return this.result
  }

  /** 按 (startTimeMs, key) 降序维护最多 MODEL_PERFORMANCE_WINDOW 条样本。 */
  private recordPerformanceSample(sample: ModelPerformanceSample): void {
    const samples = this.performanceSamples
    let insertAt = samples.length
    for (let index = 0; index < samples.length; index += 1) {
      const current = samples[index]!
      if (current.key === sample.key) return
      if (sample.startTimeMs > current.startTimeMs || (sample.startTimeMs === current.startTimeMs && sample.key > current.key)) {
        insertAt = index
        break
      }
    }
    if (insertAt >= MODEL_PERFORMANCE_WINDOW) return
    samples.splice(insertAt, 0, sample)
    if (samples.length > MODEL_PERFORMANCE_WINDOW) samples.length = MODEL_PERFORMANCE_WINDOW
  }
}
