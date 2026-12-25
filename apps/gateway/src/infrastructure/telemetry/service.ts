import type { ExtensionActivationIdentity, ExtensionHostMethod } from '@keiko/protocol/extension/host'
import { createHash } from 'node:crypto'
import type {
  SessionModelStatistics, TelemetryContext, TelemetryEventPage, TelemetryPort, TelemetryQuery, TelemetrySpan, TelemetrySpanHandle,
  TelemetrySpanOptions, TelemetrySpanPage, TelemetryStatus, TelemetryTrace, TelemetryTracePage, TraceQueryPort,
} from '@keiko/protocol'
import { emptyModelStatistics } from './model-statistics.js'
import { LocalSpanExporter } from './local-exporter.js'
import { TelemetryObserver } from './observer.js'
import { TelemetryStorageClient } from './storage-client.js'
import { importedSpan, milliseconds, spanKey } from './snapshot.js'
import { entityQueryScope, entityScope, TELEMETRY_ENTITIES } from './entities.js'

/** 观测的应用所有者：SDK、受限存储线程和查询服务统一关闭，不参与业务恢复决策。 */
export class SystemTelemetry implements TelemetryPort, TraceQueryPort {
  readonly observer: TelemetryObserver
  private readonly store: TelemetryStorageClient
  private stopping?: Promise<void>
  private readonly lastDiagnosticAt = new Map<string, number>()
  private readers = 0

  constructor(private readonly options: { file: string; enabled: boolean; historyDays: number; version: string; instanceId: string;
    diagnostic: (code: string) => void }) {
    const diagnostic = (code: string, detail?: string) => {
      const now = Date.now()
      const last = this.lastDiagnosticAt.get(code) ?? 0
      if (now - last < 10_000) return
      this.lastDiagnosticAt.set(code, now)
      try { options.diagnostic(detail ? `${code}: ${detail}` : code) } catch { /* 诊断旁路不影响观察和业务。 */ }
    }
    this.store = new TelemetryStorageClient(options, diagnostic)
    this.observer = new TelemetryObserver({ enabled: options.enabled, version: options.version, serviceName: 'keiko-gateway',
      instanceId: options.instanceId, exporter: new LocalSpanExporter(this.store), diagnostic })
  }
  /** 观测不可用只降级，不阻断业务就绪。 */
  start(): Promise<void> { return this.store.start() }
  startSpan(name: string, options?: TelemetrySpanOptions): TelemetrySpanHandle { return this.observer.startSpan(name, options) }
  currentContext(): TelemetryContext | undefined { return this.observer.currentContext() }
  withContext<T>(context: TelemetryContext | undefined, operation: () => T): T { return this.observer.withContext(context, operation) }
  status(): TelemetryStatus {
    return { enabled: this.options.enabled, storage: this.store.state, reasonCode: this.store.reasonCode,
      queueSpans: this.observer.processor.size, queueBytes: this.observer.processor.bytes,
      droppedSpans: this.observer.processor.dropped, droppedActiveSpans: this.observer.processor.droppedActive }
  }

  /** 只接纳已核验宿主/激活身份的结束观察，清除远端自报的业务归属。 */
  importSpans(spans: readonly TelemetrySpan[], hostId: string, resolveRequest: (id: string) => { scope: ExtensionActivationIdentity; method: ExtensionHostMethod } | undefined): void {
    if (!this.options.enabled || spans.length > 256) return
    for (const value of spans) {
      try {
        const requestId = value.attributes?.['keiko.extension.request_id']
        const request = typeof requestId === 'string' ? resolveRequest(requestId) : undefined
        if (!request || value.attributes['keiko.extension.method'] !== request.method) { this.observer.processor.dropped++; continue }
        const { extensionId, activationId, generation } = request.scope
        if (value.name !== 'keiko.extension.call' || !['keiko.extension-host', '@keiko/extension-runtime'].includes(value.scope?.name) ||
          value.scope.version !== this.options.version || value.scope.schemaUrl !== undefined ||
          !['extension.activate', 'extension.configure', 'invoke', 'extension.invoke'].includes(String(value.attributes['keiko.extension.method'])) ||
          typeof value.attributes['keiko.extension.request_id'] !== 'string' || !/^[a-f0-9-]{36}$/.test(value.attributes['keiko.extension.request_id'])) {
          this.observer.processor.dropped++; continue
        }
        const span = importedSpan(value, { attributes: { 'service.name': 'keiko-extension-host', 'service.version': this.options.version, 'service.instance.id': hostId } }, extensionId)
        if (!span) { this.observer.processor.dropped++; continue }
        span.attributes['keiko.extension.id'] = extensionId
        span.attributes['keiko.extension.activation_id'] = activationId
        span.attributes['keiko.extension.generation'] = generation
        const extensionFields = new Set(['keiko.extension.id', 'keiko.extension.activation_id', 'keiko.extension.generation', 'keiko.extension.method', 'keiko.extension.request_id', 'keiko.error.code'])
        for (const key of Object.keys(span.attributes)) if (!extensionFields.has(key)) { delete span.attributes[key]; span.localDropped.attributes++ }
        // 首版宿主只发调用区间，不接纳业务扩展自报的任意事件名或属性。
        span.localDropped.events += span.events.length; span.events = []
        span.links = span.links.map((link) => ({ ...link, attributes: {},
          localDroppedAttributesCount: (link.localDroppedAttributesCount ?? 0) + Object.keys(link.attributes).length }))
        this.observer.processor.accept(span)
      } catch { this.observer.processor.dropped++ /* 单条无效观察不破坏扩展业务通道。 */ }
    }
  }

  /** 查询准入先于活动快照，避免并发请求在 Worker 背压前复制大量快照。 */
  list(input: TelemetryQuery = {}): Promise<TelemetryTracePage> { return this.read(() => this.listPage(input)) }
  getTrace(traceId: string, after?: string, limit = 100, runId?: string): Promise<TelemetrySpanPage | null> {
    return this.read(() => this.tracePage(traceId, after, limit, runId))
  }
  getEvents(traceId: string, spanId: string, after = -1, limit = 100): Promise<TelemetryEventPage | null> {
    return this.read(() => this.eventPage(traceId, spanId, after, limit))
  }

  /** 严格读取区分观察忙态与真实空样本；对话快照和扩展仍默认使用降级结果。 */
  async sessionStatistics(agentId: string, sessionId: string, { throwOnError = false } = {}): Promise<SessionModelStatistics> {
    try {
      return await this.read(async () => {
        await this.store.start()
        if (this.store.state === 'absent') return emptyModelStatistics()
        const memory = this.observer.processor.views().filter((span) => span.endTime !== null &&
          span.attributes['keiko.agent.id'] === agentId && span.attributes['keiko.session.id'] === sessionId &&
          ['keiko.model.request', 'keiko.model.compaction'].includes(span.name))
        return this.store.request<SessionModelStatistics>('sessionStatistics', { agentId, sessionId, memory })
      })
    } catch (cause) {
      if (!throwOnError) return emptyModelStatistics()
      if ((cause as { code?: unknown } | null)?.code === 'TELEMETRY_BUSY') throw cause
      throw Object.assign(new Error('TELEMETRY_UNAVAILABLE', { cause }), { code: 'TELEMETRY_UNAVAILABLE' })
    }
  }

  private async read<T>(operation: () => Promise<T>): Promise<T> {
    // 不排队；为唯一写批次、清除和关闭留出 RPC 容量。
    if (this.readers >= 8) throw Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY' })
    this.readers++
    try { return await operation() } finally { this.readers-- }
  }

  private async listPage(input: TelemetryQuery): Promise<TelemetryTracePage> {
    const now = Date.now(), query = normalizeQuery(input, this.options.historyDays, now)
    const signature = fingerprint({ ...input, cursor: undefined, limit: undefined })
    const boundary = decodeCursor(input.cursor, `list:${signature}`)
    const allMemory = this.observer.processor.views()
    const memoryMatches = [...new Set(allMemory.filter((span) => matches(span, query)).map((span) => span.context.traceId))]
    const memory = allMemory.filter((span) => memoryMatches.includes(span.context.traceId))
    const persisted = await this.store.request<{ traces: TelemetryTrace[]; known: string[] }>('list', { ...query, boundary, memoryMatches,
      memoryKeys: memory.map((span) => ({ traceId: span.context.traceId, spanId: span.context.spanId })) })
    const known = new Set(persisted.known)
    const summaries = new Map(persisted.traces.map((trace) => [trace.traceId, trace]))
    for (const [id, values] of group(memory)) {
      const current = summarize(values)
      const prior = summaries.get(id)
      if (prior) summaries.set(id, { ...prior, active: prior.active || current.active, startTime: Math.min(prior.startTime, current.startTime),
        endTime: current.active ? null : Math.max(prior.endTime ?? 0, current.endTime ?? 0), spanCount: prior.spanCount + values.filter((span) => !known.has(spanKey(span))).length, errorCount: prior.errorCount + values.filter((span) => !known.has(spanKey(span)) && span.statusCode === 'ERROR').length })
      else summaries.set(id, current)
    }
    const rows = [...summaries.values()].filter((item) => !boundary || item.startTime < boundary[0] || item.startTime === boundary[0] && item.traceId < boundary[1])
      .sort((a, b) => b.startTime - a.startTime || b.traceId.localeCompare(a.traceId))
    const selected = rows.slice(0, query.limit), last = selected.at(-1)
    return { traces: selected, nextCursor: rows.length > query.limit! && last ? cursor(`list:${signature}`, last.startTime, last.traceId) : null }
  }

  private async tracePage(traceId: string, after?: string, limit = 100, runId?: string): Promise<TelemetrySpanPage | null> {
    if (!/^[a-f0-9]{32}$/.test(traceId)) invalid()
    pageLimit(limit)
    const signature = `trace:${traceId}:${runId ?? ''}`
    const boundary = decodeCursor(after, signature)
    await this.store.start()
    const memory = this.observer.processor.views().filter((span) => span.context.traceId === traceId)
    const stored = this.store.state === 'absent' ? { trace: null, spans: [], known: [], memoryVisibility: [] } :
      await this.store.request<{ trace: TelemetryTrace | null; spans: TelemetrySpan[]; known: string[]; memoryVisibility: { id: string; related: boolean }[] }>('trace',
        { traceId, runId, boundary, limit, memoryEdges: memory.map((span) => ({ id: span.context.spanId, parent: span.parentContext?.spanId ?? null,
          owned: hasRun(span, runId), blocked: Boolean(runId && span.attributes['keiko.run.id'] !== undefined && !hasRun(span, runId)) })) })
    const visibility = new Map(stored.memoryVisibility.map((item) => [item.id, item.related]))
    const scoped = runId ? memory.filter((span) => visibility.has(span.context.spanId)).map((span) => visibility.get(span.context.spanId) ? span : skeleton(span)) : memory
    if (!stored.trace && !scoped.length) return null
    const values = new Map(stored.spans.map((span) => [spanKey(span), span]))
    for (const span of scoped) {
      const prior = values.get(spanKey(span))
      if (!prior || prior.endTime === null) values.set(spanKey(span), span)
    }
    const rows = [...values.values()].filter((span) => !boundary || milliseconds(span.startTime) > boundary[0] ||
      milliseconds(span.startTime) === boundary[0] && span.context.spanId > boundary[1])
      .sort((a, b) => milliseconds(a.startTime) - milliseconds(b.startTime) || a.context.spanId.localeCompare(b.context.spanId))
    const selected = rows.slice(0, limit), last = selected.at(-1)
    const active = scoped.some((span) => span.endTime === null)
    const trace = stored.trace ?? summarize(scoped)
    const fresh = scoped.filter((span) => !stored.known.includes(spanKey(span)))
    return { trace: { ...trace, active, endTime: active ? null : Math.max(trace.endTime ?? 0, ...fresh.map((span) => milliseconds(span.endTime ?? span.startTime))),
      startTime: Math.min(trace.startTime, ...fresh.map((span) => milliseconds(span.startTime))),
      spanCount: stored.trace ? trace.spanCount + fresh.length : trace.spanCount,
      errorCount: stored.trace ? trace.errorCount + fresh.filter((span) => span.statusCode === 'ERROR').length : trace.errorCount }, spans: selected,
      nextCursor: rows.length > limit && last ? cursor(signature, milliseconds(last.startTime), last.context.spanId) : null }
  }

  private async eventPage(traceId: string, spanId: string, after = -1, limit = 100): Promise<TelemetryEventPage | null> {
    pageLimit(limit)
    if (!/^[a-f0-9]{32}$/.test(traceId) || !/^[a-f0-9]{16}$/.test(spanId) || !Number.isSafeInteger(after) || after < -1) invalid()
    await this.store.start()
    const view = this.observer.processor.views().find((span) => span.context.traceId === traceId && span.context.spanId === spanId)
    const stored = this.store.state === 'absent' ? null : await this.store.request<TelemetrySpan | null>('span', { traceId, spanId })
    const span = stored ?? view
    if (!span) return null
    const rows = span.events.filter((event) => event.eventIndex > after), selected = rows.slice(0, limit)
    return { events: selected, nextCursor: rows.length > limit ? selected.at(-1)!.eventIndex : null }
  }

  async clear(): Promise<void> { await this.store.start(); await this.observer.processor.clear(async () => { if (this.store.state !== 'absent') await this.store.request('clear') }) }

  /** 在观测 Worker 线程内执行 SQLite 在线快照；观测未启用或降级时返回 false，不阻断主备份。 */
  async backup(destinationPath: string): Promise<boolean> {
    await this.store.start()
    if (this.store.state !== 'available') return false
    try {
      return await this.store.request<boolean>('backup', { destinationPath }, 60_000)
    } catch {
      return false
    }
  }

  /** 关闭预算包含 flush 和线程实际退出；失败允许重试，线程退出前不能释放宿主锁。 */
  close(): Promise<void> {
    return this.stopping ??= (async () => {
      const timer = setTimeout(() => this.store.abort(), 3000)
      try { await this.observer.close() } catch { /* 超时或导出失败只导致观察缺失。 */ }
      finally { try { await this.store.close() } finally { clearTimeout(timer) } }
    })().catch((error: unknown) => { this.stopping = undefined; throw error })
  }
}

function normalizeQuery(input: TelemetryQuery, days: number, now: number): TelemetryQuery & { from: number; to: number; limit: number } {
  const from = input.from ?? now - (input.runId ? days : 1) * 86_400_000, to = input.to ?? now, limit = input.limit ?? 20
  pageLimit(limit)
  if (![from, to].every(Number.isFinite) || from > to || to - from > days * 86_400_000) invalid()
  for (const value of [input.agentId, input.sessionId, input.runId, input.modelAttemptId, input.toolCallId, input.extensionId, input.extensionRequestId, input.spanName]) if (value !== undefined && (typeof value !== 'string' || !value.length || value.length > 256 || /[\u0000-\u001f]/.test(value))) invalid()
  return { ...input, from, to, limit }
}
function matches(span: TelemetrySpan, query: TelemetryQuery): boolean {
  const start = milliseconds(span.startTime)
  if (start < query.from! || start > query.to! || query.spanName && span.name !== query.spanName || query.errorsOnly && span.statusCode !== 'ERROR') return false
  for (const [entity, key, queryKey] of TELEMETRY_ENTITIES) {
    const id = query[queryKey]
    if (!id) continue
    const value = span.attributes[key], scope = entityQueryScope(entity, query)
    if (scope !== undefined && entityScope(entity, span.attributes) !== scope) return false
    if (value !== id && !(Array.isArray(value) && value.some((item) => item === id))) return false
  }
  return true
}
function group(spans: readonly TelemetrySpan[]): Map<string, TelemetrySpan[]> {
  const result = new Map<string, TelemetrySpan[]>()
  for (const span of spans) { const items = result.get(span.context.traceId) ?? []; items.push(span); result.set(span.context.traceId, items) }
  return result
}
function summarize(spans: readonly TelemetrySpan[]): TelemetryTrace {
  const active = spans.some((span) => !span.endTime)
  return { traceId: spans[0]!.context.traceId, rootSpanId: spans.find((span) => !span.parentContext)?.context.spanId ?? null,
    startTime: Math.min(...spans.map((span) => milliseconds(span.startTime))), endTime: active ? null : Math.max(...spans.map((span) => milliseconds(span.endTime!))),
    spanCount: spans.length, errorCount: spans.filter((span) => span.statusCode === 'ERROR').length, active, integrity: 'unknown' }
}
function hasRun(span: TelemetrySpan, runId?: string): boolean {
  const value = span.attributes['keiko.run.id']
  return Boolean(runId && (value === runId || Array.isArray(value) && value.some((item) => item === runId)))
}
function skeleton(span: TelemetrySpan): TelemetrySpan {
  return { ...span, name: 'keiko.ancestor', attributes: {}, events: [], links: [], resource: { attributes: {} }, scope: { name: 'keiko.ancestor', attributes: {} },
    statusCode: 'UNSET', statusDescription: undefined, dropped: { attributes: 0, events: 0, links: 0 }, localDropped: { attributes: 0, events: 0, links: 0 } }
}
function pageLimit(value: number): void { if (!Number.isSafeInteger(value) || value < 1 || value > 100) invalid() }
function invalid(): never { throw Object.assign(new Error('Invalid telemetry query'), { code: 'INVALID_ARGUMENTS' }) }
function fingerprint(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24) }
function cursor(signature: string, time: number, id: string): string { return Buffer.from(JSON.stringify([signature, time, id])).toString('base64url') }
function decodeCursor(value: string | undefined, signature: string): [number, string] | undefined {
  if (value === undefined) return undefined
  try {
    if (value.length > 1024) invalid()
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString())
    if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== signature || !Number.isFinite(decoded[1]) || typeof decoded[2] !== 'string' || !/^[a-f0-9]{16,32}$/.test(decoded[2])) invalid()
    return [decoded[1], decoded[2]]
  } catch { return invalid() }
}
