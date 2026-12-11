import {
  BROWSER_CONTROL_MAX_BYTES, BROWSER_INPUT_TEXT_MAX_BYTES, BROWSER_STREAM_PROTOCOL,
  BROWSER_TICKET_PROTOCOL_PREFIX, decodeBrowserStreamFrame, isBrowserCursorStyle,
  type BrowserControlInput, type BrowserCursorStyle, type BrowserStreamCodec,
  type BrowserStreamError, type BrowserStreamFrame, type BrowserStreamTicket,
} from '@keiko/protocol/gateway'

const MAX_SERVER_MESSAGE_CHARS = BROWSER_INPUT_TEXT_MAX_BYTES * 2 + 256
const textEncoder = new TextEncoder()

/** 已校验的画面帧包络（兼容 JPEG 与 H.264）。解码与过期帧丢弃由显示组件负责。 */
export type BrowserFrame = BrowserStreamFrame

/** 回调来自当前画面连接。业务状态另由鉴权 SSE 提供。 */
export interface BrowserFrameOptions {
  readonly onFrame: (frame: BrowserFrame) => void
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onError: (error: BrowserStreamError) => void
  readonly onCursor?: (cursor: BrowserCursorStyle) => void
  readonly onClipboard?: (text: string) => void
}

/** 一次票据对应一个画面连接，关闭后重新获取票据。 */
export interface BrowserFrameConnection {
  readonly open: boolean
  readonly codec: BrowserStreamCodec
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
  const codec: BrowserStreamCodec = ticket.codec === 'h264' ? 'h264' : 'jpeg'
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
      const frame = decodeBrowserStreamFrame(new Uint8Array(data))
      if (frame) options.onFrame(frame)
      else close()
      return
    }
    if (typeof data !== 'string' || data.length > MAX_SERVER_MESSAGE_CHARS) return close()
    try {
      const parsed = JSON.parse(data) as Record<string, unknown> | null
      if (!parsed || typeof parsed !== 'object') return close()
      if (parsed.type === 'error' && typeof parsed.code === 'string') {
        options.onError({ type: 'error', code: parsed.code })
      } else if (parsed.type === 'cursor' && isBrowserCursorStyle(parsed.cursor)) {
        options.onCursor?.(parsed.cursor)
      } else if (parsed.type === 'clipboard' && typeof parsed.text === 'string' &&
          textEncoder.encode(parsed.text).length <= BROWSER_INPUT_TEXT_MAX_BYTES) {
        options.onClipboard?.(parsed.text)
      } else {
        close()
      }
    } catch { close() }
  })
  signal?.addEventListener('abort', close, { once: true })
  if (signal?.aborted) close()
  return {
    get open() { return socket.readyState === WebSocket.OPEN && socket.protocol === BROWSER_STREAM_PROTOCOL },
    codec,
    send(input) {
      if (!this.open || ticket.mode !== 'control' || socket.bufferedAmount >= BROWSER_CONTROL_MAX_BYTES) return false
      const message = JSON.stringify(input)
      if (textEncoder.encode(message).length > BROWSER_CONTROL_MAX_BYTES) return false
      socket.send(message)
      return true
    },
    close,
  }
}
