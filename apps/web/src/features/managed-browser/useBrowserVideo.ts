import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { BrowserVideoFrame } from '@keiko/gateway-client'
import type { BrowserStreamStats, BrowserViewport } from '@keiko/protocol/gateway'

const DEFAULT_AVC_CODEC = 'avc1.42e028'
// 本地单帧解码仅需数毫秒，适当放宽队列阈值以避免网络/反代短突发误触发 needsKeyframe 冻屏。
const MAX_PENDING_VIDEO_FRAMES = 24
const STALE_DECODE_MS = 100
// 短时间突发解码输出合并到下一次刷新，正常间隔的帧在前台解码后直接提交画布以降低交互延迟。
const PAINT_BURST_MS = 8

/** 已在客户端画布呈现并校验的页面代际与 CSS 视口，用于精确对齐鼠标/滚轮坐标。 */
export interface PaintedBrowserViewport extends BrowserViewport {
  readonly pageEpoch: number
}

/** 前端 WebCodecs 渲染与服务端带宽上限合并后的实时诊断采样。 */
export interface BrowserVideoStatsSnapshot {
  readonly connected: boolean
  readonly fps: number
  readonly mbps: string
  readonly decodeMs?: string
  readonly dropped: number
  readonly targetBitrateKbps?: number
  readonly maxBitrateKbps?: number
  readonly viewerCount?: number
}

/** 检查当前浏览器环境是否支持 WebCodecs H.264 解码（需安全上下文）。 */
export function webCodecsPlaybackError(environment: {
  readonly isSecureContext?: boolean
  readonly VideoDecoder?: typeof VideoDecoder
  readonly EncodedVideoChunk?: typeof EncodedVideoChunk
} = globalThis): string | null {
  if (!environment.isSecureContext) return '请通过 HTTPS 或 localhost 访问工作台，以播放托管浏览器画面。'
  if (typeof environment.VideoDecoder !== 'function' || typeof environment.EncodedVideoChunk !== 'function') {
    return '当前浏览器不支持 WebCodecs H.264 解码，请升级或更换浏览器。'
  }
  return null
}

/** 从 Annex-B 关键帧的 SPS NALU 提取精确的 WebCodecs avc1.PPCCLL 编码串，未命中时回退 Baseline L4.0。 */
export function extractAvcCodecString(annexB: Uint8Array): string {
  const limit = annexB.length - 6
  for (let i = 0; i <= limit; i++) {
    if (annexB[i] !== 0 || annexB[i + 1] !== 0) continue
    let startLen = 0
    if (annexB[i + 2] === 1) startLen = 3
    else if (annexB[i + 2] === 0 && annexB[i + 3] === 1) startLen = 4
    if (!startLen) continue
    const offset = i + startLen
    if (offset + 3 < annexB.length && (annexB[offset]! & 0x1f) === 7) {
      const hex = (value: number) => value.toString(16).padStart(2, '0')
      return `avc1.${hex(annexB[offset + 1]!)}${hex(annexB[offset + 2]!)}${hex(annexB[offset + 3]!)}`
    }
  }
  return DEFAULT_AVC_CODEC
}

interface PendingDecodedFrame {
  readonly videoFrame: VideoFrame
  readonly header: BrowserVideoFrame['header']
  readonly receivedAt: number
}

interface DecoderEntry {
  readonly decoder: VideoDecoder
  codec: string
  width: number
  height: number
  needsKeyframe: boolean
}

interface FrameTiming {
  readonly header: BrowserVideoFrame['header']
  readonly receivedAt: number
  readonly decodeSubmittedAt: number
}

/**
 * 托管浏览器 WebCodecs H.264 解码与 Canvas 渲染 Hook：
 * - 按帧头携带的 `pageEpoch` 与几何尺寸绘制到 `<canvas>`，并丢旧保新防止渲染积压；
 * - 前台可见时正常解码帧直接提交画布，短时间突发或后台标签合并到下一次刷新；
 * - 只对成功提交到画布的帧逐次立即回传 `ack(frameId, heldMs)`，为 Selkies 拥塞控制提供准确反馈。
 */
export function useBrowserVideo(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  onAck: (frameId: number, heldMs?: number) => void,
) {
  const [painted, setPainted] = useState<PaintedBrowserViewport>()
  const [videoSize, setVideoSize] = useState<BrowserViewport>()
  const [decoderError, setDecoderError] = useState('')
  const onAckRef = useRef(onAck)
  onAckRef.current = onAck

  const runtimeRef = useRef({
    decoders: new Map<number, DecoderEntry>(),
    timings: new Map<number, FrameTiming>(),
    pendingPaint: new Map<number, PendingDecodedFrame>(),
    rafId: undefined as number | undefined,
    timestampUs: 0,
    lastPaintAt: -Infinity,
    lastAckEpoch: 0,
    contextNode: null as HTMLCanvasElement | null,
    context2d: null as CanvasRenderingContext2D | null,
    canvasWidth: 0,
    canvasHeight: 0,
    // 累计诊断计数器（区间差分由诊断面板采样计算）。
    framesDecoded: 0,
    framesPainted: 0,
    totalHeldMs: 0,
    bytesReceived: 0,
    totalDecodeMs: 0,
    framesDropped: 0,
    keyframeWaits: 0,
    inputFailures: 0,
    serverStats: undefined as BrowserStreamStats | undefined,
  })

  const clearDecoders = useCallback(() => {
    const rt = runtimeRef.current
    if (rt.rafId !== undefined) cancelAnimationFrame(rt.rafId)
    rt.rafId = undefined
    rt.lastPaintAt = -Infinity
    for (const entry of rt.decoders.values()) {
      try {
        if (entry.decoder.state !== 'closed') entry.decoder.close()
      } catch { /* 关闭已终止解码器时忽略异常。 */ }
    }
    rt.decoders.clear()
    rt.timings.clear()
    for (const item of rt.pendingPaint.values()) {
      try { item.videoFrame.close() } catch { /* ignore */ }
    }
    rt.pendingPaint.clear()
  }, [])

  const paintPending = useCallback(() => {
    const rt = runtimeRef.current
    rt.rafId = undefined
    const node = canvasRef.current
    if (node && (rt.contextNode !== node || !rt.context2d)) {
      rt.contextNode = node
      // 低延迟是浏览器提示，不支持时仍沿用普通 Canvas 2D。
      rt.context2d = node.getContext('2d', { alpha: false, desynchronized: true }) ?? node.getContext('2d')
    }
    const ctx = rt.context2d
    if (!node || !ctx || rt.pendingPaint.size === 0) {
      for (const item of rt.pendingPaint.values()) {
        try { item.videoFrame.close() } catch { /* ignore */ }
      }
      rt.pendingPaint.clear()
      return
    }
    let latest: PendingDecodedFrame | undefined
    let latestTimestamp = -Infinity
    let resized = false
    for (const item of rt.pendingPaint.values()) {
      const { videoFrame, header } = item
      try {
        const frameWidth = videoFrame.displayWidth || header.width
        const frameHeight = videoFrame.displayHeight || header.height
        if (header.stripeY === 0 && (node.width !== frameWidth || node.height !== frameHeight)) {
          node.width = frameWidth
          node.height = frameHeight
          rt.canvasWidth = frameWidth
          rt.canvasHeight = frameHeight
          resized = true
        }
        ctx.drawImage(videoFrame, 0, header.stripeY)
        // 同条带覆盖不会改变 Map 顺序；用本地递增的解码时间戳选择本批最新帧，兼容帧号回绕。
        if (videoFrame.timestamp > latestTimestamp) {
          latestTimestamp = videoFrame.timestamp
          latest = item
        }
      } finally {
        try { videoFrame.close() } catch { /* ignore */ }
      }
    }
    rt.pendingPaint.clear()
    if (!latest) return
    const { header, receivedAt } = latest
    const now = performance.now()
    const heldMs = Math.max(0, now - receivedAt)
    rt.lastPaintAt = now
    rt.framesPainted += 1
    rt.totalHeldMs += heldMs
    const epochChanged = header.pageEpoch !== rt.lastAckEpoch
    // 尺寸与代际稳定时只更新画布和累计计数，不逐帧进入 React 状态队列。
    if (resized || epochChanged) {
      const width = rt.canvasWidth || header.width
      const height = rt.canvasHeight || header.height
      setVideoSize(current => current?.width === width && current.height === height ? current : { width, height })
      setPainted({ pageEpoch: header.pageEpoch, width, height })
    }
    rt.lastAckEpoch = header.pageEpoch
    onAckRef.current(header.frameId, heldMs)
  }, [canvasRef])

  const schedulePaint = useCallback((now: number) => {
    const rt = runtimeRef.current
    if (!globalThis.document?.hidden && now - rt.lastPaintAt >= PAINT_BURST_MS) {
      // 刷新回调尚未到达时，新的解码结果可以替换旧帧直接画，不能再让旧回调重复确认。
      if (rt.rafId !== undefined) cancelAnimationFrame(rt.rafId)
      paintPending()
      return
    }
    if (rt.rafId !== undefined) return
    if (typeof requestAnimationFrame === 'function') {
      rt.rafId = requestAnimationFrame(paintPending)
    } else {
      paintPending()
    }
  }, [paintPending])

  const getOrCreateDecoder = useCallback((header: BrowserVideoFrame['header'], codec: string): DecoderEntry | null => {
    const rt = runtimeRef.current
    if (header.stripeY === 0) {
      const existing = rt.decoders.get(0)
      if (existing && (existing.width !== header.width || existing.height !== header.height)) {
        clearDecoders()
      }
    }
    let existing = rt.decoders.get(header.stripeY)
    if (existing && header.keyFrame) {
      // 只在有独立解码起点时清空落后条带，不能跳过增量帧后沿用旧参考链。
      const now = performance.now()
      const pending = rt.pendingPaint.get(header.stripeY)
      const stale = existing.needsKeyframe || existing.decoder.decodeQueueSize >= MAX_PENDING_VIDEO_FRAMES ||
        (pending && now - pending.receivedAt >= STALE_DECODE_MS) ||
        Array.from(rt.timings.values()).some(t => t.header.stripeY === header.stripeY && now - t.receivedAt >= STALE_DECODE_MS)
      if (stale) {
        rt.decoders.delete(header.stripeY)
        if (existing.decoder.state !== 'closed') existing.decoder.close()
        existing = undefined
        for (const [timestamp, timing] of rt.timings) {
          if (timing.header.stripeY !== header.stripeY) continue
          rt.timings.delete(timestamp)
          rt.framesDropped++
        }
        if (pending) {
          rt.pendingPaint.delete(header.stripeY)
          pending.videoFrame.close()
          rt.framesDropped++
        }
      }
    }
    if (existing && existing.decoder.state === 'configured' && existing.width === header.width && existing.height === header.height) {
      if (header.keyFrame && existing.codec !== codec) {
        try {
          existing.decoder.configure({
            codec,
            codedWidth: header.width,
            codedHeight: header.height,
            optimizeForLatency: true,
          })
          existing.codec = codec
        } catch { /* 沿用当前配置。 */ }
      }
      return existing
    }
    if (!header.keyFrame) return null
    if (existing) {
      try {
        if (existing.decoder.state !== 'closed') existing.decoder.close()
      } catch { /* ignore */ }
      rt.decoders.delete(header.stripeY)
    }
    try {
      const decoder = new VideoDecoder({
        output: videoFrame => {
          const timestamp = videoFrame.timestamp
          const timing = rt.timings.get(timestamp)
          rt.timings.delete(timestamp)
          // 重连或尺寸变化后，旧解码器的迟到输出不得绘制或确认到新连接。
          if (!timing || rt.decoders.get(header.stripeY)?.decoder !== decoder) {
            videoFrame.close()
            return
          }
          const now = performance.now()
          rt.framesDecoded += 1
          rt.totalDecodeMs += Math.max(0, now - timing.decodeSubmittedAt)
          const frameHeader = timing.header
          const previous = rt.pendingPaint.get(frameHeader.stripeY)
          if (previous) {
            rt.framesDropped += 1
            try { previous.videoFrame.close() } catch { /* ignore */ }
          }
          rt.pendingPaint.set(frameHeader.stripeY, {
            videoFrame,
            header: frameHeader,
            receivedAt: timing.receivedAt,
          })
          schedulePaint(now)
        },
        error: () => {
          const current = rt.decoders.get(header.stripeY)
          if (current?.decoder !== decoder) return
          if (!current.needsKeyframe) rt.keyframeWaits++
          rt.decoders.delete(header.stripeY)
          try { if (decoder.state !== 'closed') decoder.close() } catch { /* ignore */ }
          setDecoderError('视频解码异常，正在等待新关键帧恢复…')
        },
      })
      decoder.configure({
        codec,
        codedWidth: header.width,
        codedHeight: header.height,
        optimizeForLatency: true,
      })
      const entry: DecoderEntry = {
        decoder,
        codec,
        width: header.width,
        height: header.height,
        needsKeyframe: false,
      }
      rt.decoders.set(header.stripeY, entry)
      setDecoderError('')
      return entry
    } catch {
      setDecoderError('当前浏览器无法初始化 H.264 解码器。')
      return null
    }
  }, [clearDecoders, schedulePaint])

  const pushFrame = useCallback((frame: BrowserVideoFrame) => {
    const rt = runtimeRef.current
    const receivedAt = performance.now()
    rt.bytesReceived += frame.data.byteLength + 16
    const codec = frame.header.keyFrame ? extractAvcCodecString(frame.data) : DEFAULT_AVC_CODEC
    const entry = getOrCreateDecoder(frame.header, codec)
    if (!entry) {
      rt.framesDropped += 1
      return
    }
    if (entry.needsKeyframe && !frame.header.keyFrame) {
      rt.framesDropped += 1
      return
    }
    if (!frame.header.keyFrame && entry.decoder.decodeQueueSize >= MAX_PENDING_VIDEO_FRAMES) {
      rt.keyframeWaits++
      entry.needsKeyframe = true
      rt.framesDropped += 1
      return
    }
    entry.needsKeyframe = false
    const timestamp = ++rt.timestampUs * 1000
    if (rt.timings.size > 64) {
      const oldest = rt.timings.keys().next().value
      if (oldest !== undefined) rt.timings.delete(oldest)
    }
    rt.timings.set(timestamp, {
      header: frame.header,
      receivedAt,
      decodeSubmittedAt: performance.now(),
    })
    try {
      entry.decoder.decode(new EncodedVideoChunk({
        type: frame.header.keyFrame ? 'key' : 'delta',
        timestamp,
        data: frame.data,
      }))
    } catch {
      rt.timings.delete(timestamp)
      rt.keyframeWaits++
      entry.needsKeyframe = true
      rt.framesDropped += 1
    }
  }, [getOrCreateDecoder])

  const recordPadding = useCallback((bytes: number) => {
    runtimeRef.current.bytesReceived += bytes
  }, [])

  const updateServerStats = useCallback((stats: BrowserStreamStats) => {
    runtimeRef.current.serverStats = stats
  }, [])

  const reset = useCallback((preserveDisplay = false) => {
    clearDecoders()
    setDecoderError('')
    const rt = runtimeRef.current
    rt.lastAckEpoch = 0
    rt.serverStats = undefined
    rt.keyframeWaits = 0
    if (!preserveDisplay) {
      rt.canvasWidth = 0
      rt.canvasHeight = 0
      setPainted(undefined)
      setVideoSize(undefined)
    }
  }, [clearDecoders])

  const recordInputFailure = useCallback(() => { runtimeRef.current.inputFailures++ }, [])

  const readCounters = useCallback(() => {
    const rt = runtimeRef.current
    return {
      timestamp: performance.now(),
      framesDecoded: rt.framesDecoded,
      framesPainted: rt.framesPainted,
      totalHeldMs: rt.totalHeldMs,
      bytesReceived: rt.bytesReceived,
      totalDecodeMs: rt.totalDecodeMs,
      framesDropped: rt.framesDropped,
      decodeQueue: Array.from(rt.decoders.values()).reduce((total, entry) => total + entry.decoder.decodeQueueSize, 0),
      keyframeWaits: rt.keyframeWaits,
      inputFailures: rt.inputFailures,
      serverStats: rt.serverStats,
    }
  }, [])

  useEffect(() => () => { clearDecoders() }, [clearDecoders])

  return {
    painted,
    videoSize,
    hasVideo: videoSize !== undefined,
    decoderError,
    pushFrame,
    recordPadding,
    recordInputFailure,
    updateServerStats,
    reset,
    readCounters,
  }
}
