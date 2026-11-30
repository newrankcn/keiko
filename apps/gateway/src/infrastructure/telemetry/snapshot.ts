import { createTraceState, SpanKind, SpanStatusCode, type Attributes, type SpanContext } from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'
import type { TelemetryAttributes, TelemetryContext, TelemetrySpan, TelemetrySpanKind } from '@keiko/protocol'

const allowed = new Set([
  'service.name', 'service.version', 'service.instance.id', 'http.request.method', 'http.route', 'http.response.status_code',
  'keiko.agent.id', 'keiko.session.id', 'keiko.run.id', 'keiko.model.attempt_id', 'keiko.model.id', 'keiko.turn',
  'keiko.tool.call_id', 'keiko.tool.parent_call_id', 'keiko.tool.name', 'keiko.tool.segment',
  'keiko.extension.id', 'keiko.extension.activation_id', 'keiko.extension.generation', 'keiko.extension.method', 'keiko.extension.request_id',
  'keiko.channel.type', 'keiko.channel.account_id', 'keiko.channel.inbound_id', 'keiko.background.type',
  'keiko.run.status', 'keiko.pause', 'keiko.error.code', 'keiko.retry.phase', 'keiko.retry.attempt', 'keiko.retry.delay_ms',
  'keiko.model.request_duration_ms', 'keiko.model.first_token_ms', 'keiko.model.generation_duration_ms',
  'keiko.model.cache_read_tokens', 'keiko.model.cache_write_tokens', 'keiko.model.total_tokens', 'keiko.model.context_tokens',
  'keiko.model.finish_reason',
  'gen_ai.request.model', 'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens',
])
const safeScopes = new Set(['keiko.gateway', 'keiko.gateway.http', '@keiko/pi-runtime', 'keiko.channels', 'keiko.background', 'keiko.extension-host', '@keiko/extension-runtime'])
const kinds: TelemetrySpanKind[] = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']
export const MAX_SPAN_BYTES = 64 * 1024
export const spanKey = (span: TelemetrySpan) => `${span.context.traceId}:${span.context.spanId}`
export const milliseconds = (value: readonly [number, number]) => value[0] * 1000 + value[1] / 1e6
const localSnapshots = new WeakMap<ReadableSpan, TelemetrySpan>()
const attributeDrops = new WeakMap<object, number>()
const eventAttributeDrops = new WeakMap<object, number>()
const eventDrops = new WeakMap<object, number>()

/** 限制 UTF-8 字节与控制字符，不使用正文作为观察字段。 */
export function limitedText(value: string, max = 1024): string {
  return Buffer.from(value.replace(/[\u0000-\u001f\u007f]/g, '')).subarray(0, max).toString('utf8').replace(/\uFFFD$/, '')
}

interface SnapshotBudget { remaining: number }
function consume(budget: SnapshotBudget, bytes: number): void {
  budget.remaining -= bytes
  if (budget.remaining < 0) throw new Error('TELEMETRY_SPAN_TOO_LARGE')
}

/** 遍历白名单，逐字段扣预算；不会先复制任意数量的输入字段。 */
function cleanAttributes(input: Record<string, unknown> | undefined, budget: SnapshotBudget): { attributes: TelemetryAttributes & Attributes; dropped: number } {
  const attributes: TelemetryAttributes & Attributes = {}
  if (!input) return { attributes, dropped: 0 }
  let changed = 0
  for (const key of allowed) {
    if (!Object.hasOwn(input, key)) continue
    if (Object.keys(attributes).length >= 64) break
    const value = input[key]
    let safe: string | number | boolean | string[] | number[] | boolean[] | undefined
    let truncated = false
    if (typeof value === 'string') { safe = limitedText(value); if (safe !== value) truncated = true }
    else if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) safe = value
    else if (Array.isArray(value) && value.length) {
      const part = value.slice(0, 64)
      if (part.every((item) => typeof item === 'string')) {
        safe = part.map((item: string) => { const text = limitedText(item); if (text !== item) truncated = true; return text })
      } else if (part.every((item) => typeof item === 'number' && Number.isFinite(item))) safe = part as number[]
      else if (part.every((item) => typeof item === 'boolean')) safe = part as boolean[]
      if (value.length > 64) truncated = true
    }
    if (truncated) changed++
    if (safe !== undefined) { consume(budget, Buffer.byteLength(JSON.stringify(safe)) + key.length + 4); attributes[key] = safe }
  }
  return { attributes, dropped: Math.max(0, Object.keys(input).length - Object.keys(attributes).length) + changed }
}

/** SDK 写入与快照裁剪共用属性白名单，未知值省略。 */
export function safeAttributes(input: Record<string, unknown> | undefined): TelemetryAttributes & Attributes {
  return prepareAttributes(input).attributes
}

/** SDK 写入前的白名单裁剪保留计数，不能在快照阶段丢失这部分信息。 */
export function prepareAttributes(input: Record<string, unknown> | undefined): { attributes: TelemetryAttributes & Attributes; dropped: number } {
  return cleanAttributes(input, { remaining: MAX_SPAN_BYTES })
}
/** 累计在 SDK 写入前裁剪的属性，避免结束快照遗漏已发生的损失。 */
export function markAttributeDrops(span: object, count: number): void {
  if (count) attributeDrops.set(span, (attributeDrops.get(span) ?? 0) + count)
}
/** 事件对象留在 SDK 数组中时，按对象关联本地属性裁剪数。 */
export function markEventAttributeDrops(event: object | undefined, count: number): void {
  if (event && count) eventAttributeDrops.set(event, (eventAttributeDrops.get(event) ?? 0) + count)
}

/** 事件在进入 SDK 前被整项拒绝，单独记入本地事件丢失数。 */
export function markEventDrop(span: object): void { eventDrops.set(span, (eventDrops.get(span) ?? 0) + 1) }

/** 校验上下文只是观察关联，不接受零 ID、超长 tracestate 或任意附加字段。 */
export function validContext(value: unknown): value is TelemetryContext {
  if (!value || typeof value !== 'object') return false
  const item = value as TelemetryContext
  return /^[a-f0-9]{32}$/.test(item.traceId) && !/^0+$/.test(item.traceId) && /^[a-f0-9]{16}$/.test(item.spanId) && !/^0+$/.test(item.spanId) &&
    Number.isInteger(item.traceFlags) && item.traceFlags >= 0 && item.traceFlags <= 255 &&
    (item.traceState === undefined || typeof item.traceState === 'string' && item.traceState.length <= 512 && createTraceState(item.traceState).serialize() === item.traceState) &&
    (item.isRemote === undefined || typeof item.isRemote === 'boolean')
}
export function contextData(value: SpanContext): TelemetryContext {
  return { traceId: value.traceId, spanId: value.spanId, traceFlags: value.traceFlags,
    ...(value.traceState ? { traceState: value.traceState.serialize() } : {}), ...(value.isRemote === undefined ? {} : { isRemote: value.isRemote }) }
}
export function sdkContext(value: TelemetryContext): SpanContext {
  return { traceId: value.traceId, spanId: value.spanId, traceFlags: value.traceFlags,
    ...(value.traceState ? { traceState: createTraceState(value.traceState) } : {}), isRemote: value.isRemote }
}

/** 将 SDK 只读 Span 裁剪为版本化快照，保留标准上下文、schema 与原始时间精度。 */
export function snapshot(span: ReadableSpan): TelemetrySpan {
  const prior = localSnapshots.get(span)
  if (prior) return prior
  const budget = { remaining: MAX_SPAN_BYTES }
  const attrs = cleanAttributes(span.attributes, budget)
  const events = span.events.slice(0, 128).map((event, eventIndex) => {
    const attributes = cleanAttributes(event.attributes, budget)
    const name = limitedText(event.name, 128); consume(budget, Buffer.byteLength(name) + 128)
    return { eventIndex, name, time: [...event.time] as [number, number], attributes: attributes.attributes,
      droppedAttributesCount: event.droppedAttributesCount ?? 0, localDroppedAttributesCount: attributes.dropped + (eventAttributeDrops.get(event) ?? 0) }
  })
  const links = span.links.slice(0, 128).map((link) => {
    const attributes = cleanAttributes(link.attributes, budget); consume(budget, 256)
    return { context: contextData(link.context), attributes: attributes.attributes,
      droppedAttributesCount: link.droppedAttributesCount ?? 0, localDroppedAttributesCount: attributes.dropped }
  })
  const resourceAttributes = cleanAttributes(span.resource.attributes, budget)
  const resource = { attributes: resourceAttributes.attributes, schemaUrl: span.resource.schemaUrl && limitedText(span.resource.schemaUrl),
    localDroppedAttributesCount: resourceAttributes.dropped }

  return {
    version: 1, context: contextData(span.spanContext()), parentContext: span.parentSpanContext ? contextData(span.parentSpanContext) : null,
    name: limitedText(span.name, 256), kind: kinds[span.kind] ?? 'INTERNAL', statusCode: span.status.code === SpanStatusCode.ERROR ? 'ERROR' : span.status.code === SpanStatusCode.OK ? 'OK' : 'UNSET',
    statusDescription: span.status.message && /^[A-Z][A-Z0-9_]{0,127}$/.test(span.status.message) ? span.status.message : undefined,
    startTime: [span.startTime[0], span.startTime[1]], endTime: span.ended ? [span.endTime[0], span.endTime[1]] : null, duration: [span.duration[0], span.duration[1]], resource,
    scope: { name: safeScopes.has(span.instrumentationScope.name) ? span.instrumentationScope.name : 'keiko.gateway',
      version: span.instrumentationScope.version, schemaUrl: span.instrumentationScope.schemaUrl, attributes: {} },
    attributes: attrs.attributes, events, links,
    dropped: { attributes: span.droppedAttributesCount, events: span.droppedEventsCount, links: span.droppedLinksCount },
    localDropped: { attributes: attrs.dropped + (attributeDrops.get(span) ?? 0),
      events: Math.max(0, span.events.length - events.length) + (eventDrops.get(span) ?? 0), links: Math.max(0, span.links.length - links.length) },
  }
}

/** 入队后深冻结独立快照；查询或 Exporter 不能修改待写事实，SDK 原对象不受影响。 */
export function freezeSnapshot(span: TelemetrySpan): void {
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  freeze(span)
}

/** 本地批处理仍向标准 SpanExporter 传递 ReadableSpan，不创建新的 SDK Span。 */
export function readable(value: TelemetrySpan): ReadableSpan {
  const span: ReadableSpan = {
    name: value.name, kind: SpanKind[value.kind], spanContext: () => sdkContext(value.context),
    parentSpanContext: value.parentContext ? sdkContext(value.parentContext) : undefined,
    startTime: [...value.startTime], endTime: value.endTime ? [...value.endTime] : [0, 0], duration: [...value.duration], ended: value.endTime !== null,
    status: { code: SpanStatusCode[value.statusCode], message: value.statusDescription }, attributes: value.attributes as Attributes,
    resource: resourceFromAttributes(value.resource.attributes as Attributes, { schemaUrl: value.resource.schemaUrl }),
    instrumentationScope: { name: value.scope.name, version: value.scope.version, schemaUrl: value.scope.schemaUrl },
    events: value.events.map((event) => ({ name: event.name, time: [...event.time], attributes: event.attributes as Attributes, droppedAttributesCount: event.droppedAttributesCount })),
    links: value.links.map((link) => ({ context: sdkContext(link.context), attributes: link.attributes as Attributes, droppedAttributesCount: link.droppedAttributesCount })),
    droppedAttributesCount: value.dropped.attributes, droppedEventsCount: value.dropped.events, droppedLinksCount: value.dropped.links,
  }
  localSnapshots.set(span, value)
  return span
}

/** 从远端快照导入前重新验证并裁剪，资源身份由父进程覆盖，不信任自报服务身份。 */
export function importedSpan(value: TelemetrySpan, resource: TelemetrySpan['resource'], extensionId?: string): TelemetrySpan | undefined {
  if (value?.version !== 1 || !validContext(value.context) || value.parentContext !== null && (!validContext(value.parentContext) || value.parentContext.traceId !== value.context.traceId) || !value.endTime ||
    !Array.isArray(value.startTime) || !Array.isArray(value.endTime) || !Array.isArray(value.duration) ||
    ![value.startTime, value.endTime, value.duration].every((item) => item.length === 2 && Number.isSafeInteger(item[0]) && item[0] >= 0 && Number.isInteger(item[1]) && item[1] >= 0 && item[1] < 1e9) ||
    !value.resource || !value.scope ||
    (value.resource.localDroppedAttributesCount !== undefined && (!Number.isSafeInteger(value.resource.localDroppedAttributesCount) || value.resource.localDroppedAttributesCount < 0)) ||
    !Array.isArray(value.events) || !Array.isArray(value.links) || !value.attributes ||
    !kinds.includes(value.kind) || !['UNSET', 'OK', 'ERROR'].includes(value.statusCode) || typeof value.name !== 'string' ||
    !value.dropped || !value.localDropped ||
    !(['attributes', 'events', 'links'] as const).every((key) => Number.isSafeInteger(value.dropped[key]) && value.dropped[key] >= 0 && Number.isSafeInteger(value.localDropped[key]) && value.localDropped[key] >= 0) ||
    !value.events.every((event, index) => (index === 0 || event.eventIndex > value.events[index - 1]!.eventIndex) && Number.isSafeInteger(event.droppedAttributesCount) && event.droppedAttributesCount >= 0 &&
      (event.localDroppedAttributesCount === undefined || Number.isSafeInteger(event.localDroppedAttributesCount) && event.localDroppedAttributesCount >= 0) && Number.isSafeInteger(event.eventIndex) && event.eventIndex >= 0 && typeof event.name === 'string' && Array.isArray(event.time) && event.time.length === 2 &&
      Number.isSafeInteger(event.time[0]) && event.time[0] >= 0 && Number.isInteger(event.time[1]) && event.time[1] >= 0 && event.time[1] < 1e9) ||
    !value.links.every((link) => validContext(link.context) && Number.isSafeInteger(link.droppedAttributesCount) && link.droppedAttributesCount >= 0 &&
      (link.localDroppedAttributesCount === undefined || Number.isSafeInteger(link.localDroppedAttributesCount) && link.localDroppedAttributesCount >= 0)) ||
    Buffer.byteLength(JSON.stringify(value)) > MAX_SPAN_BYTES) return undefined
  const safe = snapshot({ ...readable(value) })
  return { ...safe, localDropped: { attributes: value.localDropped.attributes + safe.localDropped.attributes,
    events: value.localDropped.events + safe.localDropped.events, links: value.localDropped.links + safe.localDropped.links },
    events: safe.events.map((event, index) => ({ ...event, eventIndex: value.events[index]!.eventIndex,
      localDroppedAttributesCount: Math.max(0, value.events[index]?.localDroppedAttributesCount ?? 0) + (event.localDroppedAttributesCount ?? 0) })),
    links: safe.links.map((link, index) => ({ ...link,
      localDroppedAttributesCount: (value.links[index]?.localDroppedAttributesCount ?? 0) + (link.localDroppedAttributesCount ?? 0) })),
    resource: { ...resource, localDroppedAttributesCount: (safe.resource.localDroppedAttributesCount ?? 0) + (value.resource.localDroppedAttributesCount ?? 0) },
    scope: { ...safe.scope, localDroppedAttributesCount: Object.keys(value.scope.attributes ?? {}).length },
    attributes: { ...safeAttributes(safe.attributes), ...(extensionId ? { 'keiko.extension.id': extensionId } : {}) } }
}

/** 通道已校验封闭包络；此处仅提取 W3C 观察上下文，不读取 Baggage。 */
export function carrierContext(carrier?: import('@keiko/protocol').TelemetryCarrier): TelemetryContext | undefined {
  if (!carrier) return undefined
  const match = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(carrier.traceparent)
  if (!match) return undefined
  const context = { traceId: match[1]!, spanId: match[2]!, traceFlags: parseInt(match[3]!, 16), isRemote: true,
    ...(carrier.tracestate ? { traceState: carrier.tracestate } : {}) }
  return validContext(context) ? context : undefined
}
