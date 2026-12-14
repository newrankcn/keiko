import { afterEach, expect, it, vi } from 'vitest'
import { encodeBrowserVideoFrame } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const gateway = new KeikoGatewayClient({ baseUrl: 'https://gateway.example/workbench', token: 'test-token' })
const input = { clientId: 'test-browser', mode: 'view' } as const
const handlers = { onOpen: vi.fn(), onClose: vi.fn(), onFrame: vi.fn(), onError: vi.fn() }

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('状态和事件缺少后端或后端未知时拒绝连接，不从 H.264 自动推断 FFmpeg', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const onState = vi.fn()
  for (const videoBackend of [undefined, 'unknown']) {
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

it('接受声明的 WebRTC 和手动回滚后端，拒绝用途不明的流票据', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (const videoBackend of ['selkies', 'ffmpeg']) {
    const data = {
      status: 'running', videoBackend, install: { supported: true },
      environment: { videoCodecs: ['h264'], ...(videoBackend === 'selkies' ? { selkies: { publicPort: 443 } } : {}) },
    }
    fetch.mockResolvedValueOnce(Response.json({ code: 0, msg: 'success', data }))
    await expect(gateway.getManagedBrowser()).resolves.toMatchObject({ videoBackend })
  }
  fetch.mockResolvedValueOnce(Response.json({
    code: 0, msg: 'success', data: { mode: 'view', codec: 'h264', ticket: 'invalid-for-upgrade' },
  }))
  await expect(gateway.connectManagedBrowser(input, handlers)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
})

it('WebRTC 控制流拒绝 WebSocket 视频，只有显式注册 FFmpeg 帧回调才接受', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  class StreamSocket extends EventTarget {
    static OPEN = 1
    static CLOSING = 2
    static current: StreamSocket
    protocol = 'keiko-browser.v1'
    readyState = 1
    constructor() { super(); StreamSocket.current = this }
    close() { this.readyState = 3 }
  }
  vi.stubGlobal('WebSocket', StreamSocket)
  const frame = encodeBrowserVideoFrame(
    { pageEpoch: 1, sequence: 1, width: 1280, height: 800 }, new Uint8Array([0, 0, 1, 0x65, 0x88]), true,
  )!
  for (const onFrame of [undefined, vi.fn()]) {
    fetch.mockResolvedValueOnce(Response.json({
      code: 0, msg: 'success', data: { ticket: 'c'.repeat(43), mode: 'view', purpose: 'stream', codec: 'h264' },
    }))
    const stream = await gateway.connectManagedBrowser(input, { ...handlers, onFrame })
    StreamSocket.current.dispatchEvent(new MessageEvent('message', { data: frame.buffer }))
    expect(stream.open).toBe(Boolean(onFrame))
    if (onFrame) expect(onFrame).toHaveBeenCalledOnce()
    stream.close()
  }
})

it('使用独立票据和基础路径，重连再次申请，拒绝普通观看票据', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const open = vi.fn()
  class SignalSocket extends EventTarget {
    static OPEN = 1
    static CLOSING = 2
    protocol = 'keiko-browser.v1'
    readyState = 1
    constructor(url: URL, protocols: string[]) { super(); open(url.href, protocols) }
    close() { this.readyState = 3 }
  }
  vi.stubGlobal('WebSocket', SignalSocket)
  const options = { onSignal: vi.fn(), onClose: vi.fn() }
  for (const value of ['a', 'b']) {
    const ticket = value.repeat(43)
    fetch.mockResolvedValueOnce(Response.json({
      code: 0, msg: 'success', data: { ticket, mode: 'view', purpose: 'signaling', codec: 'h264' },
    }))
    const connection = await gateway.connectManagedBrowserSignaling(input.clientId, options)
    expect(open).toHaveBeenLastCalledWith('wss://gateway.example/workbench/v1/browser/webrtc/signaling', ['keiko-browser.v1', 'ticket.' + ticket])
    connection.close()
  }
  fetch.mockResolvedValueOnce(Response.json({
    code: 0, msg: 'success', data: { ticket: 'a'.repeat(43), mode: 'view', purpose: 'stream', codec: 'h264' },
  }))
  await expect(gateway.connectManagedBrowserSignaling(input.clientId, options)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
  for (const [address, request] of fetch.mock.calls) {
    expect(String(address)).toBe('https://gateway.example/workbench/v1/browser/tickets')
    expect(JSON.parse(String(request?.body))).toEqual({ ...input, purpose: 'signaling' })
  }
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(open).toHaveBeenCalledTimes(2)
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
