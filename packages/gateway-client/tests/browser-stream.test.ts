import { afterEach, expect, it, vi } from 'vitest'
import { KeikoGatewayClient, parseBrowserVideoFrame } from '../src/index.js'

const gateway = new KeikoGatewayClient({ baseUrl: 'https://gateway.example/workbench', token: 'test-token' })
const input = { clientId: 'test-browser', mode: 'view' } as const
const handlers = { onOpen: vi.fn(), onClose: vi.fn(), onError: vi.fn() }

function buildVideoPacket(options: {
  keyFrame: boolean
  frameId: number
  pageEpoch: number
  width: number
  height: number
  stripeY?: number
  payload: Uint8Array
}): ArrayBuffer {
  const out = new Uint8Array(16 + options.payload.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, 0x04)
  view.setUint8(1, 0x10 | (options.keyFrame ? 1 : 0))
  view.setUint16(2, options.frameId, false)
  view.setUint32(4, options.pageEpoch, false)
  view.setUint16(8, options.width, false)
  view.setUint16(10, options.height, false)
  view.setUint16(12, options.stripeY ?? 0, false)
  view.setUint16(14, 0, false)
  out.set(options.payload, 16)
  return out.buffer
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('状态和事件缺少后端或使用已废弃后端时拒绝连接', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const onState = vi.fn()
  for (const videoBackend of [undefined, 'ffmpeg', 'unknown']) {
    const data = { status: 'running', videoBackend, environment: { videoCodecs: ['h264'] }, install: { supported: true } }
    fetch.mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data }))
    await expect(gateway.getManagedBrowser()).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
    fetch.mockResolvedValueOnce(new Response('event: state\ndata: ' + JSON.stringify(data) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    await expect(gateway.consumeManagedBrowser(onState)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
  }
  expect(onState).not.toHaveBeenCalled()
})

it('旧快照和含本次诊断的快照经 HTTP 与 SSE 保持相同语义', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const diagnostics of [{}, {
    restrictions: 'verified', runtime: { version: '159.0.8154.58', compositing: 'unknown', video: 'first-frame' },
  }]) {
    const data = {
      status: 'running', videoBackend: 'selkies', install: { supported: true },
      environment: { videoCodecs: ['h264'], selkies: { version: '2.3.0', maxBitrateKbps: 5000 } }, ...diagnostics,
    }
    fetch.mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data }))
    const status = await gateway.getManagedBrowser()
    expect(status).toEqual(data)
    const onState = vi.fn()
    fetch.mockResolvedValueOnce(new Response('event: state\ndata: ' + JSON.stringify(data) + '\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    await gateway.consumeManagedBrowser(onState)
    expect(onState).toHaveBeenCalledExactlyOnceWith(status)
  }
})

it('接受 Selkies WebSocket 后端与初始视口启动请求，拒绝用途不明的流票据', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const data = {
    status: 'running', videoBackend: 'selkies', install: { supported: true },
    environment: { videoCodecs: ['h264'], selkies: { version: '2.3.0', maxBitrateKbps: 5000 } },
  }
  fetch.mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data }))
  await expect(gateway.openManagedBrowser({ viewport: { width: 1024, height: 760 } })).resolves.toMatchObject({ videoBackend: 'selkies' })
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ viewport: { width: 1024, height: 760 } })

  fetch.mockResolvedValueOnce(Response.json({
    code: 0, msg: 'success', data: { mode: 'view', codec: 'h264', ticket: 'invalid-for-upgrade' },
  }))
  await expect(gateway.connectManagedBrowser(input, handlers)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
})

function installStreamSocket() {
  const sent: string[] = []
  class StreamSocket extends EventTarget {
    static OPEN = 1
    static CLOSING = 2
    static current: StreamSocket
    protocol = 'keiko-browser.v1'
    readyState = 1
    bufferedAmount = 0
    constructor(readonly url?: URL) { super(); StreamSocket.current = this }
    send(payload: string) { sent.push(payload) }
    close() { this.readyState = 3 }
  }
  vi.stubGlobal('WebSocket', StreamSocket)
  return { StreamSocket, sent }
}

it('控制端先为输入预留上行空间，区分本地积压和关闭，旧确认不补发', async () => {
  const { StreamSocket, sent } = installStreamSocket()
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    code: 0, msg: 'success', data: { ticket: 'd'.repeat(43), mode: 'control', purpose: 'stream', codec: 'h264' },
  }))
  const stream = await gateway.connectManagedBrowser({ ...input, mode: 'control', leaseEpoch: 1 }, handlers)
  expect(StreamSocket.current.url?.href).toBe('wss://gateway.example/workbench/v1/streams/browser/media')
  const copy = { pageEpoch: 1, action: { kind: 'copy' } } as const
  StreamSocket.current.bufferedAmount = 16 * 1024
  expect(stream.sendAck(3, 2)).toBe(false)
  expect(stream.inputBackpressured).toBe(false)
  expect(stream.send(copy)).toBe(true)
  StreamSocket.current.bufferedAmount = 32 * 1024
  expect(stream.inputBackpressured).toBe(true)
  expect(stream.send(copy)).toBe(false)
  StreamSocket.current.bufferedAmount = 0
  expect(stream.sendAck(4, 1)).toBe(true)
  expect(sent.map(message => JSON.parse(message))).toEqual([copy, { type: 'ack', frameId: 4, heldMs: 1 }])
  stream.close()
  expect(stream.inputBackpressured).toBe(false)
  expect(stream.send(copy)).toBe(false)
})

it('单路画面连接接收 H.264 二进制帧、测速填充包、文本事件并支持观看端上报帧确认，拒绝非法二进制包', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const { StreamSocket, sent } = installStreamSocket()
  const onCursor = vi.fn()
  const onFrame = vi.fn()
  const onPadding = vi.fn()
  const onStats = vi.fn()
  fetch.mockResolvedValueOnce(Response.json({
    code: 0, msg: 'success', data: { ticket: 'c'.repeat(43), mode: 'view', purpose: 'stream', codec: 'h264' },
  }))
  const stream = await gateway.connectManagedBrowser(input, { ...handlers, onCursor, onFrame, onPadding, onStats })

  const cursorImage = { pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 4, hotY: 2, handle: 42 }
  StreamSocket.current.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'cursor', cursor: cursorImage }) }))
  expect(onCursor).toHaveBeenCalledExactlyOnceWith(cursorImage)

  StreamSocket.current.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1 }),
  }))
  const stats = { type: 'stats', targetBitrateKbps: 2000, maxBitrateKbps: 5000, viewerCount: 1 }
  expect(onStats).toHaveBeenCalledExactlyOnceWith(stats)
  const diagnostics = {
    frameAckMs: 20, transportMs: 14, pendingFrames: 1, bufferedBytes: 1024,
    inputQueueMs: null, droppedFrames: 0, keyframeWaits: 0,
  }
  const report = (value: unknown) => StreamSocket.current.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ ...stats, diagnostics: value }),
  }))
  report(diagnostics)
  expect(onStats).toHaveBeenLastCalledWith({ ...stats, diagnostics })
  const control = { ...diagnostics, inputQueueMs: 34, writerCheckMs: 0, eventLoopLagMs: 23 }
  report(control)
  expect(onStats).toHaveBeenLastCalledWith({ ...stats, diagnostics: control })
  report({ ...diagnostics, writerCheckMs: null, eventLoopLagMs: null })
  expect(onStats).toHaveBeenLastCalledWith({ ...stats, diagnostics: { ...diagnostics, writerCheckMs: null, eventLoopLagMs: null } })
  report({ ...diagnostics, writerCheckMs: -1, eventLoopLagMs: 0.5 })
  expect(onStats).toHaveBeenLastCalledWith({ ...stats, diagnostics })
  report({ ...diagnostics, pendingFrames: -1 })
  expect(onStats).toHaveBeenLastCalledWith(stats)
  expect(stream.open).toBe(true)
  StreamSocket.current.bufferedAmount = 16 * 1024
  expect(stream.inputBackpressured).toBe(false)

  const payload = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f])
  const packet = buildVideoPacket({ keyFrame: true, frameId: 42, pageEpoch: 7, width: 1280, height: 800, payload })
  StreamSocket.current.dispatchEvent(new MessageEvent('message', { data: packet }))
  expect(onFrame).toHaveBeenCalledTimes(1)
  expect(parseBrowserVideoFrame(packet)?.header).toEqual({
    codec: 'h264', keyFrame: true, frameId: 42, pageEpoch: 7, width: 1280, height: 800, stripeY: 0,
  })

  StreamSocket.current.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([0x07, 1, 2, 3]).buffer }))
  expect(onPadding).toHaveBeenCalledExactlyOnceWith(4)

  expect(stream.sendAck(42, 12.4)).toBe(true)
  expect(JSON.parse(sent[0]!)).toEqual({ type: 'ack', frameId: 42, heldMs: 12 })
  expect(stream.open).toBe(true)

  StreamSocket.current.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([0x02, 1, 0, 0]).buffer }))
  expect(stream.open).toBe(false)
})

it('省略编码时明确请求 H.264，拒绝未声明编码或返回其他编码的票据', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const codec of [undefined, 'vp9']) {
    fetch.mockResolvedValueOnce(Response.json({
      code: 0, msg: 'success', data: { mode: 'view', purpose: 'stream', codec, ticket: 'invalid-for-upgrade' },
    }))
    await expect(gateway.connectManagedBrowser(input, handlers)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
  }
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const [address, request] of fetch.mock.calls) {
    expect(String(address)).toBe('https://gateway.example/workbench/v1/browser/tickets')
    expect(JSON.parse(String(request?.body))).toEqual({ ...input, purpose: 'stream', codec: 'h264' })
  }
})
