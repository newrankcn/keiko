import { afterEach, expect, it, vi } from 'vitest'
import { TERMINAL_INPUT_BYTES, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const input = { agentId: 'main', path: '/project', cols: 80, rows: 24 }
const ticket = 'x'.repeat(43)
const gateway = new KeikoGatewayClient({ baseUrl: 'https://gateway.example/workbench', token: 'test-admin' })

class Socket extends EventTarget {
  static OPEN = 1
  static CLOSING = 2
  static current: Socket
  readyState = Socket.OPEN
  bufferedAmount = 0
  protocol = TERMINAL_PROTOCOL
  send = vi.fn()
  constructor(readonly url: URL, readonly protocols: string[]) { super(); Socket.current = this }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('保留反代前缀、仅子协议携带票据，握手后按字节分片，主动取消时不误报断线', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ code: 0, msg: 'success', data: { ticket } }))
  const event = vi.fn()
  const controller = new AbortController()
  const terminal = await gateway.connectTerminal(input, event, controller.signal)
  const socket = Socket.current
  expect(fetch.mock.calls[0]![0]).toBe('https://gateway.example/workbench/v1/terminal/tickets')
  expect(socket.url.href).toBe('wss://gateway.example/workbench/v1/streams/terminal')
  expect(socket.protocols).toEqual([TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX + ticket])
  const bytes = new TextEncoder().encode('x'.repeat(TERMINAL_INPUT_BYTES - 1) + '中文')
  expect(terminal.write(bytes)).toBe(false)
  socket.message({ type: 'ready' })
  expect(terminal.write(bytes)).toBe(true)
  const frames = socket.send.mock.calls.map(([frame]) => frame as Uint8Array)
  expect(frames).toHaveLength(2)
  expect(Buffer.concat(frames)).toEqual(Buffer.from(bytes))
  socket.bufferedAmount = 1024 * 1024
  expect(terminal.write(bytes)).toBe(false)
  expect(socket.send).toHaveBeenCalledTimes(2)
  controller.abort()
  expect(socket.readyState).toBe(3)
  expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'ready' })
})

it('异常断线后不重连或重放输入', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ code: 0, msg: 'success', data: { ticket } }))
  const event = vi.fn()
  const terminal = await gateway.connectTerminal(input, event)
  Socket.current.message({ type: 'ready' })
  Socket.current.close()
  expect(event).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error' }))
  expect(terminal.write(new Uint8Array([13]))).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
})
