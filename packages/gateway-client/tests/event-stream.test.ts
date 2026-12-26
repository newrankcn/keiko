import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENT_STREAM_PROTOCOL, EVENT_STREAM_TICKET_PREFIX, GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { EventStreamClient, GatewayConnectionError, KeikoGatewayClient } from '../src/index.js'

const TICKET_A = 'a'.repeat(43)
const TICKET_B = 'b'.repeat(43)

class FakeEventSocket extends EventTarget {
  static OPEN = 1
  static CLOSING = 2
  static instances: FakeEventSocket[] = []
  readyState = FakeEventSocket.OPEN
  protocol = EVENT_STREAM_PROTOCOL
  sent: unknown[] = []
  closedCode: number | null = null

  constructor(readonly url: URL, readonly protocols: string[]) {
    super()
    FakeEventSocket.instances.push(this)
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw))
  }

  close(code = 1000) {
    if (this.readyState >= FakeEventSocket.CLOSING) return
    this.readyState = 3
    this.closedCode = code
    this.dispatchEvent(new CloseEvent('close', { code }))
  }

  emitOpen() {
    this.dispatchEvent(new Event('open'))
  }

  emitServer(message: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
  }

  drop(code = 1006) {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close', { code }))
  }
}

afterEach(() => {
  FakeEventSocket.instances = []
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('EventStreamClient 多路复用控制面客户端', () => {
  it('多个频道共享单条 WS，切换会话零重建连接，全部退订后按空闲窗口关闭', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeEventSocket)
    const issueTicket = vi.fn().mockResolvedValue({ ticket: TICKET_A })
    const client = new EventStreamClient({
      getEndpoint: () => new URL('https://gateway.example/keiko/v1/streams/events'),
      issueTicket,
      backoffMs: () => 20,
      idleCloseMs: 100,
    })

    const onSnapshot = vi.fn()
    const onChanged = vi.fn()
    const onRemoved = vi.fn()
    const unsubOverview = client.subscribeOverview({ onSnapshot, onChanged, onRemoved })

    await vi.advanceTimersByTimeAsync(0)
    expect(issueTicket).toHaveBeenCalledTimes(1)
    expect(FakeEventSocket.instances).toHaveLength(1)
    const ws = FakeEventSocket.instances[0]!
    expect(ws.url.href).toBe('wss://gateway.example/keiko/v1/streams/events')
    expect(ws.protocols).toEqual([EVENT_STREAM_PROTOCOL, EVENT_STREAM_TICKET_PREFIX + TICKET_A])

    ws.emitOpen()
    ws.emitServer({ type: 'ready' })
    expect(ws.sent).toEqual([{ type: 'subscribe', subId: 's1', channel: 'sessions.overview' }])

    // 分批快照仅在 done=true 时原子交付
    ws.emitServer({ type: 'event', subId: 's1', event: 'overview.snapshot', data: { index: 0, done: false, sessions: [{ id: 'a' }] } })
    expect(onSnapshot).not.toHaveBeenCalled()
    ws.emitServer({ type: 'event', subId: 's1', event: 'overview.snapshot', data: { index: 1, done: true, sessions: [{ id: 'b' }] } })
    expect(onSnapshot).toHaveBeenCalledExactlyOnceWith([{ id: 'a' }, { id: 'b' }])

    // 同一连接内切换会话只发 subscribe / unsubscribe，不新建 WS
    const onEvent1 = vi.fn()
    const unsubSess1 = client.subscribeSession('sess-1', { afterId: '10', onEvent: onEvent1 })
    expect(ws.sent.at(-1)).toEqual({ type: 'subscribe', subId: 's2', channel: 'session', sessionId: 'sess-1', afterId: '10' })
    unsubSess1()
    expect(ws.sent.at(-1)).toEqual({ type: 'unsubscribe', subId: 's2' })
    const unsubSess2 = client.subscribeSession('sess-2', { afterId: '0', onEvent: vi.fn() })
    expect(ws.sent.at(-1)).toEqual({ type: 'subscribe', subId: 's3', channel: 'session', sessionId: 'sess-2', afterId: '0' })
    expect(FakeEventSocket.instances).toHaveLength(1)

    // 退订全部频道后在 idleCloseMs 后自动关闭
    unsubOverview()
    unsubSess2()
    expect(ws.readyState).toBe(FakeEventSocket.OPEN)
    await vi.advanceTimersByTimeAsync(100)
    expect(ws.readyState).toBe(3)
  })

  it('断线自动退避重连，携带最新 cursor 续读 session 并立即通知 browser.status 清理输入', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeEventSocket)
    const issueTicket = vi.fn()
      .mockResolvedValueOnce({ ticket: TICKET_A })
      .mockResolvedValueOnce({ ticket: TICKET_B })
    const client = new EventStreamClient({
      getEndpoint: () => new URL('https://gateway.example/v1/streams/events'),
      issueTicket,
      backoffMs: () => 50,
    })

    const onEvent = vi.fn()
    const onBrowserDisconnected = vi.fn()
    const onBrowserReconnected = vi.fn()
    client.subscribeSession('sess-1', { afterId: '5', onEvent })
    client.subscribeBrowserStatus({
      onState: vi.fn(),
      onDisconnected: onBrowserDisconnected,
      onReconnected: onBrowserReconnected,
    })

    await vi.advanceTimersByTimeAsync(0)
    const first = FakeEventSocket.instances[0]!
    first.emitOpen()
    first.emitServer({ type: 'ready' })
    first.emitServer({
      type: 'event',
      subId: 's1',
      event: 'run.event',
      cursor: '12',
      data: { recordId: '12', runId: 'r1', seq: 2, type: 'model.text_delta', timestamp: '2026-01-01T00:00:00.000Z', data: { delta: 'hi' } },
    })
    expect(onEvent).toHaveBeenCalledTimes(1)

    // 断线立即通知 browser.status
    first.drop(1006)
    expect(onBrowserDisconnected).toHaveBeenCalledTimes(1)

    // 退避后申请新票据重连，并自动以最新 cursor=12 作为 afterId 续读
    await vi.advanceTimersByTimeAsync(50)
    expect(FakeEventSocket.instances).toHaveLength(2)
    const second = FakeEventSocket.instances[1]!
    second.emitOpen()
    second.emitServer({ type: 'ready' })
    expect(onBrowserReconnected).toHaveBeenCalledTimes(1)
    expect(second.sent).toContainEqual({
      type: 'subscribe', subId: 's1', channel: 'session', sessionId: 'sess-1', afterId: '12',
    })
    expect(second.sent).toContainEqual({
      type: 'subscribe', subId: 's2', channel: 'browser.status',
    })
  })

  it('收到 4001 或 HTTP 401 鉴权失效后立即停止重连并触发 onAuthError', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeEventSocket)
    const issueTicket = vi.fn().mockRejectedValueOnce(
      new GatewayConnectionError('unauthorized', GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID, 401),
    )
    const client = new EventStreamClient({
      getEndpoint: () => new URL('https://gateway.example/v1/streams/events'),
      issueTicket,
      backoffMs: () => 20,
    })

    const onAuthError = vi.fn()
    client.subscribeOverview({ onSnapshot: vi.fn(), onChanged: vi.fn(), onRemoved: vi.fn(), onAuthError })
    await vi.advanceTimersByTimeAsync(0)
    expect(onAuthError).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(issueTicket).toHaveBeenCalledTimes(1)
  })

  it('KeikoGatewayClient 经普通 HTTP 路径 /v1/events/tickets 取票并连接 /v1/streams/events', async () => {
    vi.stubGlobal('WebSocket', FakeEventSocket)
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ code: 0, msg: 'success', data: { ticket: TICKET_A } }),
    )
    const gateway = new KeikoGatewayClient({ baseUrl: 'https://gateway.example/keiko', token: 'tok' })
    const unsubscribe = gateway.subscribeSessionOverview({
      onSnapshot: vi.fn(),
      onChanged: vi.fn(),
      onRemoved: vi.fn(),
    })
    await vi.waitFor(() => expect(FakeEventSocket.instances).toHaveLength(1))
    expect(fetch.mock.calls[0]![0]).toBe('https://gateway.example/keiko/v1/events/tickets')
    expect(FakeEventSocket.instances[0]!.url.href).toBe('wss://gateway.example/keiko/v1/streams/events')
    unsubscribe()
    gateway.disconnectEventStream()
  })

  it('支持订阅 notifications 频道并在重连后自动恢复订阅', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeEventSocket)
    const issueTicket = vi.fn()
      .mockResolvedValueOnce({ ticket: TICKET_A })
      .mockResolvedValueOnce({ ticket: TICKET_B })
    const client = new EventStreamClient({
      getEndpoint: () => new URL('https://gateway.example/v1/streams/events'),
      issueTicket,
      backoffMs: () => 40,
    })

    const onSnapshot = vi.fn()
    const onEvent = vi.fn()
    const onAttentionChanged = vi.fn()
    const onReconnected = vi.fn()
    const unsub = client.subscribeNotifications({
      onSnapshot,
      onEvent,
      onAttentionChanged,
      onReconnected,
    })

    await vi.advanceTimersByTimeAsync(0)
    const first = FakeEventSocket.instances[0]!
    first.emitOpen()
    first.emitServer({ type: 'ready' })
    expect(first.sent).toContainEqual({ type: 'subscribe', subId: 's1', channel: 'notifications' })

    first.emitServer({
      type: 'event',
      subId: 's1',
      event: 'notifications.snapshot',
      data: { attention: [] },
    })
    first.emitServer({
      type: 'event',
      subId: 's1',
      event: 'notification.event',
      data: {
        id: 'completed:r1:10',
        kind: 'run_completed',
        sessionId: 'sess-1',
        agentId: 'main',
        runId: 'r1',
        sessionTitle: '测试会话',
        timestamp: '2026-01-01T00:00:00.000Z',
        summary: '已完成',
      },
    })
    first.emitServer({
      type: 'event',
      subId: 's1',
      event: 'notifications.attention_changed',
      data: {
        attention: [{
          id: 'approval:ap-1',
          kind: 'waiting_approval',
          sessionId: 'sess-1',
          agentId: 'main',
          runId: 'r2',
          sessionTitle: '测试会话',
          timestamp: '2026-01-01T00:00:05.000Z',
          summary: 'bash',
          approvalId: 'ap-1',
        }],
      },
    })

    expect(onSnapshot).toHaveBeenCalledWith({ attention: [] })
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'completed:r1:10', kind: 'run_completed' }))
    expect(onAttentionChanged).toHaveBeenCalledWith(expect.objectContaining({
      attention: [expect.objectContaining({ id: 'approval:ap-1' })],
    }))

    // 断线后自动重连并恢复 notifications 订阅
    first.drop(1006)
    await vi.advanceTimersByTimeAsync(40)
    const second = FakeEventSocket.instances[1]!
    second.emitOpen()
    second.emitServer({ type: 'ready' })
    expect(onReconnected).toHaveBeenCalledTimes(1)
    expect(second.sent).toContainEqual({ type: 'subscribe', subId: 's1', channel: 'notifications' })
    unsub()
  })
})
