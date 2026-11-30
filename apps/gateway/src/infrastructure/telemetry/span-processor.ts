import type { Context } from '@opentelemetry/api'
import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from '@opentelemetry/sdk-trace'
import type { TelemetrySpan } from '@keiko/protocol'
import { MAX_SPAN_BYTES, snapshot, readable, spanKey, freezeSnapshot } from './snapshot.js'

interface QueuedSpan { value: TelemetrySpan; bytes: number; queuedAt: number }

/** 本地唯一批处理队列，数量和字节预算同时包含尚未确认的在途批次。 */
export class LocalSpanProcessor implements SpanProcessor {
  private readonly queue: QueuedSpan[] = []
  private flight: QueuedSpan[] = []
  private readonly active = new Map<string, { span: ReadableSpan; bytes: number }>()
  private timer?: NodeJS.Timeout
  private scheduled = false
  private writing?: Promise<void>
  private paused = false
  private closing = false
  private activeBytes = 0
  bytes = 0
  dropped = 0
  droppedActive = 0

  constructor(private readonly exporter: SpanExporter, private readonly diagnostic: (code: string) => void) {}
  get size(): number { return this.queue.length + this.flight.length }

  /** 只登记有界活动视图，不在 SDK 回调中执行 I/O。 */
  onStart(span: Span, _parentContext: Context): void {
    if (this.closing) return
    try {
      if (this.active.size >= 1024) { this.droppedActive++; return }
      const value = snapshot(span), bytes = Buffer.byteLength(JSON.stringify(value))
      if (bytes > MAX_SPAN_BYTES || this.activeBytes + bytes > 8 * 1024 * 1024) { this.droppedActive++; return }
      this.active.set(spanKey(value), { span, bytes }); this.activeBytes += bytes
    } catch { this.droppedActive++ }
  }

  /** 结束快照移交唯一待写队列，快照失败只累计观察丢失。 */
  onEnd(span: ReadableSpan): void {
    try {
      const key = `${span.spanContext().traceId}:${span.spanContext().spanId}`
      const prior = this.active.get(key)
      if (prior) { this.activeBytes -= prior.bytes; this.active.delete(key) }
      this.accept(snapshot(span))
    } catch { this.dropped++; this.diagnostic('TELEMETRY_SNAPSHOT_FAILED') }
  }

  /** 字段更新后复核活动快照预算，超限只停止追踪，不改变 SDK Span 或业务执行。 */
  refreshActive(key: string): void {
    const item = this.active.get(key)
    if (!item) return
    try {
      const bytes = Buffer.byteLength(JSON.stringify(snapshot(item.span)))
      if (bytes > MAX_SPAN_BYTES || this.activeBytes - item.bytes + bytes > 8 * 1024 * 1024) {
        this.activeBytes -= item.bytes; this.active.delete(key); this.droppedActive++; return
      }
      this.activeBytes += bytes - item.bytes; item.bytes = bytes
    } catch { this.activeBytes -= item.bytes; this.active.delete(key); this.droppedActive++ }
  }

  /** 可信 IPC 接收端也通过此入口共享 Gateway 预算，不创建额外 SDK Span。 */
  accept(value: TelemetrySpan): void {
    if (this.closing || !value.endTime) { this.dropped++; return }
    const key = spanKey(value)
    if (this.queue.some((item) => spanKey(item.value) === key) || this.flight.some((item) => spanKey(item.value) === key)) return
    const bytes = Buffer.byteLength(JSON.stringify(value))
    if (bytes > MAX_SPAN_BYTES || this.size >= 2048 || this.bytes + bytes > 8 * 1024 * 1024) {
      this.dropped++; this.diagnostic('TELEMETRY_QUEUE_FULL'); return
    }
    freezeSnapshot(value)
    this.queue.push({ value, bytes, queuedAt: Date.now() }); this.bytes += bytes
    this.schedule()
  }

  /** 查询活动、已入队及在途视图；复用结束快照，提交间隙不丢失展示。 */
  views(): readonly TelemetrySpan[] {
    const values: TelemetrySpan[] = []
    for (const [key, item] of this.active) {
      this.refreshActive(key)
      if (this.active.has(key)) {
        try { values.push(snapshot(item.span)) } catch { /* 单条观察缺失不影响查询。 */ }
      }
    }
    values.push(...this.queue.map((item) => item.value), ...this.flight.map((item) => item.value))
    return values
  }

  private schedule(): void {
    if (this.paused || this.writing || !this.queue.length) return
    if (this.queue.length >= 256 || Date.now() - this.queue[0]!.queuedAt >= 1000) {
      // onEnd 只入队；同一轮结束回调合并后再进入 Exporter。
      if (!this.scheduled) {
        this.scheduled = true
        queueMicrotask(() => { this.scheduled = false; void this.pump() })
      }
      return
    }
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.pump() }, Math.max(1, 1000 - (Date.now() - this.queue[0]!.queuedAt)))
      this.timer.unref()
    }
  }

  private pump(): Promise<void> {
    if (this.writing) return this.writing
    if (this.paused || !this.queue.length) return Promise.resolve()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const batch = this.flight = this.queue.splice(0, 256)
    const work = new Promise<void>((resolve) => {
      let settled = false
      const complete = (failed: boolean) => {
        if (settled) return
        settled = true
        if (failed) { this.dropped += batch.length; this.diagnostic('TELEMETRY_EXPORT_FAILED') }
        for (const item of batch) this.bytes -= item.bytes
        this.flight = []; resolve()
      }
      try { this.exporter.export(batch.map((item) => readable(item.value)), (result) => complete(result.code !== ExportResultCode.SUCCESS)) }
      catch { complete(true) }
    })
    this.writing = work.finally(() => { this.writing = undefined; this.schedule() })
    return this.writing
  }

  /** 提交已接纳观察；总预算由宿主关闭与存储操作共同限制。 */
  async forceFlush(): Promise<void> {
    const deadline = Date.now() + 3000
    while ((this.queue.length || this.writing) && !this.paused) {
      if (Date.now() >= deadline) { this.dropQueue(); throw new Error('TELEMETRY_FLUSH_TIMEOUT') }
      await (this.writing ?? this.pump())
    }
  }

  private dropQueue(): void {
    for (const item of this.queue) this.bytes -= item.bytes
    this.dropped += this.queue.length; this.queue.length = 0
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** 清除开始前已接纳的数据；期间新到达的结束观察留待清除事务后提交。 */
  async clear(clearStore: () => Promise<void>): Promise<void> {
    if (this.paused) throw Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY' })
    this.paused = true; this.dropQueue()
    try { await this.writing; await clearStore() }
    finally { this.paused = false; this.schedule() }
  }

  async shutdown(): Promise<void> {
    this.closing = true
    try { await this.forceFlush() }
    finally {
      this.active.clear(); this.activeBytes = 0; this.dropQueue()
      await this.exporter.shutdown()
    }
  }
}
