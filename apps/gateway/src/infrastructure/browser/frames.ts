import { encodeBrowserVideoFrame, type BrowserFrameHeader } from '@keiko/protocol/gateway'

const CONGESTION_POLL_MS = 16
const MAX_CONGESTION_MS = 3_000
const MAX_H264_BACKLOG = 4
const MAX_H264_INFLIGHT = 2
const H264_MAX_BUFFERED_BYTES = 128 * 1024
const MAX_H264_BOOTSTRAP_AGE_MS = 150

/** 已通过票据验证的流适配器；支持可选 sendAsync 回调以消除拥塞轮询盲等。 */
export interface BrowserFrameSink {
  readonly bufferedAmount: number
  send(packet: Uint8Array): void
  sendAsync?(packet: Uint8Array, onDone: () => void): void
  close(): void
}

/** 推进页面代际时的可选策略。 */
export interface SetBrowserFramePageOptions {
  /** 连续采集时保留已有订阅者的帧间引用，使导航后的增量帧可以立即解码。 */
  readonly preserveVideo?: boolean
}

interface VideoBootstrap {
  readonly startedAt: number
  readonly packets: Uint8Array[]
  bytes: number
}

interface Subscriber {
  readonly sink: BrowserFrameSink
  inFlightCount: number
  blockedSince?: number
  needsKeyframe: boolean
  readonly videoQueue: Uint8Array[]
}

/** 新连接只补发当前页面仍新鲜的 H.264 参考帧链，慢连接积压时从下一个关键帧恢复。 */
export class BrowserFrames {
  private readonly subscribers = new Set<Subscriber>()
  private readonly onSubscribersChange?: () => void
  private pageEpoch = 0
  private latestVideoSequence = 0
  private videoBootstrap?: VideoBootstrap
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false

  constructor(onSubscribersChange?: () => void) {
    this.onSubscribersChange = onSubscribersChange
  }

  /** 是否有需要持续取帧的订阅者。 */
  get hasSubscribers(): boolean {
    return this.subscribers.size > 0
  }

  /** 推进页面代际并清空新连接用的缓存。连续采集时允许已有订阅者继续解码。 */
  setPage(epoch: number, options?: SetBrowserFramePageOptions): void {
    if (epoch <= this.pageEpoch || this.closed) return
    this.pageEpoch = epoch
    this.videoBootstrap = undefined
    if (options?.preserveVideo) return
    this.latestVideoSequence = 0
    for (const subscriber of this.subscribers) {
      subscriber.videoQueue.length = 0
      subscriber.needsKeyframe = true
    }
  }

  /** 发布一帧 Annex-B H.264 视频访问单元。丢弃积压后从关键帧恢复。 */
  publishVideo(header: BrowserFrameHeader, data: Uint8Array, keyFrame: boolean): boolean {
    if (this.closed || header.pageEpoch !== this.pageEpoch || header.sequence <= this.latestVideoSequence) return false
    const packet = encodeBrowserVideoFrame(header, data, keyFrame)
    if (!packet) return false
    const contiguous = header.sequence === this.latestVideoSequence + 1
    this.latestVideoSequence = header.sequence
    if (keyFrame) {
      this.videoBootstrap = packet.byteLength <= H264_MAX_BUFFERED_BYTES
        ? { startedAt: performance.now(), packets: [packet], bytes: packet.byteLength }
        : undefined
    } else if (this.videoBootstrap) {
      const bootstrap = this.videoBootstrap
      if (contiguous && bootstrap.packets.length < MAX_H264_BACKLOG &&
          bootstrap.bytes + packet.byteLength <= H264_MAX_BUFFERED_BYTES) {
        bootstrap.packets.push(packet)
        bootstrap.bytes += packet.byteLength
      } else {
        this.videoBootstrap = undefined
      }
    }
    for (const subscriber of this.subscribers) {
      if (keyFrame) {
        // 新关键帧到达可立即替换等待队列，避免无意义传输过期 GOP。
        subscriber.videoQueue.length = 0
        subscriber.videoQueue.push(packet)
        subscriber.needsKeyframe = false
      } else if (!subscriber.needsKeyframe) {
        if (!contiguous || subscriber.videoQueue.length >= MAX_H264_BACKLOG) {
          subscriber.videoQueue.length = 0
          subscriber.needsKeyframe = true
        } else {
          subscriber.videoQueue.push(packet)
        }
      }
    }
    this.flush()
    return true
  }

  /** 订阅当前画面，仅在缓存仍新鲜且参考帧完整时立即补发。 */
  subscribe(sink: BrowserFrameSink): () => void {
    if (this.closed) throw new Error('浏览器画面分发已关闭')
    const bootstrap = this.videoBootstrap
    const packets = bootstrap && performance.now() - bootstrap.startedAt <= MAX_H264_BOOTSTRAP_AGE_MS
      ? [...bootstrap.packets] : []
    const subscriber: Subscriber = {
      sink,
      inFlightCount: 0,
      needsKeyframe: packets.length === 0,
      videoQueue: packets,
    }
    this.subscribers.add(subscriber)
    this.onSubscribersChange?.()
    this.flush()
    return () => {
      if (!this.subscribers.delete(subscriber)) return
      if (!this.subscribers.size) this.clearTimer()
      this.onSubscribersChange?.()
    }
  }

  /** 关闭本次浏览器代际的所有画面流与计时器，不保留页面数据供下一代复用。 */
  close(): void {
    this.closed = true
    this.videoBootstrap = undefined
    this.clearTimer()
    const hadSubscribers = this.subscribers.size > 0
    for (const subscriber of [...this.subscribers]) this.disconnect(subscriber, false)
    if (hadSubscribers) this.onSubscribersChange?.()
  }

  private clearTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private disconnect(subscriber: Subscriber, notify = true): void {
    if (!this.subscribers.delete(subscriber)) return
    subscriber.videoQueue.length = 0
    try { subscriber.sink.close() } catch { /* 传输收尾失败不能阻塞其余订阅者。 */ }
    if (notify) this.onSubscribersChange?.()
  }

  private writePacket(subscriber: Subscriber, packet: Uint8Array): void {
    const { sink } = subscriber
    if (sink.sendAsync) {
      subscriber.inFlightCount++
      let settled = false
      sink.sendAsync(packet, () => {
        if (settled) return
        settled = true
        subscriber.inFlightCount = Math.max(0, subscriber.inFlightCount - 1)
        // 持续有发送完成时，从最近一次进展开始计算拥塞期限。
        subscriber.blockedSince = undefined
        if (!this.closed && this.subscribers.has(subscriber)) this.flush()
      })
    } else {
      sink.send(packet)
    }
  }

  private flush(): void {
    this.clearTimer()
    const now = performance.now()
    let next = Infinity
    for (const subscriber of [...this.subscribers]) {
      const { sink } = subscriber
      try {
        while (
          subscriber.videoQueue.length > 0 &&
          subscriber.inFlightCount < MAX_H264_INFLIGHT &&
          sink.bufferedAmount < H264_MAX_BUFFERED_BYTES
        ) {
          this.writePacket(subscriber, subscriber.videoQueue.shift()!)
        }
        if (subscriber.inFlightCount === 0 && sink.bufferedAmount === 0) {
          subscriber.blockedSince = undefined
          continue
        }
        const deadline = (subscriber.blockedSince ??= now) + MAX_CONGESTION_MS
        if (deadline <= now) {
          this.disconnect(subscriber)
        } else if (subscriber.videoQueue.length > 0 && sink.bufferedAmount >= H264_MAX_BUFFERED_BYTES) {
          next = Math.min(next, now + CONGESTION_POLL_MS, deadline)
        } else {
          next = Math.min(next, deadline)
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
