import {
  BROWSER_CONTROL_MAX_BYTES, BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, decodeBrowserFrame,
  type BrowserControlInput, type BrowserStreamError, type BrowserStreamTicket,
} from '@keiko/protocol/gateway'

/** 已校验的 JPEG 包络。画面解码及过期帧丢弃由显示组件负责。 */
export type BrowserFrame = NonNullable<ReturnType<typeof decodeBrowserFrame>>

/** 回调来自当前画面连接。业务状态另由鉴权 SSE 提供。 */
export interface BrowserFrameOptions {
  readonly onFrame: (frame: BrowserFrame) => void
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onError: (error: BrowserStreamError) => void
}

/** 一次票据对应一个画面连接，关闭后重新获取票据。 */
export interface BrowserFrameConnection {
  readonly open: boolean
  /** 仅写连接可投递当前页面代际的有界输入，返回是否进入发送缓冲。 */
  send(input: BrowserControlInput): boolean
  close(): void
}

/** 保留 Gateway 基础路径，仅在子协议列表中提交票据。 */
export function connectBrowserFrames(
  endpoint: URL, ticket: BrowserStreamTicket, options: BrowserFrameOptions, signal?: AbortSignal,
): BrowserFrameConnection {
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !/^[A-Za-z0-9_-]{43}$/.test(ticket.ticket)) throw new Error('浏览器画面连接参数无效')
  const url = new URL(endpoint)
  url.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, [BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX + ticket.ticket])
  socket.binaryType = 'arraybuffer'
  const close = () => { if (socket.readyState < WebSocket.CLOSING) socket.close() }
  socket.addEventListener('open', () => {
    if (socket.protocol === BROWSER_STREAM_PROTOCOL) options.onOpen()
    else close()
  })
  socket.addEventListener('close', () => {
    signal?.removeEventListener('abort', close)
    options.onClose()
  }, { once: true })
  socket.addEventListener('message', event => {
    const data: unknown = event.data
    if (data instanceof ArrayBuffer) {
      const frame = decodeBrowserFrame(new Uint8Array(data))
      if (frame) options.onFrame(frame)
      else close()
      return
    }
    if (typeof data !== 'string' || data.length > 256) return close()
    try {
      const error = JSON.parse(data) as Partial<BrowserStreamError> | null
      if (error?.type === 'error' && typeof error.code === 'string') options.onError({ type: 'error', code: error.code })
      else close()
    } catch { close() }
  })
  signal?.addEventListener('abort', close, { once: true })
  if (signal?.aborted) close()
  return {
    get open() { return socket.readyState === WebSocket.OPEN && socket.protocol === BROWSER_STREAM_PROTOCOL },
    send(input) {
      if (!this.open || ticket.mode !== 'control' || socket.bufferedAmount >= BROWSER_CONTROL_MAX_BYTES) return false
      const message = JSON.stringify(input)
      if (new TextEncoder().encode(message).length > BROWSER_CONTROL_MAX_BYTES) return false
      socket.send(message)
      return true
    },
    close,
  }
}
