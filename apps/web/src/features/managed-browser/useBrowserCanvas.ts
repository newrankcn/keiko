import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { BrowserFrame } from '@keiko/gateway-client'
import type { BrowserFrameHeader, BrowserStreamCodec } from '@keiko/protocol/gateway'

const DEFAULT_AVC_CODEC = 'avc1.42e028'
const MAX_DECODER_QUEUE_SIZE = 12
const MAX_EARLY_VIDEO_FRAMES = 60

/** 将视图坐标映射到已绘制画面的 CSS viewport，拖到边界外时保留合法的末端坐标。 */
export function browserPagePoint(
  rect: { left: number; top: number; width: number; height: number }, viewport: Pick<BrowserFrameHeader, 'width' | 'height'>,
  clientX: number, clientY: number,
): { x: number; y: number } | undefined {
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    x: Math.min(viewport.width - 1, Math.max(0, (clientX - rect.left) * viewport.width / rect.width)),
    y: Math.min(viewport.height - 1, Math.max(0, (clientY - rect.top) * viewport.height / rect.height)),
  }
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

/**
 * 协商当前浏览器上下文最适合的画面编码：
 * - 仅在服务端支持 h264、当前处于安全上下文（HTTPS / localhost）且 WebCodecs 支持 H.264 时选用 'h264'；
 * - 纯 HTTP 测试环境或不支持 WebCodecs 时自动无感降级到 'jpeg'。
 */
export async function detectPreferredBrowserCodec(
  serverCodecs?: readonly BrowserStreamCodec[],
  environment?: {
    readonly isSecureContext?: boolean
    readonly VideoDecoder?: typeof VideoDecoder
    readonly EncodedVideoChunk?: typeof EncodedVideoChunk
  },
): Promise<BrowserStreamCodec> {
  if (!serverCodecs?.includes('h264')) return 'jpeg'
  const secure = environment?.isSecureContext ?? (typeof window !== 'undefined' && window.isSecureContext)
  const Decoder = environment?.VideoDecoder ?? (typeof VideoDecoder === 'function' ? VideoDecoder : undefined)
  const Chunk = environment?.EncodedVideoChunk ?? (typeof EncodedVideoChunk === 'function' ? EncodedVideoChunk : undefined)
  if (!secure || !Decoder || !Chunk) return 'jpeg'
  try {
    const hardware = await Decoder.isConfigSupported({ codec: DEFAULT_AVC_CODEC, hardwareAcceleration: 'prefer-hardware' })
    if (hardware.supported) return 'h264'
    const fallback = await Decoder.isConfigSupported({ codec: DEFAULT_AVC_CODEC, hardwareAcceleration: 'no-preference' })
    return fallback.supported ? 'h264' : 'jpeg'
  } catch {
    return 'jpeg'
  }
}

interface DecodedVideoMeta {
  readonly generation: number
  readonly pageEpoch: number
  readonly sequence: number
  readonly width: number
  readonly height: number
}

/**
 * 双轨 Canvas 渲染器：
 * - JPEG 轨：只保留最新待解码帧，零拷贝视图构造 Blob 并复用不透明 2D 上下文；
 * - H.264 轨：基于 WebCodecs VideoDecoder 低延迟解码绘制，异常时自动回调降级到 JPEG。
 */
export function useBrowserCanvas(onCodecFallback?: () => void) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const contextRef = useRef<{ node: HTMLCanvasElement; context: CanvasRenderingContext2D } | undefined>(undefined)
  const fallbackRef = useRef(onCodecFallback)
  fallbackRef.current = onCodecFallback
  const [painted, setPainted] = useState<BrowserFrameHeader>()
  const state = useRef({
    generation: 0,
    pageEpoch: undefined as number | undefined,
    paintedEpoch: undefined as number | undefined,
    tabId: undefined as string | null | undefined,
    pendingJpeg: undefined as Extract<BrowserFrame, { codec: 'jpeg' }> | undefined,
    drawingJpeg: false,
    jpegSequence: 0,
    videoSequence: 0,
    decoder: undefined as VideoDecoder | undefined,
    decoderCodec: undefined as string | undefined,
    decoderHardware: 'prefer-hardware' as HardwareAcceleration,
    videoDecodedAny: false,
    videoWaitingKey: true,
    videoTimestamp: 0,
    videoMeta: new Map<number, DecodedVideoMeta>(),
    earlyVideoFrames: [] as Array<Extract<BrowserFrame, { codec: 'h264' }>>,
  })

  const getContext = useCallback((node: HTMLCanvasElement): CanvasRenderingContext2D | null => {
    if (contextRef.current?.node === node) return contextRef.current.context
    const context = node.getContext('2d', { alpha: false })
    if (context) contextRef.current = { node, context }
    return context
  }, [])

  const closeDecoder = useCallback(() => {
    const render = state.current
    const decoder = render.decoder
    render.decoder = undefined
    render.decoderCodec = undefined
    render.videoDecodedAny = false
    render.videoWaitingKey = true
    render.videoSequence = 0
    render.videoMeta.clear()
    if (decoder && decoder.state !== 'closed') {
      try { decoder.close() } catch { /* 解码器收尾失败忽略。 */ }
    }
  }, [])

  const paintJpeg = useCallback(async function paintLatest(): Promise<void> {
    const render = state.current
    const frame = render.pendingJpeg
    if (!frame || render.drawingJpeg || !canvas.current || frame.pageEpoch !== render.pageEpoch) return
    render.pendingJpeg = undefined
    if (frame.sequence <= render.jpegSequence) return
    const generation = render.generation
    render.drawingJpeg = true
    try {
      const payload = frame.jpeg.buffer instanceof ArrayBuffer
        ? new Uint8Array(frame.jpeg.buffer, frame.jpeg.byteOffset, frame.jpeg.byteLength)
        : new Uint8Array(frame.jpeg)
      const image = await createImageBitmap(new Blob([payload], { type: 'image/jpeg' }))
      try {
        const node = canvas.current
        if (!node || generation !== render.generation || frame.pageEpoch !== render.pageEpoch) return
        const context = getContext(node)
        if (!context) return
        if (node.width !== image.width || node.height !== image.height) {
          node.width = image.width
          node.height = image.height
        }
        context.drawImage(image, 0, 0)
        render.jpegSequence = frame.sequence
        if (render.paintedEpoch !== frame.pageEpoch) {
          render.paintedEpoch = frame.pageEpoch
          const { pageEpoch, width, height, sequence } = frame
          setPainted({ pageEpoch, width, height, sequence })
        }
      } finally { image.close() }
    } catch { /* 解码失败时等待下一张完整帧。 */ }
    finally {
      render.drawingJpeg = false
      if (render.pendingJpeg) void paintLatest()
    }
  }, [getContext])

  const decodeVideoFrame = useCallback((frame: Extract<BrowserFrame, { codec: 'h264' }>) => {
    const render = state.current
    if (render.pageEpoch === undefined) {
      // WebSocket 首帧可能在 React layout effect 调用 setPage 前到达，暂存当前 GOP 供挂载后立即解码。
      if (frame.keyFrame) {
        render.earlyVideoFrames = [frame]
      } else if (render.earlyVideoFrames.length > 0 && render.earlyVideoFrames.length < MAX_EARLY_VIDEO_FRAMES) {
        render.earlyVideoFrames.push(frame)
      }
      return
    }
    if (frame.pageEpoch < render.pageEpoch || frame.sequence <= render.videoSequence) return
    if (render.videoWaitingKey && !frame.keyFrame) return
    if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
      fallbackRef.current?.()
      return
    }
    try {
      if (frame.keyFrame) {
        const codecString = extractAvcCodecString(frame.data)
        if (!render.decoder || render.decoder.state === 'closed' || render.decoderCodec !== codecString) {
          const previousSequence = render.videoSequence
          closeDecoder()
          render.videoSequence = previousSequence
          const decoder = new VideoDecoder({
            output: (videoFrame) => {
              try {
                const meta = render.videoMeta.get(videoFrame.timestamp)
                render.videoMeta.delete(videoFrame.timestamp)
                const node = canvas.current
                if (!node || !meta || meta.generation !== render.generation ||
                    (render.pageEpoch !== undefined && meta.pageEpoch < render.pageEpoch)) return
                const context = getContext(node)
                if (!context) return
                const targetWidth = videoFrame.displayWidth || meta.width
                const targetHeight = videoFrame.displayHeight || meta.height
                if (node.width !== targetWidth || node.height !== targetHeight) {
                  node.width = targetWidth
                  node.height = targetHeight
                }
                context.drawImage(videoFrame, 0, 0, targetWidth, targetHeight)
                render.videoDecodedAny = true
                if (render.paintedEpoch !== meta.pageEpoch) {
                  render.paintedEpoch = meta.pageEpoch
                  setPainted({ pageEpoch: meta.pageEpoch, width: meta.width, height: meta.height, sequence: meta.sequence })
                }
              } finally {
                videoFrame.close()
              }
            },
            error: () => {
              const canRetrySoftware = !render.videoDecodedAny && render.decoderHardware === 'prefer-hardware'
              closeDecoder()
              if (canRetrySoftware) {
                render.decoderHardware = 'no-preference'
              } else {
                fallbackRef.current?.()
              }
            },
          })
          try {
            decoder.configure({
              codec: codecString,
              optimizeForLatency: true,
              hardwareAcceleration: render.decoderHardware,
            })
          } catch (configureError) {
            if (render.decoderHardware !== 'prefer-hardware') throw configureError
            render.decoderHardware = 'no-preference'
            decoder.configure({
              codec: codecString,
              optimizeForLatency: true,
              hardwareAcceleration: 'no-preference',
            })
          }
          render.decoder = decoder
          render.decoderCodec = codecString
        }
        render.videoWaitingKey = false
      }
      const decoder = render.decoder
      if (!decoder || decoder.state !== 'configured') return
      // 解码队列严重积压时丢弃非关键帧并等待下一次关键帧恢复，避免画面滞后累积。
      if (decoder.decodeQueueSize > MAX_DECODER_QUEUE_SIZE && !frame.keyFrame) {
        render.videoWaitingKey = true
        return
      }
      render.videoSequence = frame.sequence
      const timestamp = ++render.videoTimestamp
      if (render.videoMeta.size > 64) {
        const oldest = render.videoMeta.keys().next().value
        if (oldest !== undefined) render.videoMeta.delete(oldest)
      }
      render.videoMeta.set(timestamp, {
        generation: render.generation,
        pageEpoch: frame.pageEpoch,
        sequence: frame.sequence,
        width: frame.width,
        height: frame.height,
      })
      decoder.decode(new EncodedVideoChunk({
        type: frame.keyFrame ? 'key' : 'delta',
        timestamp,
        data: frame.data,
      }))
    } catch {
      closeDecoder()
      fallbackRef.current?.()
    }
  }, [closeDecoder, getContext])

  const onFrame = useCallback((frame: BrowserFrame) => {
    const render = state.current
    if (render.pageEpoch !== undefined && frame.pageEpoch < render.pageEpoch) return
    if (frame.codec === 'h264') {
      decodeVideoFrame(frame)
      return
    }
    const old = render.pendingJpeg
    if (old && (old.pageEpoch > frame.pageEpoch || old.pageEpoch === frame.pageEpoch && old.sequence >= frame.sequence)) return
    render.pendingJpeg = frame
    void paintJpeg()
  }, [decodeVideoFrame, paintJpeg])

  const setPage = useCallback((pageEpoch: number | undefined, tabId?: string | null) => {
    const render = state.current
    const tabChanged = tabId !== render.tabId
    if (render.pageEpoch === pageEpoch && !tabChanged) return
    render.pageEpoch = pageEpoch
    render.tabId = tabId
    render.jpegSequence = 0
    if (pageEpoch === undefined) {
      render.generation++
      render.paintedEpoch = undefined
      render.pendingJpeg = undefined
      render.earlyVideoFrames = []
      closeDecoder()
      const node = canvas.current
      if (node) getContext(node)?.clearRect(0, 0, node.width, node.height)
      setPainted(undefined)
      return
    }
    if (render.pendingJpeg && render.pendingJpeg.pageEpoch < pageEpoch) render.pendingJpeg = undefined
    const continuousVideo = render.decoder?.state === 'configured'
    if (!continuousVideo) {
      render.generation++
      render.paintedEpoch = undefined
      render.videoWaitingKey = true
      if (tabChanged) {
        const node = canvas.current
        if (node) getContext(node)?.clearRect(0, 0, node.width, node.height)
        setPainted(undefined)
      }
    }
    if (render.earlyVideoFrames.length > 0) {
      const queued = render.earlyVideoFrames
      render.earlyVideoFrames = []
      for (const item of queued) decodeVideoFrame(item)
    }
    void paintJpeg()
  }, [closeDecoder, decodeVideoFrame, getContext, paintJpeg])

  useLayoutEffect(() => () => {
    state.current.generation++
    state.current.pendingJpeg = undefined
    state.current.earlyVideoFrames = []
    closeDecoder()
  }, [closeDecoder])

  return { canvas, painted, onFrame, setPage }
}
