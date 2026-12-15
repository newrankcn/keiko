import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeBrowserVideoMetrics } from '../src/features/managed-browser/BrowserVideoStats.js'
import { extractAvcCodecString, useBrowserVideo, webCodecsPlaybackError } from '../src/features/managed-browser/useBrowserVideo.js'

/** 用 React 服务端渲染初始化 Hook；默认解码 2 ms、等待刷新 16 ms，不依赖真实 GPU 和显示器。 */
function playback(options: { readonly hidden?: boolean; readonly decodeMs?: number } = {}) {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  if (options.hidden !== undefined) {
    vi.stubGlobal('document', { hidden: options.hidden })
  }
  const closeFrame = vi.fn()
  let decodeQueueSize = 0
  vi.stubGlobal('EncodedVideoChunk', class {
    readonly timestamp: number
    constructor(init: EncodedVideoChunkInit) { this.timestamp = init.timestamp }
  })
  vi.stubGlobal('VideoDecoder', class {
    state = 'configured'
    configure = vi.fn()
    constructor(private readonly init: VideoDecoderInit) {}
    get decodeQueueSize() { return decodeQueueSize }
    close() { this.state = 'closed' }
    decode(chunk: EncodedVideoChunk) {
      // 即使解码期间发生重连或重建，也模拟旧解码器的迟到输出。
      setTimeout(() => this.init.output({ timestamp: chunk.timestamp, close: closeFrame } as unknown as VideoFrame), options.decodeMs ?? 2)
    }
  })
  const drawImage = vi.fn()
  const getContext = vi.fn<() => { drawImage: typeof drawImage } | null>(() => ({ drawImage }))
  const canvas = { current: { width: 0, height: 0, getContext } as unknown as HTMLCanvasElement }
  const ack = vi.fn()
  let video!: ReturnType<typeof useBrowserVideo>
  function Capture() {
    video = useBrowserVideo(canvas, ack)
    return null
  }
  renderToStaticMarkup(createElement(Capture))
  const push = (frameId: number, keyFrame = frameId === 1, pageEpoch = 1, stripeY = 0) => video.pushFrame({
    header: { codec: 'h264', keyFrame, frameId, pageEpoch, width: 800, height: 600, stripeY },
    data: new Uint8Array([0, 0, 1, 0x41]),
  })
  const setDecodeQueueSize = (size: number) => {
    decodeQueueSize = size
  }
  return { push, video, drawImage, getContext, ack, closeFrame, setDecodeQueueSize }
}

describe('托管浏览器画面绘制与确认', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('前台可见时解码后直绘并逐次确认，短突发在刷新时合并绘制剩余末帧，每帧恰好释放一次', () => {
    const { push, ack, drawImage, closeFrame, video } = playback({ hidden: false })
    push(1)
    vi.advanceTimersByTime(2)
    expect(ack.mock.calls).toEqual([[1, 2]])
    push(2)
    push(3)
    vi.advanceTimersByTime(2)
    expect(drawImage).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(16)
    expect(ack.mock.calls).toEqual([[1, 2], [3, 18]])
    expect(closeFrame).toHaveBeenCalledTimes(3)
    expect(video.readCounters()).toMatchObject({ framesDecoded: 3, framesPainted: 2, framesDropped: 1, totalHeldMs: 20 })
  })

  it('同一刷新内覆盖先到的条带后，按照接收顺序确认最新已绘制帧', () => {
    const { push, ack, drawImage, closeFrame } = playback({ hidden: true })
    push(65534, true, 1, 0)
    push(65535, true, 1, 320)
    push(0, false, 1, 0)
    vi.advanceTimersByTime(18)
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(ack.mock.calls).toEqual([[0, 18]])
    expect(closeFrame).toHaveBeenCalledTimes(3)
  })

  it('新帧追上时取消旧刷新，重连清理待画帧并忽略旧解码器的输出', () => {
    const { push, ack, video, closeFrame } = playback({ hidden: false })
    push(1)
    vi.advanceTimersByTime(2)
    push(2)
    vi.advanceTimersByTime(8)
    push(3)
    vi.advanceTimersByTime(2)
    expect(ack.mock.calls).toEqual([[1, 2], [3, 2]])
    push(4)
    vi.advanceTimersByTime(2)
    push(5)
    video.reset(true)
    push(6, true)
    vi.advanceTimersByTime(32)
    expect(ack.mock.calls).toEqual([[1, 2], [3, 2], [6, 2]])
    expect(closeFrame).toHaveBeenCalledTimes(6)
  })

  it('后台隐藏标签仍等待刷新绘制，但每次绘制后直接回传确认不节流', () => {
    const { push, ack, drawImage } = playback({ hidden: true })
    push(1)
    vi.advanceTimersByTime(2)
    expect(drawImage).not.toHaveBeenCalled()
    vi.advanceTimersByTime(16)
    push(2)
    vi.advanceTimersByTime(18)
    push(3, false, 2)
    vi.advanceTimersByTime(18)
    push(4, true, 2)
    vi.advanceTimersByTime(18)
    expect(drawImage).toHaveBeenCalledTimes(4)
    expect(ack.mock.calls).toEqual([[1, 18], [2, 18], [3, 18], [4, 18]])
  })

  it('短突发解码排队不轻易熔断，达到队列上限后等待下一个关键帧恢复', () => {
    const { push, ack, video, setDecodeQueueSize } = playback({ hidden: false })
    push(1, true)
    vi.advanceTimersByTime(10)
    // 轻微突发（如 10 帧排队）仍继续解码，不误触发冻屏。
    setDecodeQueueSize(10)
    push(2, false)
    vi.advanceTimersByTime(10)
    expect(ack.mock.calls).toEqual([[1, 2], [2, 2]])
    // 达到保护上限（24）时丢弃非关键帧，待下一个关键帧恢复。
    setDecodeQueueSize(24)
    push(3, false)
    setDecodeQueueSize(0)
    push(4, false)
    vi.advanceTimersByTime(10)
    expect(video.readCounters()).toMatchObject({ framesDecoded: 2, framesDropped: 2, keyframeWaits: 1 })
    push(5, true)
    vi.advanceTimersByTime(10)
    expect(ack.mock.calls).toEqual([[1, 2], [2, 2], [5, 2]])
  })

  it('关键帧到达时清理滞留超过 100 ms 的解码任务，旧输出仅释放而不绘制和确认', () => {
    const { push, ack, drawImage, closeFrame, video } = playback({ decodeMs: 120 })
    push(1)
    vi.advanceTimersByTime(101)
    push(2, true)
    vi.advanceTimersByTime(19)
    expect(closeFrame).toHaveBeenCalledOnce()
    expect(ack).not.toHaveBeenCalled()
    expect(drawImage).not.toHaveBeenCalled()
    vi.advanceTimersByTime(101)
    expect(ack.mock.calls).toEqual([[2, 120]])
    expect(closeFrame).toHaveBeenCalledTimes(2)
    expect(video.readCounters()).toMatchObject({ framesDecoded: 1, framesDropped: 1, keyframeWaits: 0 })
  })

  it('重连清空旧连接诊断，保留本面板累计输入失败数', () => {
    const { video, setDecodeQueueSize, push } = playback()
    const diagnostics = {
      frameAckMs: 23, transportMs: 18, pendingFrames: 2, bufferedBytes: 42,
      inputQueueMs: 29, writerCheckMs: 0, eventLoopLagMs: 16, droppedFrames: 3, keyframeWaits: 1,
    }
    video.updateServerStats({ type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1, diagnostics })
    video.recordInputFailure()
    push(1)
    setDecodeQueueSize(24)
    push(2)
    expect(computeBrowserVideoMetrics(video.readCounters())).toMatchObject({
      diagnostics, inputFailures: 1, decodeQueue: 24, keyframeWaits: 1,
    })
    video.reset(true)
    expect(video.readCounters()).toMatchObject({ serverStats: undefined, inputFailures: 1, decodeQueue: 0, keyframeWaits: 0 })
    vi.advanceTimersByTime(5)
  })

  it('画布无法绘制时只释放帧，不回传确认', () => {
    const { push, getContext, ack, closeFrame } = playback({ hidden: false })
    getContext.mockReturnValue(null)
    push(1)
    vi.advanceTimersByTime(20)
    expect(ack).not.toHaveBeenCalled()
    expect(closeFrame).toHaveBeenCalledOnce()
  })
})

describe('WebCodecs H.264 画面解码与诊断采样', () => {
  it('校验安全上下文与 WebCodecs 解码能力', () => {
    expect(webCodecsPlaybackError({ isSecureContext: false })).toMatch(/HTTPS|localhost/)
    expect(webCodecsPlaybackError({ isSecureContext: true })).toMatch(/WebCodecs/)
    expect(webCodecsPlaybackError({
      isSecureContext: true,
      VideoDecoder: class {} as unknown as typeof VideoDecoder,
      EncodedVideoChunk: class {} as unknown as typeof EncodedVideoChunk,
    })).toBeNull()
  })

  it('从 Annex-B SPS NALU 提取精确 avc1 编码串，缺失时回退 Baseline L4.0', () => {
    const sps4Byte = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0xac])
    expect(extractAvcCodecString(sps4Byte)).toBe('avc1.640028')

    const sps3Byte = new Uint8Array([0, 0, 1, 0x27, 0x42, 0xe0, 0x1f])
    expect(extractAvcCodecString(sps3Byte)).toBe('avc1.42e01f')

    const deltaOnly = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x01, 0x02])
    expect(extractAvcCodecString(deltaOnly)).toBe('avc1.42e028')
  })

  it('区分实际绘制与解码帧率，按采样区间计算平均耗时，静止时归零', () => {
    const first = {
      timestamp: 1000,
      framesDecoded: 10,
      framesPainted: 8,
      totalHeldMs: 40,
      bytesReceived: 100_000,
      totalDecodeMs: 25,
      framesDropped: 0,
      serverStats: { type: 'stats' as const, targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 2 },
    }
    const second = {
      timestamp: 2000,
      framesDecoded: 40,
      framesPainted: 33,
      totalHeldMs: 165,
      bytesReceived: 350_000,
      totalDecodeMs: 85,
      framesDropped: 1,
      serverStats: first.serverStats,
    }
    expect(computeBrowserVideoMetrics(second, first)).toEqual({
      fps: 30,
      paintFps: 25,
      heldMs: '5.0',
      mbps: '2.00',
      decodeMs: '2.0',
      dropped: 1,
      targetMbps: '2.00',
      maxMbps: '5.0',
      viewerCount: 2,
    })
    const idle = { ...second, timestamp: 3000 }
    expect(computeBrowserVideoMetrics(idle, second)).toMatchObject({
      fps: 0,
      paintFps: 0,
      heldMs: undefined,
      mbps: '0.00',
      decodeMs: undefined,
      dropped: 0,
    })
  })
})
