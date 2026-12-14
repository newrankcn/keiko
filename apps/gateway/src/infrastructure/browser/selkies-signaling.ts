import { randomBytes, randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import type { WebSocket } from 'ws'
import type { BrowserClientSignal, BrowserIceCandidate, BrowserServerSignal } from '@keiko/protocol/gateway'
import type { SelkiesTarget } from './environment.js'

type PublicEndpoint = Pick<SelkiesTarget, 'publicIp' | 'publicPort'>
const SIGNALING = '/api/webrtc/signaling'

/** 对外连接只允许交换应答和 ICE，关闭必须同时撤销本机媒体授权。 */
export interface MediaPeer {
  receive(text: string): void
  close(): void
}

/** 浏览器进程代际持有媒体服务，信令路由看不到管理凭据。 */
export interface BrowserMedia {
  start(): Promise<void>
  connect(send: (message: BrowserServerSignal) => void, end: () => void): MediaPeer
  close(): Promise<void>
}

function invalid(): never { throw new Error('Invalid browser signaling message') }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

/** ICE-lite 只公开经 Nginx 转发的一个 UDP 主机地址，不透传 TCP、旁路地址或关联地址。 */
export function mapSelkiesCandidate(candidate: string, endpoint: PublicEndpoint): string | null {
  if (!candidate) return ''
  const fields = candidate.trim().replace(/^candidate:/i, '').split(/\s+/)
  if (fields.length < 8 || fields[2]?.toLowerCase() !== 'udp' || fields[6] !== 'typ' || fields[7] !== 'host') return null
  const mapped = ['candidate:' + fields[0], fields[1], fields[2], fields[3], endpoint.publicIp, String(endpoint.publicPort), 'typ', 'host']
  for (let i = 8; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'ufrag' || fields[i] === 'generation') mapped.push(fields[i], fields[i + 1])
  }
  return mapped.join(' ')
}

/** 同时重写非 trickle 的候选和 SDP 缺省传输地址，保留 BUNDLE 的 0/9 占位端口。 */
export function mapSelkiesOffer(sdp: string, endpoint: PublicEndpoint): string {
  const address = (endpoint.publicIp.includes(':') ? 'IP6 ' : 'IP4 ') + endpoint.publicIp
  return sdp.split(/\r?\n/).flatMap(line => {
    if (line.startsWith('a=candidate:')) {
      const mapped = mapSelkiesCandidate(line.slice(2), endpoint)
      return mapped ? ['a=' + mapped] : []
    }
    if (line.startsWith('a=remote-candidates:')) return []
    return [line.replace(/^(c=IN |o=\S+ \d+ \d+ IN )IP[46] \S+$/, '$1' + address)
      .replace(/^(m=\S+ )(?![09] )\d+ /, (_, prefix: string) => prefix + endpoint.publicPort + ' ')
      .replace(/^a=rtcp:(\d+).*$/, (_, port: string) =>
        'a=rtcp:' + (port === '0' || port === '9' ? port : endpoint.publicPort) + ' IN ' + address)]
  }).join('\r\n')
}

function parseIce(raw: unknown): BrowserIceCandidate {
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = record(raw)
  if (typeof candidate !== 'string' || candidate.length > 2048 || /[\r\n]/.test(candidate) ||
      (sdpMid != null && typeof sdpMid !== 'string') ||
      (usernameFragment != null && typeof usernameFragment !== 'string') ||
      (sdpMLineIndex != null && (typeof sdpMLineIndex !== 'number' || !Number.isSafeInteger(sdpMLineIndex) || sdpMLineIndex < 0))) return invalid()
  return { candidate, sdpMid, sdpMLineIndex, usernameFragment }
}

/** 重新构造上游消息，禁止浏览器指定对端、角色或发送原生 Selkies 指令。 */
export function parseBrowserSignal(text: string): BrowserClientSignal {
  const value = record(JSON.parse(text))
  if (Object.keys(value).length !== 2) return invalid()
  if (value.type === 'answer' && typeof value.sdp === 'string' && /^v=0\r?\n/.test(value.sdp)) {
    return { type: 'answer', sdp: value.sdp }
  }
  if (value.type === 'ice') return { type: 'ice', ice: parseIce(value.ice) }
  return invalid()
}

/** 本机 API 只经私有 Unix socket，管理令牌不进 URL、日志或浏览器。 */
function localRequest(socketPath: string, path: string, master?: string, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (master) headers.Authorization = 'Bearer ' + master
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = request({
      socketPath, path, method: body === undefined ? 'GET' : 'POST', agent: false,
      headers,
      signal: AbortSignal.timeout(1500),
    }, response => {
      response.on('error', reject)
      response.on('end', () => resolve(response.statusCode ?? 0))
      response.resume()
    })
    req.once('error', reject)
    req.end(body)
  })
}

/** 管理一个私有 Selkies 的完整授权表。任何授权写入失败都关闭媒体进程，防止撤权后仍有直连。 */
export class SelkiesSignaling {
  private readonly viewers = new Map<string, () => void>()
  private pending = Promise.resolve()
  private closed = false

  constructor(
    private readonly socketPath: string,
    private readonly master: string,
    private readonly endpoint: PublicEndpoint,
    private readonly failed: () => void,
  ) {}

  /** 空授权表打开安全模式配置门，随后必须等 WebRTC 服务完成 UDP 绑定。 */
  async initialize(): Promise<void> {
    await this.replaceTokens()
  }

  /**
   * 探测 WebRTC 信令就绪状态，返回原始 HTTP 状态码。
   * 安全模式下非升级 GET 须携带主令牌；2.3.0 就绪返回 204，未激活或未就绪分别返回 409 或 503。
   */
  async readyStatus(): Promise<number> {
    return localRequest(this.socketPath, SIGNALING, this.master)
  }

  /** 2.3.0 安全模式下带主令牌的非升级 GET 在 WebRTC 就绪后返回 204。 */
  async ready(): Promise<boolean> {
    return await this.readyStatus() === 204
  }

  private async replaceTokens(): Promise<void> {
    const table = Object.fromEntries([...this.viewers.keys()].map(token => [token, { role: 'viewer', slot: null }]))
    if (await localRequest(this.socketPath, '/api/tokens', this.master, JSON.stringify(table)) !== 200) {
      throw new Error('Selkies authorization failed')
    }
  }

  private synchronize(): Promise<void> {
    // API 为全表覆盖。排到队首再取快照，迟到的授权不能复活已关闭的客户端。
    this.pending = this.pending.then(async () => {
      if (!this.closed) await this.replaceTokens()
    }).catch(() => {
      if (this.closed) return
      this.close()
      this.failed()
    })
    return this.pending
  }

  /** 每次连接均使用独立 viewer 令牌，令牌下发成功前不允许握手。 */
  connect(send: (message: BrowserServerSignal) => void, end: () => void): MediaPeer {
    if (this.closed) return invalid()
    const token = randomBytes(32).toString('base64url')
    let upstream: WebSocket | undefined
    let peerId: string | undefined
    let offered = false
    let answered = false
    const timeout = setTimeout(() => close(), 15_000)
    timeout.unref()
    const close = () => {
      if (!this.viewers.delete(token)) return
      clearTimeout(timeout)
      if (!this.closed) void this.synchronize()
      upstream?.terminate()
      end()
    }
    this.viewers.set(token, close)
    const fromServer = (line: string) => {
      if (!peerId && line === 'HELLO') return upstream!.send('SESSION server')
      if (!peerId && /^SESSION_OK [\w-]+$/.test(line)) {
        peerId = line.slice('SESSION_OK '.length)
        return
      }
      if (!peerId || !line.startsWith(peerId + ' ')) return invalid()
      const body = record(JSON.parse(line.slice(peerId.length + 1)))
      if (body.sdp) {
        const { type, sdp } = record(body.sdp)
        if (type !== 'offer' || typeof sdp !== 'string' || offered) return invalid()
        offered = true
        send({ type, sdp: mapSelkiesOffer(sdp, this.endpoint) })
      } else {
        const ice = parseIce(body.ice)
        const candidate = mapSelkiesCandidate(ice.candidate, this.endpoint)
        if (candidate !== null) send({ type: 'ice', ice: { ...ice, candidate } })
      }
    }
    void this.synchronize().then(() => {
      if (!this.viewers.has(token)) return
      // 使用 Fastify 正在使用的 ws 实现，只有本地 Unix socket 需要此客户端。
      const plugin = createRequire(import.meta.url).resolve('@fastify/websocket')
      const Ws = createRequire(plugin)('ws') as typeof WebSocket
      const socket = new Ws('ws+unix:' + this.socketPath + ':' + SIGNALING, {
        handshakeTimeout: 3000, perMessageDeflate: false, maxPayload: 64 * 1024,
      })
      upstream = socket
      socket.once('error', close)
      socket.once('close', close)
      socket.once('open', () => socket.send('HELLO client ' + JSON.stringify({
        client_type: 'viewer', client_strict_viewer: true, client_token: token,
        client_slot: -1, client_tab_id: randomUUID(), display_id: 'primary', display_position: 'right',
      })))
      socket.on('message', (message, binary) => {
        if (binary || !this.viewers.has(token)) return close()
        try { fromServer(message.toString()) } catch { close() }
      })
    }).catch(close)
    return {
      close,
      receive(text) {
        if (!peerId || !upstream || upstream.readyState !== upstream.OPEN || !offered || upstream.bufferedAmount > 64 * 1024) return invalid()
        const signal = parseBrowserSignal(text)
        if (signal.type === 'answer') {
          if (answered) return invalid()
          answered = true
          clearTimeout(timeout)
          upstream.send(peerId + ' ' + JSON.stringify({ sdp: signal }))
        } else {
          upstream.send(peerId + ' ' + JSON.stringify({ ice: signal.ice }))
        }
      },
    }
  }

  /** 仅在对应进程同时退出时调用。 */
  close(): void {
    this.closed = true
    for (const close of this.viewers.values()) close()
  }
}
