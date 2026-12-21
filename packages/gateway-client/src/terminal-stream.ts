import {
  TERMINAL_INPUT_BYTES, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX,
  type TerminalControl, type TerminalEvent, type TerminalTicket,
} from '@keiko/protocol/gateway'

/** 单个终端连接。写入失败时禁止自动重试，避免重复执行已经送达的输入。 */
export interface TerminalConnection {
  write(bytes: Uint8Array): boolean
  resize(cols: number, rows: number): void
  /** 仅在终端完成渲染后确认对应的字符串长度。 */
  acknowledge(length: number): void
  close(): void
}

/** 票据仅通过子协议传输；任何中断都需要用户重新创建终端。 */
export function openTerminalStream(
  endpoint: URL, { ticket }: TerminalTicket, onEvent: (event: TerminalEvent) => void, signal?: AbortSignal,
): TerminalConnection {
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error('终端连接参数无效')
  signal?.throwIfAborted()
  const url = new URL(endpoint)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, [TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX + ticket])
  let ready = false
  let ended = false
  const close = () => {
    ended = true
    clearTimeout(timeout)
    signal?.removeEventListener('abort', close)
    if (socket.readyState < WebSocket.CLOSING) socket.close()
  }
  const fail = (message: string) => {
    if (ended) return
    close()
    onEvent({ type: 'error', message })
  }
  const timeout = setTimeout(() => fail('终端连接超时'), 20_000)
  signal?.addEventListener('abort', close, { once: true })
  socket.addEventListener('close', () => fail(ready ? '终端连接已断开' : '无法连接终端，请检查权限和 WebSocket 代理'))
  socket.addEventListener('open', () => {
    if (socket.protocol !== TERMINAL_PROTOCOL) fail('终端协议不匹配')
  })
  socket.addEventListener('message', ({ data }) => {
    if (ended) return
    let event: TerminalEvent
    try { event = JSON.parse(String(data)) }
    catch { return fail('无效的终端消息') }
    if (event?.type === 'ready' && !ready) {
      clearTimeout(timeout)
      ready = true
    } else if ((event?.type === 'exit' && Number.isInteger(event.code)) ||
        (event?.type === 'error' && typeof event.message === 'string')) {
      close()
    } else if (!ready || event?.type !== 'output' || typeof event.data !== 'string') {
      return fail('无效的终端消息')
    }
    onEvent(event)
  })
  const writable = () => ready && !ended && socket.readyState === WebSocket.OPEN
  const control = (event: TerminalControl) => {
    if (writable()) socket.send(JSON.stringify(event))
  }
  return {
    write(bytes) {
      if (!writable() || socket.bufferedAmount + bytes.byteLength > 1024 * 1024) return false
      for (let offset = 0; offset < bytes.byteLength; offset += TERMINAL_INPUT_BYTES) {
        socket.send(bytes.slice(offset, offset + TERMINAL_INPUT_BYTES))
      }
      return true
    },
    resize: (cols, rows) => control({ type: 'resize', cols, rows }),
    acknowledge: length => control({ type: 'ack', length }),
    close,
  }
}
