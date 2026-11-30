import type { RunEvent } from '@keiko/protocol'

const RUN_LIMIT = 256 * 1024
const INSTANCE_LIMIT = 8 * 1024 * 1024
const FLUSH_BYTES = 32 * 1024
interface Segment { key: string; type: 'model.text_delta' | 'model.reasoning_delta'; timestamp: string; parts: string[]; bytes: number }

/** 所有活动 Run 共用驻留预算；入队和合并副本保守预留两份载荷，不靠等待者队列扩容。 */
export class StreamEventBudget {
  private reserved = 0
  reserve(bytes: number): boolean {
    if (this.reserved + bytes > INSTANCE_LIMIT) return false
    this.reserved += bytes
    return true
  }
  release(bytes: number): void { this.reserved -= bytes }
  available(): boolean { return this.reserved < INSTANCE_LIMIT }
}

/** 每次执行器独占的流式缓冲；同步回调只追加片段，不为每个 chunk 创建 Promise。 */
export class StreamEventBuffer {
  private segments: Segment[] = []
  private bytes = 0
  private pendingBytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private draining?: Promise<void>
  private failure?: unknown
  private closed = false
  private closeDeadline?: number
  private readonly metrics = { peakBytes: 0, maxAgeMs: 0, batches: 0, maxBatchBytes: 0, maxCommitMs: 0, retries: 0, backpressure: 0, uncommittedBytes: 0 }
  private oldestQueuedAt?: number

  constructor(private readonly runId: string, private readonly budget: StreamEventBudget,
    private readonly write: (events: readonly RunEvent[]) => Promise<void>,
    private readonly isCurrent: () => boolean, private readonly onFailure: (error: unknown) => void) {}

  /** 只合并同模型调用、内容块及类型的相邻片段；超限立即失败，绝不丢字继续执行。 */
  push(type: Segment['type'], delta: string, key: string): void {
    if (!delta || this.closed || this.failure) return
    if (!this.isCurrent()) { this.fail(storageError('Stale execution token', 'STORAGE_EXECUTION_STALE')); return }
    const bytes = Buffer.byteLength(delta)
    const reservation = bytes * 2
    if (this.bytes + reservation > RUN_LIMIT || !this.budget.reserve(reservation)) {
      this.metrics.backpressure++
      this.fail(storageError('Stream storage buffer is full', 'STORAGE_BACKPRESSURE'))
      return
    }
    this.oldestQueuedAt ??= Date.now()
    this.bytes += reservation
    this.metrics.peakBytes = Math.max(this.metrics.peakBytes, this.bytes)
    this.pendingBytes += bytes
    let fragment = ''
    let fragmentBytes = 0
    const append = () => {
      const last = this.segments.at(-1)
      if (last && last.key === key && last.type === type && last.bytes + fragmentBytes <= FLUSH_BYTES) {
        last.parts.push(fragment); last.bytes += fragmentBytes
      } else this.segments.push({ key, type, timestamp: new Date().toISOString(), parts: [fragment], bytes: fragmentBytes })
      fragment = ''; fragmentBytes = 0
    }
    // 按码点分割，UTF-8 与代理对不能在块边界破坏。
    for (const character of delta) {
      const size = Buffer.byteLength(character)
      if (fragmentBytes + size > FLUSH_BYTES) append()
      fragment += character; fragmentBytes += size
    }
    if (fragmentBytes) append()
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(() => undefined) }, 50); this.timer.unref() }
    if (this.pendingBytes >= FLUSH_BYTES || this.bytes >= RUN_LIMIT * 0.75) void this.flush().catch(() => undefined)
  }

  /** 控制边界等待所有先前已受理增量提交；在途批次仍计入容量。 */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.failure) return Promise.reject(this.failure)
    if (this.draining) return this.draining
    if (!this.segments.length) return Promise.resolve()
    this.draining = this.drain().catch((error: unknown) => { this.fail(error); throw error }).finally(() => { this.draining = undefined })
    return this.draining
  }

  /** 退出屏障先等待已受理批次，随后释放定时器与剩余预算；失败时不得宣称已落盘。 */
  async close(): Promise<void> {
    this.closed = true
    this.closeDeadline = Date.now() + 1000
    try {
      if (this.failure) { await this.draining?.catch(() => undefined); throw this.failure }
      await this.flush()
    } finally {
      if (this.timer) clearTimeout(this.timer)
      this.timer = undefined
      const pending = this.segments.reduce((sum, segment) => sum + segment.bytes * 2, 0)
      this.budget.release(pending); this.bytes -= pending
      this.pendingBytes = 0; this.segments = []
    }
  }

  /** 仅交付数字诊断，不复制模型片段；未提交字节在失败时保留计数。 */
  diagnostics(): Readonly<Record<string, number>> { return { ...this.metrics, queuedBytes: this.bytes } }

  private async drain(): Promise<void> {
    while (this.segments.length) {
      if (this.closeDeadline && Date.now() >= this.closeDeadline) throw storageError('Stream flush deadline exceeded', 'STORAGE_FLUSH_TIMEOUT')
      this.metrics.maxAgeMs = Math.max(this.metrics.maxAgeMs, Date.now() - (this.oldestQueuedAt ?? Date.now()))
      if (!this.isCurrent()) throw storageError('Stale execution token', 'STORAGE_EXECUTION_STALE')
      let count = 0
      let bytes = 0
      while (count < this.segments.length && count < 256 && bytes + this.segments[count]!.bytes <= 256 * 1024) {
        bytes += this.segments[count]!.bytes; count++
      }
      const segments = this.segments.splice(0, count)
      this.pendingBytes -= bytes
      this.oldestQueuedAt = this.segments.length ? Date.now() : undefined
      this.metrics.maxBatchBytes = Math.max(this.metrics.maxBatchBytes, bytes)
      const events = segments.map((segment): RunEvent => ({ runId: this.runId, seq: 0,
        type: segment.type, timestamp: segment.timestamp, data: { delta: segment.parts.join('') } }))
      const startedAt = Date.now()
      try {
        const deadline = Date.now() + 250
        for (let attempt = 0; ; attempt++) {
          try {
            if (!this.isCurrent()) throw storageError('Stale execution token', 'STORAGE_EXECUTION_STALE')
            await this.write(events)
            this.metrics.batches++
            this.metrics.maxCommitMs = Math.max(this.metrics.maxCommitMs, Date.now() - startedAt)
            break
          } catch (error) {
            const code = (error as { code?: string })?.code
            const delay = attempt === 0 ? 25 : 50
            if (attempt >= 2 || code !== 'SQLITE_BUSY' && code !== 'SQLITE_LOCKED' || Date.now() + delay + 50 > deadline) throw error
            this.metrics.retries++
            await new Promise<void>((resolve) => setTimeout(resolve, delay))
          }
        }
      } catch (error) { this.metrics.uncommittedBytes += bytes; throw error
      } finally { this.bytes -= bytes * 2; this.budget.release(bytes * 2) }
    }
  }

  private fail(error: unknown): void {
    if (this.failure) return
    this.failure = error
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    const pending = this.segments.reduce((sum, segment) => sum + segment.bytes * 2, 0)
    this.metrics.uncommittedBytes += this.pendingBytes
    this.budget.release(pending); this.bytes -= pending
    this.pendingBytes = 0; this.segments = []
    this.onFailure(error)
  }
}

function storageError(message: string, code: string): Error & { code: string } { return Object.assign(new Error(message), { code }) }
