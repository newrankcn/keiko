import type { BrowserStreamDiagnostics } from '@keiko/protocol/gateway'

const MAX_TRACKED_FRAMES = 128
const BUFFER_LIMIT_BYTES = 32 * 1024
const PADDING_LIMIT_BYTES = 128 * 1024
const DELTA_LIMIT_BYTES = 512 * 1024
const KEYFRAME_LIMIT_BYTES = 1024 * 1024
const SOFT_DELAY_MS = 40
const SUSTAINED_DELAY_MS = 100

/** 单个观看连接的发送窗口；仅记录编号和单调时钟，不缓存视频或代替客户端确认。 */
export class BrowserVideoFlow {
  private readonly sent = new Map<number, number>()
  private readonly awaitingKeyframe = new Set<number>()
  private baselineMs = Infinity
  private frameAckMs: number | null = null
  private transportMs: number | null = null
  private blockedSince: number | undefined
  private peakBufferedBytes = 0
  private droppedFrames = 0
  private keyframeWaits = 0

  /** 同一画布提交可能合并多帧，按发送顺序推进窗口，不能比较 16 位帧号的大小。 */
  acknowledge(frameId: number, heldMs?: number): void {
    const started = this.sent.get(frameId)
    if (started === undefined) return
    const elapsed = performance.now() - started
    this.frameAckMs = Math.round(elapsed)
    this.transportMs = heldMs === undefined ? null : Math.max(0, Math.round(elapsed - heldMs))
    this.baselineMs = Math.min(this.baselineMs, this.transportMs ?? this.frameAckMs)
    for (const id of this.sent.keys()) {
      this.sent.delete(id)
      if (id === frameId) break
    }
  }

  private extraDelay(now: number): number {
    const oldest = this.sent.values().next().value
    return oldest === undefined ? 0 : Math.max(0, now - oldest - this.baselineMs)
  }

  private observeBuffer(bufferedBytes: number, now: number): void {
    this.peakBufferedBytes = Math.max(this.peakBufferedBytes, bufferedBytes)
    if (bufferedBytes > BUFFER_LIMIT_BYTES) this.blockedSince ??= now
    else this.blockedSince = undefined
  }

  /** 拥塞时暂停诊断下发，但保留峰值，避免恢复后只能看到已经排空的缓冲。 */
  shouldSendDiagnostics(bufferedBytes: number): boolean {
    this.observeBuffer(bufferedBytes, performance.now())
    return bufferedBytes <= BUFFER_LIMIT_BYTES
  }

  /** 轻度积压先抑制测速填充，不干扰视频参考链。 */
  shouldSendPadding(bufferedBytes: number): boolean {
    const now = performance.now()
    this.observeBuffer(bufferedBytes, now)
    return !this.awaitingKeyframe.size && bufferedBytes <= PADDING_LIMIT_BYTES &&
      (this.sent.size < 2 || this.extraDelay(now) < SOFT_DELAY_MS)
  }

  /** 仅准入实际将发送的帧；丢失参考帧后，同一条带必须从关键帧恢复。 */
  admit(frameId: number, stripeY: number, keyFrame: boolean, bufferedBytes: number): boolean {
    const now = performance.now()
    this.observeBuffer(bufferedBytes, now)
    const stalled = this.blockedSince !== undefined && now - this.blockedSince >= SUSTAINED_DELAY_MS &&
      this.sent.size >= 3 && this.extraDelay(now) >= SUSTAINED_DELAY_MS
    const drop = keyFrame ? bufferedBytes > KEYFRAME_LIMIT_BYTES :
      this.awaitingKeyframe.has(stripeY) || bufferedBytes > DELTA_LIMIT_BYTES || stalled
    if (drop) {
      if (!this.awaitingKeyframe.has(stripeY)) this.keyframeWaits++
      this.awaitingKeyframe.add(stripeY)
      this.droppedFrames++
      return false
    }
    // 恢复后给新参考链一个完整观察窗口，避免旧计时立即切断第一帧增量。
    if (keyFrame && this.awaitingKeyframe.delete(stripeY)) this.blockedSince = undefined
    if (!this.sent.has(frameId)) this.sent.set(frameId, now)
    if (this.sent.size > MAX_TRACKED_FRAMES) this.sent.delete(this.sent.keys().next().value!)
    return true
  }

  /** 确认耗时只展示本周期最后一个有效样本，静止时不重复展示过期的往返值。 */
  sample(inputQueueMs: number | null): BrowserStreamDiagnostics {
    const result = {
      frameAckMs: this.frameAckMs, transportMs: this.transportMs, pendingFrames: this.sent.size,
      bufferedBytes: this.peakBufferedBytes, inputQueueMs, droppedFrames: this.droppedFrames, keyframeWaits: this.keyframeWaits,
    }
    this.peakBufferedBytes = 0
    this.frameAckMs = null
    this.transportMs = null
    return result
  }
}
