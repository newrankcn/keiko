import { memo, useEffect, useState } from 'react'
import { Activity, Bot, ChevronRight, Loader2, Wrench } from 'lucide-react'
import type { ConversationRunView, TelemetrySpanPage, TelemetryTracePage, TelemetrySpan, TelemetryEvent } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { RUN_STATUS_MAP } from '../../models/conversation/status-mapping.js'

/** 链路耗时采用实际区间，未结束的步骤保留运行状态。 */
function formatDuration(milliseconds: number) {
  return milliseconds < 1000 ? `${Math.round(milliseconds)}ms` : `${(milliseconds / 1000).toFixed(1)}s`
}

/** Span 属性与事件按需展开；事件请求在折叠或切换 Run 时取消。 */
function SpanDetails({ traceId, span, depth, revision }: { traceId: string; span: TelemetrySpan; depth: number; revision: string }) {
  const [open, setOpen] = useState(false)
  const [events, setEvents] = useState<readonly TelemetryEvent[]>([])
  const [cursor, setCursor] = useState<number | null>(null)
  const [position, setPosition] = useState({ revision, after: -1 })
  const after = position.revision === revision ? position.after : -1
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void gatewayClient.getTelemetryEvents(traceId, span.context.spanId, { after }, controller.signal).then((page) => {
      if (controller.signal.aborted) return
      setEvents((previous) => {
        const bySequence = new Map((after === -1 ? [] : previous).map((event) => [event.eventIndex, event]))
        for (const event of page.events) bySequence.set(event.eventIndex, event)
        return [...bySequence.values()].sort((a, b) => a.eventIndex - b.eventIndex)
      })
      setCursor(page.nextCursor)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError((cause as Error).message)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [traceId, span.context.spanId, span.endTime, open, after, revision])
  const isModel = span.name === 'keiko.model.request'
  const label = span.name === 'keiko.tool.execute' ? `工具 · ${String(span.attributes['keiko.tool.name'] ?? '未知工具')}` :
    isModel ? '模型' : span.name === 'keiko.model.compaction' ? '上下文压缩' : span.name
  const input = span.attributes['gen_ai.usage.input_tokens']
  const output = span.attributes['gen_ai.usage.output_tokens']
  const incomplete = span.attributes['keiko.incomplete_reason'] != null
  const detail = span.statusCode === 'ERROR' ? (incomplete ? '结果未知' : '执行失败') :
    span.endTime === null ? '进行中' : isModel ?
      `输入 ${typeof input === 'number' ? input.toLocaleString() : '未知'} · 输出 ${typeof output === 'number' ? output.toLocaleString() : '未知'}` :
      span.statusCode === 'OK' ? '已完成' : '已结束'
  const Icon = isModel ? Bot : span.name === 'keiko.tool.execute' ? Wrench : Activity
  return <div style={{ paddingLeft: Math.min(depth, 6) * 12 }} className="border-t border-border/60 first:border-t-0">
    <button type="button" aria-expanded={open} onClick={() => { setOpen(!open); setPosition({ revision, after: -1 }) }}
      className="flex w-full items-start gap-2 px-4 py-2.5 text-left hover:bg-accent/40">
      <ChevronRight aria-hidden="true" className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
      <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium" title={label}>{label}</span>
        <span className={`mt-0.5 block text-[12px] tabular-nums ${span.statusCode === 'ERROR' ? 'text-destructive' : 'text-muted-foreground'}`}>{detail}</span>
      </span>
      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">
        {span.endTime === null ? <Loader2 aria-label="进行中" className="h-3.5 w-3.5 animate-spin" /> : formatDuration(Math.max(0, timeMs(span.duration)))}
      </span>
    </button>
    {open && <div className="mx-4 mb-3 space-y-2 rounded-md bg-secondary/50 p-3 text-[11px] text-muted-foreground">
      <div className="break-all font-mono">Span {span.context.spanId}</div>
      <div className="break-all">服务 {String(span.resource.attributes['service.name'] ?? '未知')} · 模块 {span.scope.name}{span.scope.version ? ` ${span.scope.version}` : ''}</div>
      {(Object.values(span.dropped).some((count) => count > 0) || Object.values(span.localDropped).some((count) => count > 0)) &&
        <div>SDK 丢弃：属性 {span.dropped.attributes} / 事件 {span.dropped.events} / 关联 {span.dropped.links}；本地裁剪：属性 {span.localDropped.attributes} / 事件 {span.localDropped.events} / 关联 {span.localDropped.links}</div>}
      {span.links.length > 0 && <div className="space-y-1">
        <div>关联链路（目标可能未采集、丢失或已过期）</div>
        {span.links.map((link, index) => <div key={`${link.context.traceId}:${link.context.spanId}:${index}`} className="break-all font-mono">{link.context.traceId} / {link.context.spanId}</div>)}
      </div>}
      <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-1 break-all">
        {Object.entries(span.attributes).map(([key, value]) => <div key={key} className="contents">
          <dt>{key}</dt><dd>{value === null ? '未知' : String(value)}</dd>
        </div>)}
      </dl>
      {events.map((event) => <div key={event.eventIndex} className="break-all rounded bg-background/60 p-1.5">
        <span className="font-mono">#{event.eventIndex} {event.name}</span>
        <span className="ml-2">{new Date(timeMs(event.time)).toLocaleTimeString()}</span>
        {Object.keys(event.attributes).length > 0 && <div className="mt-1 font-mono text-[10px]">{JSON.stringify(event.attributes)}</div>}
        {(event.droppedAttributesCount > 0 || (event.localDroppedAttributesCount ?? 0) > 0) &&
          <div>属性丢弃 {event.droppedAttributesCount} · 本地裁剪 {event.localDroppedAttributesCount ?? 0}</div>}
      </div>)}
      {loading && <div role="status">正在加载事件…</div>}
      {error && <div role="alert" className="text-destructive">{error}</div>}
      {!loading && cursor !== null && <button type="button" className="underline" onClick={() => setPosition({ revision, after: cursor })}>加载更多事件</button>}
    </div>}
  </div>
}

/** 一个连续 Trace 的有界 Span 页，刷新时重新读取首页。 */
function TraceDetails({ traceId, runId, revision, startTime, defaultOpen }: { traceId: string; runId: string; revision: string; startTime: number; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const [page, setPage] = useState<TelemetrySpanPage | null>(null)
  const [position, setPosition] = useState<{ revision: string; cursor?: string }>({ revision })
  const cursor = position.revision === revision ? position.cursor : undefined
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true); setError(null)
    void gatewayClient.getSystemTrace(traceId, { runId, cursor }, controller.signal).then((incoming) => {
      if (controller.signal.aborted) return
      setPage((prior) => {
        const values = new Map((cursor && prior?.trace.traceId === traceId ? prior.spans : []).map((span) => [span.context.spanId, span]))
        for (const span of incoming.spans) values.set(span.context.spanId, span)
        return { ...incoming, spans: [...values.values()].sort((a, b) => timeMs(a.startTime) - timeMs(b.startTime) || a.context.spanId.localeCompare(b.context.spanId)) }
      })
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setError(observationMessage(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [traceId, runId, revision, cursor, open])
  const spans = page?.spans ?? []
  const byId = new Map(spans.map((span) => [span.context.spanId, span]))
  const depth = (span: TelemetrySpan) => {
    const seen = new Set([span.context.spanId]); let parent = span.parentContext?.spanId; let value = 0
    while (parent && !seen.has(parent)) {
      seen.add(parent); const found = byId.get(parent)
      if (!found) break
      value++; parent = found.parentContext?.spanId
    }
    return value
  }
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-1 px-4 py-2 text-left text-[11px] text-muted-foreground">
      <ChevronRight aria-hidden="true" className={`h-3 w-3 ${open ? 'rotate-90' : ''}`} />
      {new Date(startTime).toLocaleTimeString()} · 链路完整性未知
    </button>
    {open && <>
    {spans.filter((span) => span.name !== 'keiko.run.execute' && span.name !== 'keiko.ancestor').map((span) =>
      <SpanDetails key={span.context.spanId} traceId={traceId} span={span} depth={depth(span)} revision={revision} />)}
    {error && <div role="alert" className="px-4 py-2 text-[12px] text-muted-foreground">{error}</div>}
    {loading && <div role="status" className="px-4 py-2 text-[12px] text-muted-foreground">正在加载链路…</div>}
    {!loading && page?.nextCursor && <button type="button" className="px-4 py-2 text-[12px] text-primary hover:underline" onClick={() => setPosition({ revision, cursor: page.nextCursor! })}>加载更多步骤</button>}
    </>}
  </div>
}

/** 执行记录仅在展开时读取，Run 业务状态由对话事实展示。 */
export const RunTraceDetails = memo(function RunTraceDetails({ view, defaultOpen, refreshKey }: {
  view: ConversationRunView; defaultOpen: boolean; refreshKey: number
}) {
  const runId = view.run.id
  const revision = `${refreshKey}:${view.run.status}:${view.run.modelTurns}:${view.messages.length}:${view.tools.map((tool) => `${tool.toolCallId}:${tool.status}`).join(',')}`
  const [open, setOpen] = useState(defaultOpen)
  const [page, setPage] = useState<TelemetryTracePage | null>(null)
  const [position, setPosition] = useState<{ revision: string; cursor?: string }>({ revision })
  const cursor = position.revision === revision ? position.cursor : undefined
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true); setError(null)
    void gatewayClient.listRunTraces(runId, { cursor }, controller.signal).then((incoming) => {
      if (controller.signal.aborted) return
      setPage((prior) => {
        const values = new Map((cursor ? prior?.traces ?? [] : []).map((trace) => [trace.traceId, trace]))
        for (const trace of incoming.traces) values.set(trace.traceId, trace)
        return { ...incoming, traces: [...values.values()] }
      })
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setError(observationMessage(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [runId, open, cursor, revision])
  const title = view.messages.find((message) => message.role === 'user')?.content || '任务执行'
  const status = RUN_STATUS_MAP[view.run.status]
  return <section className="border-b border-border">
    <button type="button" aria-expanded={open} onClick={() => { setOpen(!open); setPosition({ revision }) }} className="flex w-full items-center gap-2 px-4 py-3 text-left hover:bg-accent/40">
      <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
      <Activity aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-semibold" title={title}>{title}</span>
        <span className="mt-1 block text-[11px] text-muted-foreground">{new Date(view.run.createdAt).toLocaleTimeString()} · {view.run.modelTurns} 模型步骤 · {view.tools.length} 工具调用</span></span>
      <span className={`text-[11px] ${view.run.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{status.label}</span>
    </button>
    {open && <div className="pb-2">
      {page?.traces.map((trace, index) => <TraceDetails key={trace.traceId} traceId={trace.traceId} runId={runId} revision={revision} startTime={trace.startTime} defaultOpen={index === 0} />)}
      {loading && <div role="status" className="px-4 py-2 text-[12px] text-muted-foreground">正在加载链路…</div>}
      {error && <div role="alert" className="px-4 py-2 text-[12px] text-muted-foreground">{error}</div>}
      {!loading && !error && !page?.traces.length && <div className="px-4 py-2 text-[12px] text-muted-foreground">暂无采集记录，观察可能未开启、已丢失或已过期</div>}
      {!loading && page?.nextCursor && <button type="button" className="px-4 py-2 text-[12px] text-primary hover:underline" onClick={() => setPosition({ revision, cursor: page.nextCursor! })}>加载更多链路</button>}
    </div>}
  </section>
})

function timeMs(value: readonly [number, number]): number { return value[0] * 1000 + value[1] / 1e6 }
function observationMessage(cause: unknown): string {
  const code = (cause as { code?: string })?.code
  if (code === 'TRACE_NOT_FOUND') return '此链路暂无采集记录或已过期'
  if (code === 'TELEMETRY_UNAVAILABLE' || code === 'TELEMETRY_BUSY') return '链路记录暂不可用'
  return (cause as Error)?.message ?? '读取链路失败'
}
