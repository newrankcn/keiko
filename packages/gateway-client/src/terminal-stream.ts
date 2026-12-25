import {
  TERMINAL_ERROR_CODES, TERMINAL_INPUT_BYTES, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX,
  type TerminalControl, type TerminalEvent, type TerminalTicket,
} from '@keiko/protocol/gateway'

/** 连接丢失是客户端事件，区别于 Gateway 返回的终端退出或业务错误。 */
export type TerminalStreamEvent = TerminalEvent | { type: 'disconnected'; reason: 'network' | 'timeout' }

/** 单条连接。只有渲染完成才能 ACK，发送失败的输入由用户决定是否再次输入。 */
export interface TerminalConnection {
  write(bytes: Uint8Array): boolean
  resize(cols: number, rows: number): void
  acknowledge(seq: number): void
  probe(id: number): void
  close(): void
}

/** 验证票据包络，避免旧服务的响应被误认为可恢复会话。 */
export function isTerminalTicket(value: TerminalTicket | null | undefined): value is TerminalTicket {
  return !!value && typeof value.ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.ticket) &&
    typeof value.terminalId === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value.terminalId) &&
    typeof value.resumeToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.resumeToken)
}

/** 票据仅通过 WebSocket 子协议提交，单条连接的终止不负责创建新会话。 */
export function openTerminalStream(
  endpoint: URL, { ticket }: TerminalTicket, onEvent: (event: TerminalStreamEvent) => void, signal?: AbortSignal,
): TerminalConnection {
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('终端连接地址无效')
  }
  if (signal?.aborted) throw new DOMException('终端连接已取消', 'AbortError')
  const url = new URL(endpoint)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url.toString(), [TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX + ticket])
  let ready = false
  let ended = false
  const close = () => {
    if (ended) return
    ended = true
    clearTimeout(timeout)
    signal?.removeEventListener('abort', close)
    if (socket.readyState < WebSocket.CLOSING) socket.close()
  }
  const finish = (event: TerminalStreamEvent) => {
    if (ended) return
    close()
    onEvent(event)
  }
  const protocolError = () => finish({
    type: 'error', code: 'TERMINAL_PROTOCOL_ERROR', message: '终端协议不匹配，请刷新页面后重试',
  })
  const disconnected = () => finish({ type: 'disconnected', reason: 'network' })
  const timeout = setTimeout(() => finish({ type: 'disconnected', reason: 'timeout' }), 20_000)
  const isOpen = () => !ended && socket.readyState === WebSocket.OPEN
  const control = (event: TerminalControl): boolean => {
    if (!isOpen()) return false
    try { socket.send(JSON.stringify(event)); return true }
    catch { disconnected(); return false }
  }
  signal?.addEventListener('abort', close, { once: true })
  socket.addEventListener('close', disconnected)
  socket.addEventListener('open', () => {
    if (socket.protocol !== TERMINAL_PROTOCOL) protocolError()
  })
  socket.addEventListener('message', ({ data }) => {
    if (ended) return
    let event: TerminalEvent
    try { event = JSON.parse(String(data)) as TerminalEvent }
    catch { return protocolError() }
    switch (event?.type) {
      case 'ready':
        if (ready) return
        if (!control({ type: 'attached' })) return
        clearTimeout(timeout)
        ready = true
        break
      case 'output':
        if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || typeof event.data !== 'string') return protocolError()
        break
      case 'gap':
        if (!Number.isSafeInteger(event.afterSeq) || event.afterSeq < 0) return protocolError()
        break
      case 'pong':
        if (!Number.isSafeInteger(event.id) || event.id <= 0) return protocolError()
        break
      case 'exit':
        if (!Number.isInteger(event.code) || (event.signal !== undefined && !Number.isInteger(event.signal))) return protocolError()
        return finish(event)
      case 'error':
        if (!TERMINAL_ERROR_CODES.includes(event.code) || typeof event.message !== 'string') return protocolError()
        return finish(event)
      default:
        return protocolError()
    }
    onEvent(event)
  })
  return {
    write(bytes) {
      if (!ready || !isOpen() || socket.bufferedAmount + bytes.byteLength > 1024 * 1024) return false
      try {
        for (let offset = 0; offset < bytes.byteLength; offset += TERMINAL_INPUT_BYTES) {
          socket.send(bytes.slice(offset, offset + TERMINAL_INPUT_BYTES))
        }
        return true
      } catch { disconnected(); return false }
    },
    resize: (cols, rows) => { if (ready) control({ type: 'resize', cols, rows }) },
    acknowledge: seq => { control({ type: 'ack', seq }) },
    probe: id => { if (ready) control({ type: 'probe', id }) },
    close,
  }
}
