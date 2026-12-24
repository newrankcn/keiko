import { describe, expect, it } from 'vitest'
import type { TelemetryAttributes, TelemetrySpan } from '@keiko/protocol'
import { MODEL_PERFORMANCE_WINDOW, ModelStatisticsAccumulator } from '../src/infrastructure/telemetry/model-statistics.js'

interface SpanOptions {
  spanId: string
  name?: 'keiko.model.request' | 'keiko.model.compaction'
  statusCode?: TelemetrySpan['statusCode']
  startSeconds?: number
  endSeconds?: number | null
  attributes?: TelemetryAttributes
}

function createModelSpan(options: SpanOptions): TelemetrySpan {
  const startSeconds = options.startSeconds ?? 1_700_000_000
  const endSeconds = options.endSeconds === undefined ? startSeconds + 10 : options.endSeconds
  return {
    version: 1,
    context: {
      traceId: '11111111111111111111111111111111',
      spanId: options.spanId,
      traceFlags: 1,
    },
    parentContext: null,
    name: options.name ?? 'keiko.model.request',
    kind: 'CLIENT',
    statusCode: options.statusCode ?? 'UNSET',
    startTime: [startSeconds, 0],
    endTime: endSeconds === null ? null : [endSeconds, 0],
    duration: [10, 0],
    resource: { attributes: {} },
    scope: { name: '@keiko/pi-runtime', attributes: {} },
    attributes: {
      'keiko.agent.id': 'main',
      'keiko.session.id': 'sess_1',
      'keiko.model.id': 'provider/model-a',
      'keiko.model.finish_reason': 'stop',
      ...options.attributes,
    },
    events: [],
    links: [],
    dropped: { attributes: 0, events: 0, links: 0 },
    localDropped: { attributes: 0, events: 0, links: 0 },
  }
}

describe('ModelStatisticsAccumulator', () => {
  it('切换模型后沿用会话最近有效用量，收到新计量后更新，两种模型继续共用性能窗口', () => {
    const baseline = new ModelStatisticsAccumulator('main', 'sess_1')
    baseline.add(createModelSpan({
      spanId: '0000000000000031',
      attributes: {
        'gen_ai.usage.input_tokens': 120,
        'gen_ai.usage.output_tokens': 20,
        'keiko.model.total_tokens': 140,
        'keiko.model.cache_read_tokens': 80,
        'keiko.model.cache_write_tokens': 0,
        'keiko.model.first_token_ms': 450,
        'keiko.model.request_duration_ms': 1_000,
      },
    }))
    const previous = baseline.finish()
    expect(previous.contextUsage).toMatchObject({ contextTokens: 140, measurement: 'usage',
      inputTokens: 120, cacheReadTokens: 80, cacheWriteTokens: 0 })
    expect(previous.performance).toEqual({ averageFirstTokenMs: 450, tokensPerSecond: 20 })

    // 切换时复用同一会话的积累；模拟在已落盘基线上叠加新模型的待写 Span。
    const switched = baseline.clone()
    expect(switched.finish()).toEqual(previous)
    switched.add(createModelSpan({
      spanId: '0000000000000032',
      startSeconds: 1_700_000_020,
      attributes: { 'keiko.model.id': 'provider/model-b' },
    }))
    expect(switched.finish()).toEqual({ ...previous, contextUsage: { ...previous.contextUsage, modelCalls: 2 } })

    switched.add(createModelSpan({
      spanId: '0000000000000033',
      startSeconds: 1_700_000_030,
      attributes: {
        'keiko.model.id': 'provider/model-b',
        'gen_ai.usage.input_tokens': 160,
        'gen_ai.usage.output_tokens': 100,
        'keiko.model.total_tokens': 260,
        'keiko.model.cache_read_tokens': 0,
        'keiko.model.cache_write_tokens': 5,
        'keiko.model.first_token_ms': 650,
        'keiko.model.request_duration_ms': 2_000,
      },
    }))
    expect(switched.finish()).toEqual({
      contextUsage: { contextTokens: 260, measurement: 'usage', inputTokens: 160, cacheReadTokens: 0,
        cacheWriteTokens: 5, totalInputTokens: 280, totalCacheReadTokens: 80, modelCalls: 3 },
      performance: { averageFirstTokenMs: 550, tokensPerSecond: 40 },
    })
    expect(baseline.finish().contextUsage).toMatchObject({ contextTokens: 140, modelCalls: 1 })
  })

  it('乱序样本不覆盖较晚的压缩估算或完整输入计量，缺值及失败不清空最近值', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1')
    accumulator.add(createModelSpan({
      spanId: '0000000000000043', startSeconds: 1_700_000_030, name: 'keiko.model.compaction',
      attributes: { 'keiko.model.id': 'provider/model-b', 'keiko.model.context_tokens': 50 },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000042', startSeconds: 1_700_000_020,
      attributes: { 'keiko.model.total_tokens': 200, 'gen_ai.usage.input_tokens': 150,
        'keiko.model.cache_read_tokens': 90, 'keiko.model.cache_write_tokens': 0 },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000041', startSeconds: 1_700_000_010,
      attributes: { 'keiko.model.total_tokens': 140, 'gen_ai.usage.input_tokens': 100,
        'keiko.model.cache_read_tokens': 30, 'keiko.model.cache_write_tokens': 5 },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000044', startSeconds: 1_700_000_040,
      attributes: { 'keiko.model.id': 'provider/model-b', 'gen_ai.usage.input_tokens': 90,
        'keiko.model.cache_read_tokens': 0 },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000045', startSeconds: 1_700_000_050, statusCode: 'ERROR',
      attributes: { 'keiko.model.total_tokens': 600, 'gen_ai.usage.input_tokens': 500,
        'keiko.model.cache_read_tokens': 20, 'keiko.model.cache_write_tokens': 0, 'keiko.model.finish_reason': 'error' },
    }))

    expect(accumulator.finish().contextUsage).toEqual({ contextTokens: 50, measurement: 'estimate',
      inputTokens: 150, cacheReadTokens: 90, cacheWriteTokens: 0,
      totalInputTokens: 750, totalCacheReadTokens: 140, modelCalls: 5 })
  })

  it('无有效样本时保持未知，不采用其他会话的计量', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1')
    accumulator.add(createModelSpan({
      spanId: '0000000000000051',
      attributes: { 'keiko.model.total_tokens': -1 },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000052',
      attributes: { 'keiko.session.id': 'sess_2', 'keiko.model.total_tokens': 800,
        'gen_ai.usage.input_tokens': 600, 'keiko.model.cache_read_tokens': 300, 'keiko.model.cache_write_tokens': 0 },
    }))
    expect(accumulator.finish()).toEqual({
      contextUsage: { contextTokens: null, measurement: null, inputTokens: null, cacheReadTokens: null,
        cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 1 },
      performance: { averageFirstTokenMs: null, tokensPerSecond: null },
    })
  })

  it('按端到端 request_duration_ms 计算平均输出速度，避免隐藏推理或整包工具调用导致虚高', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1')

    // 隐藏推理/整包工具调用场景：思考 8s 输出 1280 token，但可见生成阶段仅 4ms
    accumulator.add(createModelSpan({
      spanId: '0000000000000001',
      endSeconds: 1_700_000_010,
      attributes: {
        'gen_ai.usage.output_tokens': 1280,
        'keiko.model.first_token_ms': 8000,
        'keiko.model.generation_duration_ms': 4,
        'keiko.model.request_duration_ms': 8004,
      },
    }))

    // 正常流式输出场景：首字 1s，整次请求 2s，输出 200 token
    accumulator.add(createModelSpan({
      spanId: '0000000000000002',
      endSeconds: 1_700_000_020,
      attributes: {
        'gen_ai.usage.output_tokens': 200,
        'keiko.model.first_token_ms': 1000,
        'keiko.model.generation_duration_ms': 1000,
        'keiko.model.request_duration_ms': 2000,
      },
    }))

    const stats = accumulator.finish()
    expect(stats.performance.averageFirstTokenMs).toBe(4500)
    // 累计输出 (1280 + 200) / 累计端到端耗时 (8004 + 2000)ms
    expect(stats.performance.tokensPerSecond).toBeCloseTo((1480 * 1000) / 10004, 6)
  })

  it('跳过缺失用量、缺失或零请求耗时、失败及压缩样本，且首段延迟与速度独立筛选', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1')

    // 只有首段延迟、缺少输出用量：计入 averageFirstTokenMs，不计入 tokensPerSecond
    accumulator.add(createModelSpan({
      spanId: '0000000000000011',
      attributes: {
        'keiko.model.first_token_ms': 600,
        'keiko.model.request_duration_ms': 1200,
      },
    }))

    // 只有输出用量和 request_duration_ms、缺少 first_token_ms（如无可见 delta）：仍计入 tokensPerSecond
    accumulator.add(createModelSpan({
      spanId: '0000000000000012',
      attributes: {
        'gen_ai.usage.output_tokens': 300,
        'keiko.model.request_duration_ms': 3000,
      },
    }))

    // request_duration_ms 为 0 或缺失：跳过
    accumulator.add(createModelSpan({
      spanId: '0000000000000013',
      attributes: {
        'gen_ai.usage.output_tokens': 500,
        'keiko.model.request_duration_ms': 0,
      },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000014',
      attributes: {
        'gen_ai.usage.output_tokens': 500,
        'keiko.model.generation_duration_ms': 100,
      },
    }))

    // 失败、中止、压缩与未结束 Span：不计入性能统计
    accumulator.add(createModelSpan({
      spanId: '0000000000000015',
      statusCode: 'ERROR',
      attributes: {
        'keiko.model.finish_reason': 'error',
        'gen_ai.usage.output_tokens': 999,
        'keiko.model.first_token_ms': 10,
        'keiko.model.request_duration_ms': 100,
      },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000016',
      name: 'keiko.model.compaction',
      attributes: {
        'gen_ai.usage.output_tokens': 999,
        'keiko.model.first_token_ms': 10,
        'keiko.model.request_duration_ms': 100,
      },
    }))
    accumulator.add(createModelSpan({
      spanId: '0000000000000017',
      endSeconds: null,
      attributes: {
        'gen_ai.usage.output_tokens': 999,
        'keiko.model.request_duration_ms': 100,
      },
    }))

    const stats = accumulator.finish()
    expect(stats.performance.averageFirstTokenMs).toBe(600)
    expect(stats.performance.tokensPerSecond).toBe(100)
  })

  it('performance 仅统计最近 20 次有效成功请求，而 contextUsage 保留全窗口累计', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1')
    expect(MODEL_PERFORMANCE_WINDOW).toBe(20)

    // 先写入 5 条早期较慢样本（t = 1..5，首字 5000ms，输出 100 token / 10s = 10 tok/s）
    for (let i = 1; i <= 5; i += 1) {
      accumulator.add(createModelSpan({
        spanId: String(i).padStart(16, '0'),
        startSeconds: 1_700_000_000 + i * 10,
        endSeconds: 1_700_000_000 + i * 10 + 5,
        attributes: {
          'gen_ai.usage.input_tokens': 100,
          'keiko.model.cache_read_tokens': 50,
          'keiko.model.cache_write_tokens': 0,
          'gen_ai.usage.output_tokens': 100,
          'keiko.model.first_token_ms': 5000,
          'keiko.model.request_duration_ms': 10_000,
          'keiko.model.total_tokens': 200,
        },
      }))
    }

    // 再乱序写入 20 条较新较快样本（t = 6..25，首字 500ms，输出 200 token / 2s = 100 tok/s）
    const recentOrder = Array.from({ length: 20 }, (_, idx) => 25 - idx)
    for (const seq of recentOrder) {
      accumulator.add(createModelSpan({
        spanId: String(seq).padStart(16, '0'),
        startSeconds: 1_700_000_000 + seq * 10,
        endSeconds: 1_700_000_000 + seq * 10 + 2,
        attributes: {
          'gen_ai.usage.input_tokens': 100,
          'keiko.model.cache_read_tokens': 80,
          'keiko.model.cache_write_tokens': 0,
          'gen_ai.usage.output_tokens': 200,
          'keiko.model.first_token_ms': 500,
          'keiko.model.request_duration_ms': 2_000,
          'keiko.model.total_tokens': 300,
        },
      }))
    }

    const stats = accumulator.finish()
    expect(stats.performance.averageFirstTokenMs).toBe(500)
    expect(stats.performance.tokensPerSecond).toBe(100)
    // contextUsage 保持保留期全量累计语义（25 次调用）
    expect(stats.contextUsage.modelCalls).toBe(25)
    expect(stats.contextUsage.totalInputTokens).toBe(25 * 100)
    expect(stats.contextUsage.totalCacheReadTokens).toBe(5 * 50 + 20 * 80)
  })

  it('clone 复制的聚合器叠加未落盘样本时不污染原基线', () => {
    const baseline = new ModelStatisticsAccumulator('main', 'sess_1')
    baseline.add(createModelSpan({
      spanId: '0000000000000001',
      startSeconds: 1_700_000_010,
      attributes: {
        'gen_ai.usage.output_tokens': 100,
        'keiko.model.first_token_ms': 400,
        'keiko.model.request_duration_ms': 1_000,
      },
    }))

    const overlaid = baseline.clone()
    overlaid.add(createModelSpan({
      spanId: '0000000000000002',
      startSeconds: 1_700_000_020,
      attributes: {
        'gen_ai.usage.output_tokens': 300,
        'keiko.model.first_token_ms': 800,
        'keiko.model.request_duration_ms': 1_000,
      },
    }))

    const overlaidStats = overlaid.finish()
    expect(overlaidStats.performance.averageFirstTokenMs).toBe(600)
    expect(overlaidStats.performance.tokensPerSecond).toBe(200)
    expect(overlaidStats.contextUsage.modelCalls).toBe(2)

    const baselineStats = baseline.finish()
    expect(baselineStats.performance.averageFirstTokenMs).toBe(400)
    expect(baselineStats.performance.tokensPerSecond).toBe(100)
    expect(baselineStats.contextUsage.modelCalls).toBe(1)
  })
})
