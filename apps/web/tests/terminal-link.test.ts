import { afterEach, expect, it, vi } from 'vitest'
import { GatewayConnectionError, type TerminalConnection, type TerminalStreamEvent } from '@keiko/gateway-client'
import type { TerminalSessionAccess, TerminalTicket, TerminalTicketInput } from '@keiko/protocol/gateway'
import { startTerminalLink } from '../src/features/terminal/terminal-link.js'
import type { TerminalStatus } from '../src/features/terminal/workspace.js'

const target = { agentId: 'main', path: '/project' }
const access: TerminalSessionAccess = { terminalId: 'terminal-first', resumeToken: 'resume-first' }

/** 用独立可控的传输和 xterm 写回调复现断线时尚未完成的渲染。 */
function fixture(firstRequest?: Promise<TerminalTicket>) {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const issueTerminalTicket = vi.fn(async (input: TerminalTicketInput, _signal?: AbortSignal): Promise<TerminalTicket> =>
    ({ ...('terminalId' in input ? { terminalId: input.terminalId, resumeToken: input.resumeToken } : access), ticket: 'ws-ticket' }))
  if (firstRequest) issueTerminalTicket.mockReturnValueOnce(firstRequest)
  const streams: Array<TerminalConnection & { emit(event: TerminalStreamEvent): void }> = []
  const connectTerminal = vi.fn((_ticket: TerminalTicket, emit: (event: TerminalStreamEvent) => void, signal?: AbortSignal) => {
    const stream = { emit, write: vi.fn(() => true), resize: vi.fn(), acknowledge: vi.fn(), probe: vi.fn(), close: vi.fn() }
    signal?.addEventListener('abort', stream.close, { once: true })
    streams.push(stream)
    return stream
  })
  const closeTerminal = vi.fn(async (_access: TerminalSessionAccess) => {})
  const status = vi.fn<(status: TerminalStatus) => void>()
  const reset = vi.fn()
  const rendered: Array<{ data: string; done: () => void }> = []
  const onAuthenticationRequired = vi.fn()
  const size = { cols: 80, rows: 24 }
  const link = startTerminalLink({
    client: { issueTerminalTicket, connectTerminal, closeTerminal }, target, grid: () => size,
    render: (data, done) => rendered.push({ data, done }), reset, report: status, onAuthenticationRequired,
  })
  return { link, issueTerminalTicket, connectTerminal, closeTerminal, streams, status, rendered, reset, size, onAuthenticationRequired }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('以已渲染序号恢复，去重上一连接仍在渲染队列中的输出，不重放输入', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  const first = f.streams[0]!
  const payload = new Uint8Array([13])
  expect(f.link.write(payload)).toBe(false)
  first.emit({ type: 'ready' })
  first.emit({ type: 'output', seq: 1, data: '一' })
  first.emit({ type: 'output', seq: 2, data: '二' })
  f.rendered[0]!.done()
  expect(first.acknowledge).toHaveBeenLastCalledWith(1)

  first.emit({ type: 'disconnected', reason: 'network' })
  expect(f.link.write(payload)).toBe(false)
  expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'reconnecting', canReconnect: true }))
  await vi.advanceTimersByTimeAsync(500)
  expect(f.issueTerminalTicket).toHaveBeenLastCalledWith({ ...access, afterSeq: 1, ...f.size }, expect.any(AbortSignal))
  const second = f.streams[1]!
  first.emit({ type: 'output', seq: 3, data: '迟到的帧' })
  second.emit({ type: 'output', seq: 2, data: '二' })
  second.emit({ type: 'output', seq: 3, data: '三' })
  second.emit({ type: 'ready' })
  expect(f.rendered.map(value => value.data)).toEqual(['一', '二', '三'])
  expect(f.link.write(payload)).toBe(false)
  expect(second.acknowledge).not.toHaveBeenCalled()
  f.rendered[1]!.done()
  expect(second.acknowledge).toHaveBeenLastCalledWith(2)
  f.size.cols = 100
  f.rendered[2]!.done()
  expect(second.acknowledge).toHaveBeenLastCalledWith(3)
  expect(second.resize).toHaveBeenCalledExactlyOnceWith(100, 24)
  expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'ready' }))
  expect(second.write).not.toHaveBeenCalled()
  expect(f.link.write(payload)).toBe(true)
  expect(second.write).toHaveBeenCalledExactlyOnceWith(payload)
  expect(f.reset).not.toHaveBeenCalled()
  f.link.dispose()
  expect(f.closeTerminal).toHaveBeenCalledExactlyOnceWith(access)
})

it('网络重新上线时先探测旧连接，探测超时才排程重连，唤醒不触发并发尝试', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  const first = f.streams[0]!
  first.emit({ type: 'ready' })
  f.link.wake()
  f.link.wake()
  expect(first.probe).toHaveBeenCalledExactlyOnceWith(1)
  first.emit({ type: 'pong', id: 1 })
  await vi.advanceTimersByTimeAsync(6000)
  expect(f.connectTerminal).toHaveBeenCalledTimes(1)
  f.link.wake()
  expect(first.probe).toHaveBeenLastCalledWith(2)
  await vi.advanceTimersByTimeAsync(6000)
  expect(first.close).toHaveBeenCalledTimes(1)
  f.link.wake()
  f.link.wake()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.connectTerminal).toHaveBeenCalledTimes(2)
  expect(f.issueTerminalTicket).toHaveBeenLastCalledWith({ ...access, afterSeq: 0, ...f.size }, expect.any(AbortSignal))
  f.link.dispose()
})

it('接受缺口提示后继续渲染，确认会话结束后只允许点击重新连接创建新 Shell', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  f.streams[0]!.emit({ type: 'disconnected', reason: 'network' })
  await vi.advanceTimersByTimeAsync(500)
  const resumed = f.streams[1]!
  resumed.emit({ type: 'gap', afterSeq: 10 })
  resumed.emit({ type: 'output', seq: 11, data: '恢复' })
  resumed.emit({ type: 'ready' })
  expect(f.rendered.map(value => value.data)).toEqual(['', '恢复'])
  for (const { done } of f.rendered) done()
  expect(resumed.acknowledge).toHaveBeenCalledExactlyOnceWith(11)
  resumed.emit({ type: 'exit', code: 7 })
  f.link.wake()
  await vi.advanceTimersByTimeAsync(100_000)
  expect(f.issueTerminalTicket).toHaveBeenCalledTimes(2)
  expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'ended', outputGap: true, canReconnect: true, message: expect.stringContaining('7') }))
  f.link.reconnect()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.reset).toHaveBeenCalledTimes(1)
  expect(f.issueTerminalTicket).toHaveBeenLastCalledWith({ ...target, ...f.size }, expect.any(AbortSignal))
  f.link.dispose()
})

it('恢复鉴权失败交回统一认证流程，不自动继续重试或开启新 Shell', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  f.issueTerminalTicket.mockRejectedValueOnce(new GatewayConnectionError('登录凭据已失效', 'GATEWAY_AUTH_INVALID', 401))
  f.streams[0]!.emit({ type: 'disconnected', reason: 'network' })
  await vi.advanceTimersByTimeAsync(100_000)
  expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'waiting' }))
  expect(f.onAuthenticationRequired).toHaveBeenCalledTimes(1)
  expect(f.issueTerminalTicket).toHaveBeenCalledTimes(2)
  expect(f.connectTerminal).toHaveBeenCalledTimes(1)
  f.link.dispose()
})

it('过期恢复响应明确结束旧会话，不把恢复请求改为新建请求', async () => {
  const f = fixture()
  await vi.advanceTimersByTimeAsync(0)
  f.issueTerminalTicket.mockRejectedValueOnce(new GatewayConnectionError('终端会话已结束', 'TERMINAL_SESSION_ENDED', 410))
  f.streams[0]!.emit({ type: 'disconnected', reason: 'timeout' })
  await vi.advanceTimersByTimeAsync(100_000)
  expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'ended', canReconnect: true }))
  expect(f.issueTerminalTicket).toHaveBeenCalledTimes(2)
  expect(f.connectTerminal).toHaveBeenCalledTimes(1)
  expect(f.closeTerminal).toHaveBeenCalledExactlyOnceWith(access)
  f.link.dispose()
})

it('卸载时取消在途握手，已签发但迟到的首次票据只用于释放会话', async () => {
  let issued!: (ticket: TerminalTicket) => void
  const f = fixture(new Promise(resolve => { issued = resolve }))
  const signal = f.issueTerminalTicket.mock.calls[0]?.[1]
  f.link.dispose()
  expect(signal?.aborted).toBe(true)
  issued({ ...access, ticket: 'late-ticket' })
  await vi.advanceTimersByTimeAsync(0)
  expect(f.closeTerminal).toHaveBeenCalledExactlyOnceWith(access)
  expect(f.connectTerminal).not.toHaveBeenCalled()
})
