import { encodeBrowserFrame, encodeBrowserVideoFrame } from '@keiko/protocol/gateway'
import type { BrowserFrameHeader, BrowserStreamCodec } from '@keiko/protocol/gateway'

const VIEW_FRAME_INTERVAL_MS = 33
const CONTROL_FRAME_INTERVAL_MS = 16
const CONGESTION_POLL_MS = 16
const MAX_CONGESTION_MS = 3_000
const MAX_H264_BACKLOG = 15
const MAX_H264_INFLIGHT = 4
const H264_MAX_BUFFERED_BYTES = 256 * 1024
const MAX_H264_GOP_FRAMES = 60
const MAX_H264_GOP_BYTES = 512 * 1024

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
  /** Linux Xvfb 固定尺寸 H.264 连续推流时保留 GOP 缓存与已同步订阅者状态，避免导航时冻结等关键帧。 */
  readonly preserveVideo?: boolean
}

interface VideoPacket {
  readonly epoch: number
  readonly sequence: number
  readonly width: number
  readonly height: number
  readonly keyFrame: boolean
  readonly data: Uint8Array
  readonly packet: Uint8Array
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
  readonly videoQueue: VideoPacket[]
}

/**
 * 双轨画面分发中心：
 * - JPEG 轨：保留最新一帧，按观看/接管档节流并由 sendAsync 回调驱动，不积压旧帧；
 * - H.264 轨：缓存当前完整 GOP 供新连接 0ms 秒开，允许小窗口流水线发送与字节背压，仅在持续拥塞时跳至下一关键帧避免花屏。
 */
export class BrowserFrames {
  private readonly subscribers = new Set<Subscriber>()
  private readonly onSubscribersChange?: (counts: BrowserFrameSubscriberCounts) => void
  private pageEpoch = 0
  private latestJpeg?: { readonly sequence: number; readonly packet: Uint8Array }
  private latestVideoKeyframe?: VideoPacket
  private latestVideo?: VideoPacket
  private latestVideoGop: VideoPacket[] = []
  private latestVideoGopBytes = 0
  private latestVideoGopComplete = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private interval = VIEW_FRAME_INTERVAL_MS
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

  /** 页面切换、导航或视口变化时推进页面代际；H.264 连续推流时可选择保留解码上下文避免 1 秒冻结。 */
  setPage(epoch: number, options?: SetBrowserFramePageOptions): void {
    if (epoch <= this.pageEpoch || this.closed) return
    this.pageEpoch = epoch
    this.latestJpeg = undefined
    if (options?.preserveVideo) return
    this.latestVideoKeyframe = undefined
    this.latestVideo = undefined
    this.latestVideoGop = []
    this.latestVideoGopBytes = 0
    this.latestVideoGopComplete = false
    for (const subscriber of this.subscribers) {
      if (subscriber.codec === 'h264') {
        subscriber.videoQueue.length = 0
        subscriber.needsKeyframe = true
      }
    }
  }

  /** 将 JPEG 分发频率调整在观看（~30 FPS）或接管（~60 FPS）档。 */
  setControlling(controlling: boolean): void {
    const interval = controlling ? CONTROL_FRAME_INTERVAL_MS : VIEW_FRAME_INTERVAL_MS
    if (interval === this.interval || this.closed) return
    this.interval = interval
    this.flush()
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

  /** 发布一帧 Annex-B H.264 视频访问单元，自动维护当前 GOP 缓存与慢连接抗花屏恢复。 */
  publishVideo(header: BrowserFrameHeader, data: Uint8Array, keyFrame: boolean): boolean {
    if (this.closed || header.pageEpoch !== this.pageEpoch || header.sequence <= (this.latestVideo?.sequence ?? 0)) return false
    const packet = encodeBrowserVideoFrame(header, data, keyFrame)
    if (!packet) return false
    const entry: VideoPacket = {
      epoch: header.pageEpoch,
      sequence: header.sequence,
      width: header.width,
      height: header.height,
      keyFrame,
      data,
      packet,
    }
    this.latestVideo = entry
    if (keyFrame) {
      this.latestVideoKeyframe = entry
      this.latestVideoGop = [entry]
      this.latestVideoGopBytes = packet.byteLength
      this.latestVideoGopComplete = true
    } else if (this.latestVideoGopComplete) {
      if (this.latestVideoGop.length < MAX_H264_GOP_FRAMES && this.latestVideoGopBytes + packet.byteLength <= MAX_H264_GOP_BYTES) {
        this.latestVideoGop.push(entry)
        this.latestVideoGopBytes += packet.byteLength
      } else {
        this.latestVideoGopComplete = false
      }
    }
    for (const subscriber of this.subscribers) {
      if (subscriber.codec !== 'h264') continue
      if (keyFrame) {
        // 新关键帧到达可立即替换等待队列，避免无意义传输过期 GOP。
        subscriber.videoQueue.length = 0
        subscriber.videoQueue.push(entry)
        subscriber.needsKeyframe = false
      } else if (!subscriber.needsKeyframe) {
        if (subscriber.videoQueue.length >= MAX_H264_BACKLOG) {
          subscriber.videoQueue.length = 0
          subscriber.needsKeyframe = true
        } else {
          subscriber.videoQueue.push(entry)
        }
      }
    }
    this.flush()
    return true
  }

  /** 按指定编码订阅画面；静态 JPEG 页或已缓存的 H.264 当前 GOP 可立即推送给新连接。 */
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
      if (this.latestVideoGopComplete && this.latestVideoGop.length > 0) {
        for (const cached of this.latestVideoGop) {
          const stamped = this.stampVideoForCurrentEpoch(cached)
          if (stamped) subscriber.videoQueue.push(stamped)
        }
        subscriber.needsKeyframe = subscriber.videoQueue.length === 0
      } else if (this.latestVideoKeyframe) {
        const stamped = this.stampVideoForCurrentEpoch(this.latestVideoKeyframe)
        if (stamped) subscriber.videoQueue.push(stamped)
        subscriber.needsKeyframe = this.latestVideo !== this.latestVideoKeyframe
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
    this.latestVideoKeyframe = undefined
    this.latestVideo = undefined
    this.latestVideoGop = []
    this.latestVideoGopBytes = 0
    this.latestVideoGopComplete = false
    this.clearTimer()
    const hadSubscribers = this.subscribers.size > 0
    for (const subscriber of [...this.subscribers]) this.disconnect(subscriber, false)
    if (hadSubscribers) this.notifySubscribersChange()
  }

  private stampVideoForCurrentEpoch(entry: VideoPacket): VideoPacket | null {
    if (entry.epoch === this.pageEpoch) return entry
    const packet = encodeBrowserVideoFrame(
      { pageEpoch: this.pageEpoch, sequence: entry.sequence, width: entry.width, height: entry.height },
      entry.data,
      entry.keyFrame,
    )
    if (!packet) return null
    return { ...entry, epoch: this.pageEpoch, packet }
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
              const eligible = subscriber.sentAt + this.interval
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
            const video = subscriber.videoQueue.shift()!
            subscriber.sentAt = now
            subscriber.sentEpoch = video.epoch
            subscriber.sentSequence = video.sequence
            this.writePacket(subscriber, video.packet)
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
