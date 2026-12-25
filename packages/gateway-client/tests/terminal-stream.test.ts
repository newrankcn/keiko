import { afterEach, expect, it, vi } from 'vitest'
import { TERMINAL_INPUT_BYTES, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX } from '@keiko/protocol/gateway'
import { KeikoGatewayClient } from '../src/index.js'

const input = { agentId: 'main', path: '/project', cols: 80, rows: 24 }
const access = { terminalId: 'i'.repeat(22), resumeToken: 'r'.repeat(43) }
const ticket = { ...access, ticket: 't'.repeat(43) }
const gateway = new KeikoGatewayClient({ baseUrl: 'https://gateway.example/workbench', token: 'test-admin' })

class Socket extends EventTarget {
  static OPEN = 1
  static CLOSING = 2
  static current: Socket
  readyState = Socket.OPEN
  bufferedAmount = 0
  protocol = TERMINAL_PROTOCOL
  send = vi.fn()
  constructor(readonly url: string, readonly protocols: string[]) { super(); Socket.current = this }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}

function mockFetch(data: unknown = ticket) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ code: 0, msg: 'success', data }))
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('保留反代前缀、只在子协议携带票据，握手后按字节分片，主动取消不误报断线', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const fetch = mockFetch()
  const controller = new AbortController()
  const issued = await gateway.issueTerminalTicket(input, controller.signal)
  const event = vi.fn()
  const terminal = gateway.connectTerminal(issued, event, controller.signal)
  const socket = Socket.current
  expect(fetch.mock.calls[0]?.[0]).toBe('https://gateway.example/workbench/v1/terminal/tickets')
  expect(socket.url).toBe('wss://gateway.example/workbench/v1/streams/terminal')
  expect(socket.protocols).toEqual([TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX + ticket.ticket])
  const bytes = new TextEncoder().encode('x'.repeat(TERMINAL_INPUT_BYTES - 1) + '中文')
  expect(terminal.write(bytes)).toBe(false)
  socket.message({ type: 'ready' })
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'attached' }))
  expect(terminal.write(bytes)).toBe(true)
  const frames = socket.send.mock.calls.slice(1).map(([frame]) => frame as Uint8Array)
  expect(frames).toHaveLength(2)
  expect(Buffer.concat(frames)).toEqual(Buffer.from(bytes))
  socket.bufferedAmount = 1024 * 1024
  expect(terminal.write(bytes)).toBe(false)
  expect(socket.send).toHaveBeenCalledTimes(3)
  controller.abort()
  expect(socket.readyState).toBe(3)
  expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'ready' })
})

it('恢复申请随 HTTP 请求提交，支持在 ready 前确认输出，断线后不重放输入', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const fetch = mockFetch()
  const resumeInput = { ...access, afterSeq: 7, cols: 100, rows: 25 }
  const issued = await gateway.issueTerminalTicket(resumeInput)
  expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual(resumeInput)
  const event = vi.fn()
  const terminal = gateway.connectTerminal(issued, event)
  const socket = Socket.current
  const gap = { type: 'gap', afterSeq: 20 }
  const output = { type: 'output', seq: 21, data: '恢复输出' }
  socket.message(gap)
  socket.message(output)
  terminal.acknowledge(21)
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'ack', seq: 21 }))
  socket.message({ type: 'ready' })
  socket.close()
  expect(event.mock.calls.map(([value]) => value)).toEqual([gap, output, { type: 'ready' }, { type: 'disconnected', reason: 'network' }])
  expect(terminal.write(new Uint8Array([13]))).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('退出不是断线；显式关闭通过已认证 HTTP 请求结束终端', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const fetch = mockFetch(null)
  const event = vi.fn()
  gateway.connectTerminal(ticket, event)
  Socket.current.message({ type: 'exit', code: 7 })
  expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'exit', code: 7 })
  expect(Socket.current.readyState).toBe(3)
  await gateway.closeTerminal(access)
  expect(fetch.mock.calls[0]?.[0]).toBe('https://gateway.example/workbench/v1/terminal/close')
  const request = fetch.mock.calls[0]?.[1]
  expect(request).toMatchObject({ method: 'POST', keepalive: true })
  expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer test-admin')
  expect(JSON.parse(request?.body as string)).toEqual(access)
})

it('拒绝无法恢复的旧票据包络及意外改变会话身份的恢复票据', async () => {
  mockFetch({ ticket: ticket.ticket })
  await expect(gateway.issueTerminalTicket(input)).rejects.toMatchObject({ code: 'GATEWAY_PROTOCOL_MISMATCH' })
  vi.restoreAllMocks()
  mockFetch({ ...ticket, terminalId: 'o'.repeat(22) })
  await expect(gateway.issueTerminalTicket({ ...access, cols: 80, rows: 24, afterSeq: 0 })).rejects.toMatchObject({
    code: 'GATEWAY_PROTOCOL_MISMATCH',
  })
})
