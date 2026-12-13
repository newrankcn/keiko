import { encodeBrowserFrame, encodeBrowserVideoFrame } from '@keiko/protocol/gateway'
import type { BrowserFrameHeader, BrowserStreamCodec } from '@keiko/protocol/gateway'

const JPEG_FRAME_INTERVAL_MS = 33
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

/** 画面订阅计数变化通知，供页面会话按需启停 JPEG 截屏或 H.264 编码进程。 */
export interface BrowserFrameSubscriberCounts {
  readonly jpeg: number
  readonly h264: number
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
  readonly codec: BrowserStreamCodec
  sentEpoch: number
  sentSequence: number
  sentAt: number
  inFlightCount: number
  blockedSince?: number
  needsKeyframe: boolean
  readonly videoQueue: Uint8Array[]
}

/**
 * JPEG 最多约 30 FPS，每条连接只等待最新的一帧。
 * H.264 新连接只补发当前页面仍新鲜的参考帧链，慢连接积压时从下一个关键帧恢复。
 */
export class BrowserFrames {
  private readonly subscribers = new Set<Subscriber>()
  private readonly onSubscribersChange?: (counts: BrowserFrameSubscriberCounts) => void
  private pageEpoch = 0
  private latestJpeg?: { readonly sequence: number; readonly packet: Uint8Array }
  private latestVideoSequence = 0
  private videoBootstrap?: VideoBootstrap
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private jpegCount = 0
  private h264Count = 0

  constructor(onSubscribersChange?: (counts: BrowserFrameSubscriberCounts) => void) {
    this.onSubscribersChange = onSubscribersChange
  }

  /** 当前各编码轨的活跃订阅数量。 */
  get subscriberCounts(): BrowserFrameSubscriberCounts {
    return { jpeg: this.jpegCount, h264: this.h264Count }
  }

  /** 当前页面代际是否已缓存至少一张 JPEG 帧。 */
  get hasCachedJpeg(): boolean {
    return this.latestJpeg !== undefined
  }

  /** 推进页面代际并清空新连接用的缓存。连续采集时允许已有订阅者继续解码。 */
  setPage(epoch: number, options?: SetBrowserFramePageOptions): void {
    if (epoch <= this.pageEpoch || this.closed) return
    this.pageEpoch = epoch
    this.latestJpeg = undefined
    this.videoBootstrap = undefined
    if (options?.preserveVideo) return
    this.latestVideoSequence = 0
    for (const subscriber of this.subscribers) {
      if (subscriber.codec === 'h264') {
        subscriber.videoQueue.length = 0
        subscriber.needsKeyframe = true
      }
    }
  }

  /** 发布一帧 JPEG 画面；Chrome 的 ACK 由取帧方独立发出，不等待网络拥塞。 */
  publish(header: BrowserFrameHeader, jpeg: Uint8Array): boolean {
    if (this.closed || header.pageEpoch !== this.pageEpoch || header.sequence <= (this.latestJpeg?.sequence ?? 0)) return false
    const packet = encodeBrowserFrame(header, jpeg)
    if (!packet) return false
    this.latestJpeg = { sequence: header.sequence, packet }
    this.flush()
    return true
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
      if (subscriber.codec !== 'h264') continue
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

  /** 按指定编码订阅画面。H.264 仅在缓存仍新鲜且参考帧完整时立即补发。 */
  subscribe(sink: BrowserFrameSink, codec: BrowserStreamCodec = 'jpeg'): () => void {
    if (this.closed) throw new Error('浏览器画面分发已关闭')
    const subscriber: Subscriber = {
      sink,
      codec,
      sentEpoch: 0,
      sentSequence: 0,
      sentAt: -Infinity,
      inFlightCount: 0,
      needsKeyframe: codec === 'h264',
      videoQueue: [],
    }
    this.subscribers.add(subscriber)
    if (codec === 'h264') {
      this.h264Count++
      const bootstrap = this.videoBootstrap
      if (bootstrap && performance.now() - bootstrap.startedAt <= MAX_H264_BOOTSTRAP_AGE_MS) {
        subscriber.videoQueue.push(...bootstrap.packets)
        subscriber.needsKeyframe = false
      }
    } else {
      this.jpegCount++
    }
    this.notifySubscribersChange()
    this.flush()
    return () => {
      if (!this.subscribers.delete(subscriber)) return
      if (subscriber.codec === 'h264') this.h264Count--
      else this.jpegCount--
      if (!this.subscribers.size) this.clearTimer()
      this.notifySubscribersChange()
    }
  }

  /** 主动断开指定编码轨的订阅连接（例如视频编码进程意外退出时触发客户端自动回退）。 */
  disconnectCodec(codec: BrowserStreamCodec): void {
    let removed = false
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.codec === codec) {
        this.disconnect(subscriber, false)
        removed = true
      }
    }
    if (!this.subscribers.size) this.clearTimer()
    if (removed) this.notifySubscribersChange()
  }

  /** 关闭本次浏览器代际的所有画面流与计时器，不保留页面数据供下一代复用。 */
  close(): void {
    this.closed = true
    this.latestJpeg = undefined
    this.videoBootstrap = undefined
    this.clearTimer()
    const hadSubscribers = this.subscribers.size > 0
    for (const subscriber of [...this.subscribers]) this.disconnect(subscriber, false)
    if (hadSubscribers) this.notifySubscribersChange()
  }

  private notifySubscribersChange(): void {
    this.onSubscribersChange?.({ jpeg: this.jpegCount, h264: this.h264Count })
  }

  private clearTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private disconnect(subscriber: Subscriber, notify = true): void {
    if (!this.subscribers.delete(subscriber)) return
    if (subscriber.codec === 'h264') this.h264Count--
    else this.jpegCount--
    subscriber.videoQueue.length = 0
    try { subscriber.sink.close() } catch { /* 传输收尾失败不能阻塞其余订阅者。 */ }
    if (notify) this.notifySubscribersChange()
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
        if (subscriber.codec === 'jpeg') {
          if (subscriber.inFlightCount === 0 && sink.bufferedAmount === 0) {
            subscriber.blockedSince = undefined
            const frame = this.latestJpeg
            if (frame && !(subscriber.sentEpoch === this.pageEpoch && subscriber.sentSequence === frame.sequence)) {
              const eligible = subscriber.sentAt + JPEG_FRAME_INTERVAL_MS
              if (eligible > now) {
                next = Math.min(next, eligible)
              } else {
                subscriber.sentAt = now
                subscriber.sentEpoch = this.pageEpoch
                subscriber.sentSequence = frame.sequence
                this.writePacket(subscriber, frame.packet)
              }
            }
          }
          if (subscriber.inFlightCount > 0 || sink.bufferedAmount > 0) {
            const deadline = (subscriber.blockedSince ??= now) + MAX_CONGESTION_MS
            if (deadline <= now) {
              this.disconnect(subscriber)
            } else if (sink.bufferedAmount > 0) {
              next = Math.min(next, now + CONGESTION_POLL_MS, deadline)
            } else {
              next = Math.min(next, deadline)
            }
          }
        } else {
          while (
            subscriber.videoQueue.length > 0 &&
            subscriber.inFlightCount < MAX_H264_INFLIGHT &&
            sink.bufferedAmount < H264_MAX_BUFFERED_BYTES
          ) {
            this.writePacket(subscriber, subscriber.videoQueue.shift()!)
          }
          if (subscriber.inFlightCount === 0 && sink.bufferedAmount === 0) {
            subscriber.blockedSince = undefined
          } else {
            const deadline = (subscriber.blockedSince ??= now) + MAX_CONGESTION_MS
            if (deadline <= now) {
              this.disconnect(subscriber)
            } else if (subscriber.videoQueue.length > 0 && sink.bufferedAmount >= H264_MAX_BUFFERED_BYTES) {
              next = Math.min(next, now + CONGESTION_POLL_MS, deadline)
            } else {
              next = Math.min(next, deadline)
            }
          }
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
