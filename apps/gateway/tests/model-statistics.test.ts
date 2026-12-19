import { describe, expect, it } from 'vitest'
import type { TelemetryAttributes, TelemetrySpan } from '@keiko/protocol'
import { ModelStatisticsAccumulator } from '../src/infrastructure/telemetry/model-statistics.js'

interface SpanOptions {
  spanId: string
  name?: 'keiko.model.request' | 'keiko.model.compaction'
  statusCode?: TelemetrySpan['statusCode']
  endSeconds?: number | null
  attributes?: TelemetryAttributes
}

function createModelSpan(options: SpanOptions): TelemetrySpan {
  const endSeconds = options.endSeconds === undefined ? 1_700_000_010 : options.endSeconds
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
    startTime: [1_700_000_000, 0],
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
  it('按端到端 request_duration_ms 计算平均输出速度，避免隐藏推理或整包工具调用导致虚高', () => {
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1', 'provider/model-a')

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
    const accumulator = new ModelStatisticsAccumulator('main', 'sess_1', 'provider/model-a')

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
})
