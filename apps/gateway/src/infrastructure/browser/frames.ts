import { encodeBrowserFrame } from '@keiko/protocol/gateway'
import type { BrowserFrameHeader } from '@keiko/protocol/gateway'

const VIEW_FRAME_INTERVAL_MS = 100
const CONTROL_FRAME_INTERVAL_MS = 50
const CONGESTION_POLL_MS = 50
const MAX_CONGESTION_MS = 3_000

/** 已通过票据验证的流适配器；send 只入传输层，异步错误由传输层负责关闭并解除订阅。 */
export interface BrowserFrameSink {
  readonly bufferedAmount: number
  send(packet: Uint8Array): void
  close(): void
}

interface Subscriber {
  readonly sink: BrowserFrameSink
  sentEpoch: number
  sentSequence: number
  sentAt: number
  blockedSince?: number
}

/** 一份活跃页 JPEG 缓存，各连接单独限速；不建逐帧队列，不等待慢连接。 */
export class BrowserFrames {
  private readonly subscribers = new Set<Subscriber>()
  private pageEpoch = 0
  private latest?: { readonly sequence: number; readonly packet: Uint8Array }
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private interval = VIEW_FRAME_INTERVAL_MS

  /** 页面切换、导航或视口变化时作废静态页缓存，迟到的旧帧不会进入新流。 */
  setPage(epoch: number): void {
    if (epoch <= this.pageEpoch || this.closed) return
    this.pageEpoch = epoch
    this.latest = undefined
  }

  /** 将分发频率限制在观看或接管档；取帧端还可单独调低采集开销。 */
  setControlling(controlling: boolean): void {
    const interval = controlling ? CONTROL_FRAME_INTERVAL_MS : VIEW_FRAME_INTERVAL_MS
    if (interval === this.interval || this.closed) return
    this.interval = interval
    this.flush()
  }

  /** Chrome 的 ACK 由取帧方独立发出，即使帧无效、过期或下游已拥塞也不等待网络。 */
  publish(header: BrowserFrameHeader, jpeg: Uint8Array): boolean {
    if (this.closed || header.pageEpoch !== this.pageEpoch || header.sequence <= (this.latest?.sequence ?? 0)) return false
    const packet = encodeBrowserFrame(header, jpeg)
    if (!packet) return false
    this.latest = { sequence: header.sequence, packet }
    this.flush()
    return true
  }

  /** 静态页新连接可立即收到缓存；断开时注销订阅，不影响同页的其他连接。 */
  subscribe(sink: BrowserFrameSink): () => void {
    if (this.closed) throw new Error('浏览器画面分发已关闭')
    const subscriber = { sink, sentEpoch: 0, sentSequence: 0, sentAt: -Infinity }
    this.subscribers.add(subscriber)
    this.flush()
    return () => {
      this.subscribers.delete(subscriber)
      if (!this.subscribers.size) this.clearTimer()
    }
  }

  /** 关闭本次浏览器代际的所有画面流与计时器，不保留页面数据供下一代复用。 */
  close(): void {
    this.closed = true
    this.latest = undefined
    this.clearTimer()
    for (const subscriber of this.subscribers) this.disconnect(subscriber)
  }

  private clearTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private disconnect(subscriber: Subscriber): void {
    this.subscribers.delete(subscriber)
    try { subscriber.sink.close() } catch { /* 传输收尾失败不能阻塞其余订阅者。 */ }
  }

  private flush(): void {
    this.clearTimer()
    const now = performance.now()
    let next = Infinity
    for (const subscriber of this.subscribers) {
      const { sink } = subscriber
      try {
        if (sink.bufferedAmount === 0) {
          subscriber.blockedSince = undefined
          const frame = this.latest
          if (!frame || (subscriber.sentEpoch === this.pageEpoch && subscriber.sentSequence === frame.sequence)) continue
          const eligible = subscriber.sentAt + this.interval
          if (eligible > now) {
            next = Math.min(next, eligible)
            continue
          }
          subscriber.sentAt = now
          subscriber.sentEpoch = this.pageEpoch
          subscriber.sentSequence = frame.sequence
          sink.send(frame.packet)
        }
        if (sink.bufferedAmount > 0) {
          const deadline = (subscriber.blockedSince ??= now) + MAX_CONGESTION_MS
          if (deadline <= now) this.disconnect(subscriber)
          else next = Math.min(next, now + CONGESTION_POLL_MS, deadline)
        }
      } catch {
        this.disconnect(subscriber)
      }
    }
    if (Number.isFinite(next) && this.subscribers.size) {
      this.timer = setTimeout(() => this.flush(), Math.max(1, Math.ceil(next - now)))
      this.timer.unref()
    }
  }
}
