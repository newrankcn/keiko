import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { AlwaysOnSampler, TracerProvider, type SpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace'
import {
  NOOP_TELEMETRY_SPAN, type TelemetryAttributes, type TelemetryContext, type TelemetryPort,
  type TelemetrySpanHandle, type TelemetrySpanOptions,
} from '@keiko/protocol'
import { LocalSpanProcessor } from './span-processor.js'
import { contextData, prepareAttributes, markAttributeDrops, markEventAttributeDrops, markEventDrop, sdkContext, validContext } from './snapshot.js'

/** 每个宿主独立持有 SDK 和异步上下文，不注册全局 Provider，也不读取远程导出环境变量。 */
export class TelemetryObserver implements TelemetryPort {
  readonly processor: LocalSpanProcessor
  readonly provider: TracerProvider
  private readonly contexts = new AsyncLocalStorageContextManager().enable()
  private closed = false

  constructor(private readonly options: { enabled: boolean; version: string; serviceName: string; instanceId: string; exporter: SpanExporter; diagnostic: (code: string) => void }) {
    this.processor = new LocalSpanProcessor(options.exporter, options.diagnostic)
    this.provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': options.serviceName, 'service.version': options.version, 'service.instance.id': options.instanceId }),
      sampler: new AlwaysOnSampler(), spanProcessors: [this.processor], forceFlushTimeoutMillis: 3000,
      spanLimits: { attributeCountLimit: 64, attributeValueLengthLimit: 1024, eventCountLimit: 128, linkCountLimit: 128,
        attributePerEventCountLimit: 64, attributePerLinkCountLimit: 64 },
    })
  }

  /** 在本实例上下文创建观察；parent=null 新建 Trace，内部失败返回无操作句柄。 */
  startSpan(name: string, options: TelemetrySpanOptions = {}): TelemetrySpanHandle {
    if (!this.options.enabled || this.closed) return NOOP_TELEMETRY_SPAN
    try {
      let parent = options.parent === null ? ROOT_CONTEXT : this.contexts.active()
      if (options.parent && validContext(options.parent)) parent = trace.setSpanContext(ROOT_CONTEXT, sdkContext(options.parent))
      const inherited = trace.getSpan(parent) as unknown as { attributes?: TelemetryAttributes } | undefined
      const correlation: TelemetryAttributes = {}
      for (const key of ['keiko.agent.id', 'keiko.session.id', 'keiko.run.id', 'keiko.extension.id', 'keiko.extension.activation_id', 'keiko.extension.generation']) {
        const value = inherited?.attributes?.[key]
        if (value !== undefined) correlation[key] = value
      }
      const attributes = prepareAttributes({ ...correlation, ...options.attributes })
      const span = this.provider.getTracer(options.scope ?? 'keiko.gateway', this.options.version).startSpan(name, {
        kind: options.kind ? SpanKind[options.kind] : SpanKind.INTERNAL,
        attributes: attributes.attributes,
        links: options.links?.slice(0, 128).filter(validContext).map((item) => ({ context: sdkContext(item) })),
      }, parent)
      const ctx = trace.setSpan(parent, span), key = `${span.spanContext().traceId}:${span.spanContext().spanId}`
      markAttributeDrops(span, attributes.dropped)
      if (attributes.dropped) this.processor.refreshActive(key)
      let ended = false
      return {
        context: () => contextData(span.spanContext()),
        run: (operation) => this.contexts.with(ctx, operation),
        setAttributes: (input) => {
          if (ended) return
          try { const next = prepareAttributes(input); span.setAttributes(next.attributes); markAttributeDrops(span, next.dropped); this.processor.refreshActive(key) }
          catch { markAttributeDrops(span, Math.min(64, Object.keys(input ?? {}).length)); this.processor.refreshActive(key) }
        },
        addEvent: (eventName, input) => {
          if (ended) return
          try {
            const next = prepareAttributes(input), prior = lastEvent(span)
            span.addEvent(eventName, next.attributes)
            const event = lastEvent(span)
            if (event !== prior) markEventAttributeDrops(event, next.dropped)
            this.processor.refreshActive(key)
          } catch { markEventDrop(span); this.processor.refreshActive(key) }
        },
        end: (status = 'UNSET', code) => {
          if (ended) return
          ended = true
          try {
            if (code && /^[A-Z][A-Z0-9_]{0,127}$/.test(code)) span.setAttribute('keiko.error.code', code)
            span.setStatus({ code: SpanStatusCode[status], message: code && /^[A-Z][A-Z0-9_]{0,127}$/.test(code) ? code : undefined }); span.end()
          } catch { /* 终态观察只能尽力保存，不覆盖业务结果。 */ }
        },
      }
    } catch { this.processor.dropped++; this.options.diagnostic('TELEMETRY_SPAN_FAILED'); return NOOP_TELEMETRY_SPAN }
  }
  currentContext(): TelemetryContext | undefined {
    try { const value = trace.getSpanContext(this.contexts.active()); return value ? contextData(value) : undefined } catch { return undefined }
  }
  /** 恢复经过校验的观察上下文；操作自身的异常原样传播。 */
  withContext<T>(value: TelemetryContext | undefined, operation: () => T): T {
    if (!value || !validContext(value)) return operation()
    return this.contexts.with(trace.setSpanContext(ROOT_CONTEXT, sdkContext(value)), operation)
  }
  /** 幂等关闭 Provider 与 ALS；应用所有者负责总预算及 Worker 回收。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try { await this.provider.shutdown() }
    finally { this.contexts.disable() }
  }
}

/** API Tracer 也可能返回非记录句柄；只有 SDK 暴露事件数组时关联裁剪计数。 */
function lastEvent(span: object): object | undefined {
  const events = (span as Partial<ReadableSpan>).events
  if (!Array.isArray(events)) return undefined
  const event = events.at(-1)
  return event && typeof event === 'object' ? event : undefined
}
