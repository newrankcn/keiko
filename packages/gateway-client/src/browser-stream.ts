import {
  BROWSER_BINARY_FRAME_PADDING, BROWSER_BINARY_FRAME_VIDEO, BROWSER_CONTROL_MAX_BYTES,
  BROWSER_CURSOR_MAX_BASE64_CHARS, BROWSER_INPUT_TEXT_MAX_BYTES, BROWSER_STREAM_PROTOCOL,
  BROWSER_TICKET_PROTOCOL_PREFIX, BROWSER_VIDEO_FRAME_HEADER_BYTES, BROWSER_VIDEO_FRAME_MAX_BYTES,
  isBrowserCursorImage,
  type BrowserControlInput, type BrowserCursorImage, type BrowserStreamCodec,
  type BrowserStreamDiagnostics, type BrowserStreamError, type BrowserStreamFrameAck, type BrowserStreamStats,
  type BrowserStreamTicket, type BrowserVideoFrameHeader,
} from '@keiko/protocol/gateway'

const MAX_SERVER_MESSAGE_CHARS = Math.max(BROWSER_INPUT_TEXT_MAX_BYTES * 2, BROWSER_CURSOR_MAX_BASE64_CHARS) + 512
const textEncoder = new TextEncoder()

/** 已解析完成的单个 H.264 二进制画面帧及其页代际、几何元数据。 */
export interface BrowserVideoFrame {
  readonly header: BrowserVideoFrameHeader
  readonly data: Uint8Array
}

/** 回调来自当前单路画面与控制连接。业务状态另由鉴权 SSE 提供。 */
export interface BrowserFrameOptions {
  readonly onOpen: () => void
  readonly onClose: () => void
  readonly onError: (error: BrowserStreamError) => void
  readonly onFrame?: (frame: BrowserVideoFrame) => void
  readonly onPadding?: (bytes: number) => void
  readonly onStats?: (stats: BrowserStreamStats) => void
  readonly onCursor?: (cursor: BrowserCursorImage) => void
  readonly onClipboard?: (text: string) => void
}

/** 一次票据对应一个画面与控制连接，关闭后重新获取票据。 */
export interface BrowserFrameConnection {
  readonly open: boolean
  readonly codec: BrowserStreamCodec
  /** 仅表示本地写连接暂时积压；断线、消息过大和服务端拒绝均不能据此重放。 */
  readonly inputBackpressured: boolean
  /** 仅写连接可投递当前页面代际的有界输入，返回是否进入发送缓冲。 */
  send(input: BrowserControlInput): boolean
  /** 观看与写连接均可回传帧渲染确认，供 Selkies 原生拥塞控制估算公网队列与往返。 */
  sendAck(frameId: number, heldMs?: number): boolean
  close(): void
}

/** 解析 Keiko 16 字节大端二进制视频帧头；格式不合法或越界返回 null。 */
export function parseBrowserVideoFrame(buffer: ArrayBuffer): BrowserVideoFrame | null {
  if (buffer.byteLength <= BROWSER_VIDEO_FRAME_HEADER_BYTES || buffer.byteLength > BROWSER_VIDEO_FRAME_MAX_BYTES) {
    return null
  }
  const view = new DataView(buffer)
  if (view.getUint8(0) !== BROWSER_BINARY_FRAME_VIDEO) return null
  const flags = view.getUint8(1)
  if ((flags >> 4) !== 1) return null
  const keyFrame = (flags & 0x0f) === 1
  const frameId = view.getUint16(2, false)
  const pageEpoch = view.getUint32(4, false)
  const width = view.getUint16(8, false)
  const height = view.getUint16(10, false)
  const stripeY = view.getUint16(12, false)
  if (!pageEpoch || !width || !height) return null
  return {
    header: { codec: 'h264', keyFrame, frameId, pageEpoch, width, height, stripeY },
    data: new Uint8Array(buffer, BROWSER_VIDEO_FRAME_HEADER_BYTES),
  }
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

/** 诊断是可选扩展，缺失或畸形时不影响原有视频和带宽统计。 */
function parseDiagnostics(value: unknown): BrowserStreamDiagnostics | undefined {
  if (!value || typeof value !== 'object') return undefined
  const {
    frameAckMs, transportMs, pendingFrames, bufferedBytes, inputQueueMs, writerCheckMs, eventLoopLagMs, droppedFrames, keyframeWaits,
  } = value as Record<string, unknown>
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  const time = (n: unknown): n is number | null => n === null || count(n)
  if (!time(frameAckMs) || !time(transportMs) || !time(inputQueueMs) || !count(pendingFrames) ||
      !count(bufferedBytes) || !count(droppedFrames) || !count(keyframeWaits)) return undefined
  return {
    frameAckMs, transportMs, pendingFrames, bufferedBytes, inputQueueMs, droppedFrames, keyframeWaits,
    ...(time(writerCheckMs) ? { writerCheckMs } : {}),
    ...(time(eventLoopLagMs) ? { eventLoopLagMs } : {}),
  }
}

/** 单路连接同时承载下行 H.264 二进制画面、文本状态事件以及上行控制输入与帧确认。 */
export function connectBrowserFrames(
  endpoint: URL, ticket: BrowserStreamTicket, options: BrowserFrameOptions, signal?: AbortSignal,
): BrowserFrameConnection {
  const { socket, close } = openSocket(endpoint, ticket, options, signal)
  socket.addEventListener('message', event => {
    const data: unknown = event.data
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 1 || data.byteLength > BROWSER_VIDEO_FRAME_MAX_BYTES) return close()
      const tag = new Uint8Array(data, 0, 1)[0]
      if (tag === BROWSER_BINARY_FRAME_PADDING) {
        options.onPadding?.(data.byteLength)
        return
      }
      const frame = parseBrowserVideoFrame(data)
      if (!frame) return close()
      options.onFrame?.(frame)
      return
    }
    if (typeof data !== 'string' || data.length > MAX_SERVER_MESSAGE_CHARS) return close()
    try {
      const parsed = JSON.parse(data) as Record<string, unknown> | null
      if (!parsed || typeof parsed !== 'object') return close()
      if (parsed.type === 'error' && typeof parsed.code === 'string') {
        options.onError({ type: 'error', code: parsed.code })
      } else if (parsed.type === 'cursor' && isBrowserCursorImage(parsed.cursor)) {
        options.onCursor?.(parsed.cursor)
      } else if (parsed.type === 'clipboard' && typeof parsed.text === 'string' &&
          textEncoder.encode(parsed.text).length <= BROWSER_INPUT_TEXT_MAX_BYTES) {
        options.onClipboard?.(parsed.text)
      } else if (parsed.type === 'stats' &&
          typeof parsed.targetBitrateKbps === 'number' && Number.isFinite(parsed.targetBitrateKbps) &&
          typeof parsed.maxBitrateKbps === 'number' && Number.isFinite(parsed.maxBitrateKbps) &&
          typeof parsed.viewerCount === 'number' && Number.isInteger(parsed.viewerCount) && parsed.viewerCount >= 0) {
        const diagnostics = parseDiagnostics(parsed.diagnostics)
        options.onStats?.({
          type: 'stats',
          ...(diagnostics ? { diagnostics } : {}),
          targetBitrateKbps: parsed.targetBitrateKbps,
          maxBitrateKbps: parsed.maxBitrateKbps,
          viewerCount: parsed.viewerCount,
        })
      } else {
        close()
      }
    } catch { close() }
  })
  return {
    get open() { return socket.readyState === WebSocket.OPEN && socket.protocol === BROWSER_STREAM_PROTOCOL },
    codec: ticket.codec,
    get inputBackpressured() {
      return this.open && ticket.mode === 'control' && socket.bufferedAmount >= BROWSER_CONTROL_MAX_BYTES
    },
    send(input) {
      if (!this.open || ticket.mode !== 'control' || this.inputBackpressured) return false
      const message = JSON.stringify(input)
      if (textEncoder.encode(message).length > BROWSER_CONTROL_MAX_BYTES) return false
      socket.send(message)
      return true
    },
    sendAck(frameId, heldMs) {
      if (!this.open || !Number.isInteger(frameId) || frameId < 0 || frameId > 0xffff) return false
      // 共享上行缓冲时为控制动作预留空间；过期 ACK 不排队重放。
      const ackLimit = ticket.mode === 'control' ? BROWSER_CONTROL_MAX_BYTES / 2 : BROWSER_CONTROL_MAX_BYTES
      if (socket.bufferedAmount >= ackLimit) return false
      const payload: BrowserStreamFrameAck = heldMs !== undefined && Number.isFinite(heldMs) && heldMs >= 0
        ? { type: 'ack', frameId, heldMs: Math.min(60_000, Math.round(heldMs)) }
        : { type: 'ack', frameId }
      socket.send(JSON.stringify(payload))
      return true
    },
    close,
  }
}
