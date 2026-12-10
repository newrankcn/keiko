import {
  BrowserCdpClient, CDP_MAX_REPLY_BYTES, CDP_MAX_WRITE_BYTES,
  type BrowserCdpEvent, type BrowserCdpSendOptions, type BrowserCdpTransport,
} from './cdp-pipe.js'

const DEVTOOLS_WS_PATH = /^\/devtools\/browser\/[A-Za-z0-9_-]{1,128}$/

/** 校验并构造本机回环 CDP WebSocket 地址，拒绝非 127.0.0.1 主机或任意路径。 */
export function buildLoopbackCdpUrl(port: number, wsPath: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !DEVTOOLS_WS_PATH.test(wsPath)) {
    throw new Error('本机浏览器调试地址无效')
  }
  return `ws://127.0.0.1:${port}${wsPath}`
}

/** 通过本机回环 WebSocket 直连用户已开启远程调试的浏览器实例，不复制任何浏览器数据。 */
export class BrowserCdpSocket implements BrowserCdpTransport {
  private readonly client: BrowserCdpClient
  private readonly socket: WebSocket
  private readonly queued: string[] = []
  private queuedBytes = 0

  constructor(url: string) {
    const parsed = new URL(url)
    const port = Number(parsed.port)
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' ||
        parsed.username || parsed.password || parsed.search || parsed.hash ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !DEVTOOLS_WS_PATH.test(parsed.pathname)) {
      throw new Error('仅允许连接本机回环的浏览器调试端点')
    }
    const socket = new WebSocket(parsed.href)
    this.socket = socket
    this.client = new BrowserCdpClient({
      write: (payload) => {
        const bytes = Buffer.byteLength(payload)
        if (this.socket.bufferedAmount + this.queuedBytes + bytes > CDP_MAX_WRITE_BYTES) return false
        if (this.socket.readyState === WebSocket.CONNECTING) {
          this.queued.push(payload)
          this.queuedBytes += bytes
          return true
        }
        if (this.socket.readyState !== WebSocket.OPEN) return false
        try {
          this.socket.send(payload)
          return true
        } catch {
          this.client.fail('浏览器调试连接写入失败')
          return true
        }
      },
      destroy: () => {
        this.queued.length = 0
        this.queuedBytes = 0
        if (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN) {
          try { this.socket.close() } catch { /* 忽略关闭收尾异常。 */ }
        }
      },
    }, '浏览器调试连接已关闭')

    socket.addEventListener('open', () => {
      if (this.client.failed) return
      const pending = this.queued.splice(0, this.queued.length)
      this.queuedBytes = 0
      for (const payload of pending) {
        if (this.client.failed) return
        try { socket.send(payload) }
        catch { this.client.fail('浏览器调试连接写入失败'); return }
      }
    })
    socket.addEventListener('message', (event) => {
      if (this.client.failed) return
      const data: unknown = event.data
      if (typeof data !== 'string' || Buffer.byteLength(data) > CDP_MAX_REPLY_BYTES) {
        this.client.fail('浏览器调试消息无效')
        return
      }
      try {
        this.client.dispatch(JSON.parse(data) as unknown)
      } catch {
        this.client.fail('浏览器调试消息无效')
      }
    })
    socket.addEventListener('error', () => this.client.fail('浏览器调试连接失败'))
    socket.addEventListener('close', () => this.close())
  }

  get signal(): AbortSignal { return this.client.signal }

  send<T = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    options?: BrowserCdpSendOptions,
  ): Promise<T> {
    return this.client.send(method, params, sessionId, options)
  }

  subscribe(listener: (event: BrowserCdpEvent) => void): () => void {
    return this.client.subscribe(listener)
  }

  settlePageInput(pendingInput: Promise<void>): Promise<void> {
    return this.client.settlePageInput(pendingInput)
  }

  close(): void {
    this.client.close()
  }
}
