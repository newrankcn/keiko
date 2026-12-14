import {
  BROWSER_CONTROL_MAX_BYTES, BROWSER_INPUT_TEXT_MAX_BYTES, BROWSER_STREAM_PROTOCOL,
  BROWSER_TICKET_PROTOCOL_PREFIX, decodeBrowserStreamFrame, isBrowserCursorStyle,
  type BrowserClientSignal, type BrowserServerSignal, type BrowserControlInput, type BrowserCursorStyle, type BrowserStreamCodec,
  type BrowserStreamError, type BrowserStreamFrame, type BrowserStreamTicket,
} from '@keiko/protocol/gateway'

const MAX_SERVER_MESSAGE_CHARS = BROWSER_INPUT_TEXT_MAX_BYTES * 2 + 256
const textEncoder = new TextEncoder()

/** 已校验的 H.264 帧包络。解码与过期帧丢弃由显示组件负责。 */
export type BrowserFrame = BrowserStreamFrame

/** 回调来自当前画面连接。业务状态另由鉴权 SSE 提供。 */
export interface BrowserFrameOptions {
  /** 仅 FFmpeg 回滚时注册，WebRTC 的控制连接拒绝任何二进制帧。 */
  readonly onFrame?: (frame: BrowserFrame) => void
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
function openSocket(
  endpoint: URL, ticket: BrowserStreamTicket, options: Pick<BrowserFrameOptions, 'onOpen' | 'onClose'>, signal?: AbortSignal,
) {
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
  signal?.addEventListener('abort', close, { once: true })
  if (signal?.aborted) close()
  return { socket, close }
}

/** 只交换托管浏览器的媒体协商消息，输入仍由 BrowserFrameConnection 独占。 */
export interface BrowserSignalingOptions {
  readonly onSignal: (message: BrowserServerSignal) => void
  readonly onClose: () => void
}

/** 与一次 WebRTC 协商绑定，发送失败时需重新申请票据。 */
export interface BrowserSignalingConnection {
  send(signal: BrowserClientSignal): boolean
  close(): void
}

/** 使用独立的只读信令票据，异常帧、二进制或非协商消息立即断开。 */
export function connectBrowserSignaling(
  endpoint: URL, ticket: BrowserStreamTicket, options: BrowserSignalingOptions, signal?: AbortSignal,
): BrowserSignalingConnection {
  const { socket, close } = openSocket(endpoint, ticket, { onOpen: () => undefined, onClose: options.onClose }, signal)
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string' || event.data.length > 64 * 1024) return close()
    try {
      const message = JSON.parse(event.data) as BrowserServerSignal
      if ((message.type === 'offer' && typeof message.sdp === 'string') ||
          (message.type === 'ice' && typeof message.ice?.candidate === 'string')) options.onSignal(message)
      else close()
    } catch { close() }
  })
  return {
    send(message) {
      if (socket.readyState !== WebSocket.OPEN || socket.protocol !== BROWSER_STREAM_PROTOCOL) return false
      const text = JSON.stringify(message)
      if (textEncoder.encode(text).length > BROWSER_CONTROL_MAX_BYTES) return false
      socket.send(text)
      return true
    },
    close,
  }
}

/** 仅显式选择 FFmpeg 时通过此通道传视频，Selkies 模式仅收发控制消息和心跳。 */
export function connectBrowserFrames(
  endpoint: URL, ticket: BrowserStreamTicket, options: BrowserFrameOptions, signal?: AbortSignal,
): BrowserFrameConnection {
  const { socket, close } = openSocket(endpoint, ticket, options, signal)
  socket.addEventListener('message', event => {
    const data: unknown = event.data
    if (data instanceof ArrayBuffer) {
      if (!options.onFrame) return close()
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
  return {
    get open() { return socket.readyState === WebSocket.OPEN && socket.protocol === BROWSER_STREAM_PROTOCOL },
    codec: ticket.codec,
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
