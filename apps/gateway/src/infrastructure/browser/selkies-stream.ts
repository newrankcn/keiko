import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import type { WebSocket } from 'ws'
import {
  BROWSER_BINARY_FRAME_PADDING, BROWSER_BINARY_FRAME_VIDEO, BROWSER_VIDEO_FRAME_HEADER_BYTES,
  type BrowserStreamStats, type BrowserViewport,
} from '@keiko/protocol/gateway'

const WEBSOCKETS_PATH = '/api/websockets'
const HEALTH_PATH = '/api/health'
const SELKIES_VIDEO_HEADER_BYTES = 12
const MIN_VIDEO_BITRATE_KBPS = 400
const VIDEO_BUDGET_RATIO = 0.88
const CONTROL_SYNC_TIMEOUT_MS = 2500

/** Selkies 原生 Wayland 合成器提供的独占显示上下文；仅在当前受管进程代际内有效。 */
export interface WaylandBrowserDisplay {
  readonly runtimeDir: string
  readonly waylandDisplay: string
  readonly width: number
  readonly height: number
}

/** 从 Selkies 2.3.0 `0x04` 二进制包解析出的单个 H.264 视频帧。 */
export interface SelkiesVideoFrame {
  readonly keyFrame: boolean
  readonly frameId: number
  readonly width: number
  readonly height: number
  readonly stripeY: number
  readonly payload: Buffer
}

/** 单个观看端挂载到 Selkies WebSockets 流时的下行回调。 */
export interface MediaViewerCallbacks {
  readonly onFrame: (frame: SelkiesVideoFrame) => void
  readonly onPadding?: (packet: Buffer) => void
  readonly onStats?: (stats: BrowserStreamStats) => void
  readonly onClose: () => void
}

/** 观看端持有的媒体代理句柄；仅允许上报真实帧确认并释放本机代理连接。 */
export interface MediaViewer {
  ackFrame(frameId: number, heldMs?: number): void
  close(): void
}

/** 浏览器进程代际持有的 Selkies 原生 Wayland + WebSockets 媒体服务。 */
export interface BrowserMedia {
  start(): Promise<WaylandBrowserDisplay>
  attachViewer(callbacks: MediaViewerCallbacks): MediaViewer
  resize(viewport: BrowserViewport): Promise<BrowserViewport>
  close(): Promise<void>
}

interface ActiveViewer {
  readonly token: string
  role: 'controller' | 'viewer'
  readonly callbacks: MediaViewerCallbacks
  socket?: WebSocket
  open: boolean
  closed: boolean
  readonly close: () => void
}

/**
 * 计算整机视频编码总预算（kbps）：在总公网出口硬顶内预留约 12% 给 TLS/TCP/WS 帧头与控制面，
 * 确保实际出站流量严格不突破用户设定的总上限（默认 5000 kbps → 4400 kbps）。
 */
export function computeSelkiesVideoBudgetKbps(maxBitrateKbps: number): number {
  return Math.max(MIN_VIDEO_BITRATE_KBPS, Math.floor(maxBitrateKbps * VIDEO_BUDGET_RATIO))
}

/** 按在线观看人数均分单路 CBR 码率硬上限，保持 Selkies 原生拥塞控制在安全上限内自适应。 */
export function computeSelkiesPerViewerBitrateKbps(maxBitrateKbps: number, viewerCount: number): number {
  const budget = computeSelkiesVideoBudgetKbps(maxBitrateKbps)
  return Math.max(MIN_VIDEO_BITRATE_KBPS, Math.floor(budget / Math.max(1, viewerCount)))
}

/**
 * 解析 Selkies 2.3.0 WebSockets `0x04` 视频帧（12 字节大端头 + H.264 Annex-B 载荷）：
 * Byte 0 = 0x04；Byte 1 高 4 位为编码 ID（1=H.264）、低 4 位为帧类型（1=key, 2=intra, 0=delta）；
 * Bytes 2-3 = frameId；4-5 = stripeY；6-7 = width；8-9 = height；10-11 = referenceFrameId。
 */
export function parseSelkiesVideoPacket(packet: Buffer): SelkiesVideoFrame | null {
  if (packet.length <= SELKIES_VIDEO_HEADER_BYTES || packet[0] !== BROWSER_BINARY_FRAME_VIDEO) return null
  const flags = packet[1]!
  if ((flags >> 4) !== 1) return null
  const keyFrame = (flags & 0x0f) === 1
  const frameId = packet.readUInt16BE(2)
  const stripeY = packet.readUInt16BE(4)
  const width = packet.readUInt16BE(6)
  const height = packet.readUInt16BE(8)
  if (!width || !height) return null
  return {
    keyFrame,
    frameId,
    width,
    height,
    stripeY,
    payload: packet.subarray(SELKIES_VIDEO_HEADER_BYTES),
  }
}

/** 将 Selkies 视频帧与当前权威页面代际打包为 Keiko 16 字节大端二进制帧。 */
export function encodeKeikoVideoFrame(frame: SelkiesVideoFrame, pageEpoch: number): Buffer {
  const output = Buffer.allocUnsafe(BROWSER_VIDEO_FRAME_HEADER_BYTES + frame.payload.length)
  output[0] = BROWSER_BINARY_FRAME_VIDEO
  output[1] = 0x10 | (frame.keyFrame ? 1 : 0)
  output.writeUInt16BE(frame.frameId & 0xffff, 2)
  output.writeUInt32BE(pageEpoch >>> 0, 4)
  output.writeUInt16BE(frame.width & 0xffff, 8)
  output.writeUInt16BE(frame.height & 0xffff, 10)
  output.writeUInt16BE(frame.stripeY & 0xffff, 12)
  output.writeUInt16BE(0, 14)
  frame.payload.copy(output, BROWSER_VIDEO_FRAME_HEADER_BYTES)
  return output
}

/** 本机管理请求只走私有 Unix socket，主令牌不进 URL、日志或浏览器。 */
function localRequest(socketPath: string, requestPath: string, master?: string, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (master) headers.Authorization = 'Bearer ' + master
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = request({
      socketPath, path: requestPath, method: body === undefined ? 'GET' : 'POST', agent: false,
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

function loadWsClient(): typeof WebSocket {
  const plugin = createRequire(import.meta.url).resolve('@fastify/websocket')
  return createRequire(plugin)('ws') as typeof WebSocket
}

/**
 * Selkies 2.3.0 WebSockets 极薄代理桥接：
 * - 保留 Selkies 原生 `--congestion-control=true`，透传每个浏览器的真实 `CLIENT_FRAME_ACK`；
 * - 客户端永不直连 Selkies，也无法透传任意键鼠/剪贴板/命令；
 * - Gateway 仅在视口变更或观看人数变化时下发 `r,<W>x<H>` 与 `vb,<kbps>`，保证整机出站不超总上限。
 */
export class SelkiesStreamBridge {
  /** 永久保留且绝不下发的键鼠占位令牌，纵深防御确保所有代理连接均无键鼠/剪贴板/命令权限。 */
  private readonly mkSentinelToken = randomBytes(32).toString('base64url')
  private readonly viewers = new Map<string, ActiveViewer>()
  private controlToken?: string
  private controlQueue: Promise<unknown> = Promise.resolve()
  private activeControlCancel?: () => void
  private pending = Promise.resolve()
  private targetBitrateKbps: number
  private lastAppliedBitrateKbps: number
  private viewport: BrowserViewport
  private closed = false

  constructor(
    private readonly socketPath: string,
    private readonly master: string,
    private readonly maxBitrateKbps: number,
    initialViewport: BrowserViewport,
    private readonly failed: () => void,
  ) {
    this.viewport = { width: initialViewport.width, height: initialViewport.height }
    this.targetBitrateKbps = computeSelkiesPerViewerBitrateKbps(maxBitrateKbps, 1)
    this.lastAppliedBitrateKbps = this.targetBitrateKbps
  }

  /** 写入仅含键鼠哨兵的初始授权表，激活 Selkies 安全模式。 */
  async initialize(): Promise<void> {
    await this.replaceTokens()
  }

  /** 探测 Selkies HTTP 控制面健康状态（200 表示事件循环与路由已就绪）。 */
  async healthStatus(): Promise<number> {
    return localRequest(this.socketPath, HEALTH_PATH)
  }

  /** 当前生效的单路 CBR 上限（kbps）。 */
  get currentBitrateKbps(): number {
    return this.targetBitrateKbps
  }

  private async replaceTokens(): Promise<void> {
    const entries: Array<[string, { role: 'viewer' | 'controller'; slot: null; mk_control?: boolean }]> = [
      [this.mkSentinelToken, { role: 'controller', slot: null, mk_control: true }],
      ...[...this.viewers.values()].map((viewer): [string, { role: 'viewer' | 'controller'; slot: null }] => [
        viewer.token,
        { role: viewer.role, slot: null },
      ]),
    ]
    if (this.controlToken) {
      entries.push([this.controlToken, { role: 'controller', slot: null }])
    }
    const table = Object.fromEntries(entries)
    if (await localRequest(this.socketPath, '/api/tokens', this.master, JSON.stringify(table)) !== 200) {
      throw new Error('Selkies authorization failed')
    }
  }

  private synchronize(): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (!this.closed) await this.replaceTokens()
    }).catch(() => {
      if (this.closed) return
      this.close()
      this.failed()
    })
    return this.pending
  }

  private pickControllerViewer(): ActiveViewer | undefined {
    for (const viewer of this.viewers.values()) {
      if (!viewer.closed && viewer.role === 'controller') return viewer
    }
    return undefined
  }

  private ensureControllerRole(): boolean {
    if (this.pickControllerViewer()) return false
    const next = this.viewers.values().next().value
    if (!next || next.closed) return false
    next.role = 'controller'
    return true
  }

  private sendOnControllerViewer(commands: readonly string[]): boolean {
    const controller = this.pickControllerViewer()
    if (!controller || !controller.open || !controller.socket || controller.socket.readyState !== controller.socket.OPEN) {
      return false
    }
    try {
      for (const command of commands) controller.socket.send(command)
      return true
    } catch {
      return false
    }
  }

  private broadcastStats(): void {
    const stats: BrowserStreamStats = {
      type: 'stats',
      targetBitrateKbps: this.targetBitrateKbps,
      maxBitrateKbps: this.maxBitrateKbps,
      viewerCount: this.viewers.size,
    }
    for (const viewer of this.viewers.values()) {
      if (viewer.closed) continue
      try { viewer.callbacks.onStats?.(stats) } catch { /* 单连接统计回调失败不影响其余观众。 */ }
    }
  }

  private updateBitrateForViewerCount(forceApply = false): void {
    const next = computeSelkiesPerViewerBitrateKbps(this.maxBitrateKbps, Math.max(1, this.viewers.size))
    const changed = next !== this.targetBitrateKbps
    this.targetBitrateKbps = next
    if (changed || forceApply || next !== this.lastAppliedBitrateKbps) {
      if (this.sendOnControllerViewer([`vb,${next}`])) {
        this.lastAppliedBitrateKbps = next
      } else if (this.viewers.size === 0 && next !== this.lastAppliedBitrateKbps) {
        void this.sendControlCommands([`vb,${next}`]).then(() => {
          this.lastAppliedBitrateKbps = next
        }).catch(() => undefined)
      }
    }
    this.broadcastStats()
  }

  /**
   * 为单个观看端挂载本机代理 WS：
   * - 下行仅提取 `0x04` H.264 帧与 `0x07` 测速填充包；
   * - 上行仅透传浏览器真实 `CLIENT_FRAME_ACK <frameId> <heldMs>`；
   * - 自动按当前观看人数同步 `vb,<kbps>` 确保总出口不超上限。
   */
  attachViewer(callbacks: MediaViewerCallbacks): MediaViewer {
    if (this.closed) throw new Error('Selkies stream closed')
    const token = randomBytes(32).toString('base64url')
    const role: 'controller' | 'viewer' = this.pickControllerViewer() ? 'viewer' : 'controller'
    const viewer: ActiveViewer = {
      token,
      role,
      callbacks,
      open: false,
      closed: false,
      close: () => {
        if (viewer.closed) return
        viewer.closed = true
        viewer.open = false
        this.viewers.delete(token)
        viewer.socket?.terminate()
        viewer.socket = undefined
        if (!this.closed) {
          this.ensureControllerRole()
          void this.synchronize()
          this.updateBitrateForViewerCount()
        }
        callbacks.onClose()
      },
    }
    this.viewers.set(token, viewer)
    // 观看人数变化立即在已有控制连接上同步单路码率并广播统计，避免新观众加入后仍按旧上限编码。
    this.updateBitrateForViewerCount()

    void this.synchronize().then(() => {
      if (viewer.closed || this.closed || !this.viewers.has(token)) return
      const Ws = loadWsClient()
      const socket = new Ws(`ws+unix:${this.socketPath}:${WEBSOCKETS_PATH}?token=${token}`, {
        handshakeTimeout: 3000,
        perMessageDeflate: false,
        maxPayload: 2 * 1024 * 1024,
      })
      viewer.socket = socket
      socket.once('error', () => viewer.close())
      socket.once('close', () => viewer.close())
      socket.once('open', () => {
        if (viewer.closed || this.closed) return socket.terminate()
        viewer.open = true
        try {
          if (viewer.role === 'controller') {
            socket.send(`r,${this.viewport.width}x${this.viewport.height}`)
            socket.send(`vb,${this.targetBitrateKbps}`)
            this.lastAppliedBitrateKbps = this.targetBitrateKbps
          }
          socket.send('START_VIDEO')
        } catch {
          viewer.close()
          return
        }
        this.broadcastStats()
      })
      socket.on('message', (data, binary) => {
        if (viewer.closed || this.closed) return
        if (!binary) return
        const packet = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        if (packet.length < 1) return
        if (packet[0] === BROWSER_BINARY_FRAME_PADDING) {
          callbacks.onPadding?.(packet)
          return
        }
        if (packet[0] === BROWSER_BINARY_FRAME_VIDEO) {
          const frame = parseSelkiesVideoPacket(packet)
          if (frame) callbacks.onFrame(frame)
        }
      })
    }).catch(() => viewer.close())

    return {
      ackFrame(frameId: number, heldMs?: number) {
        if (viewer.closed || !viewer.open || !viewer.socket || viewer.socket.readyState !== viewer.socket.OPEN) return
        if (!Number.isInteger(frameId) || frameId < 0 || frameId > 0xffff) return
        const held = heldMs !== undefined && Number.isFinite(heldMs) && heldMs >= 0
          ? Math.min(60_000, Math.round(heldMs))
          : 0
        try {
          viewer.socket.send(`CLIENT_FRAME_ACK ${frameId} ${held}`)
        } catch { /* 断开时由 close 统一回收。 */ }
      },
      close: () => viewer.close(),
    }
  }

  /** 将目标视口同步至 Selkies 原生 Wayland 合成器；有在线控制连接时原地发送，无观众时走短连接预热。 */
  async resize(viewport: BrowserViewport): Promise<BrowserViewport> {
    if (this.closed) throw new Error('Selkies stream closed')
    const target = { width: viewport.width, height: viewport.height }
    this.viewport = target
    const command = `r,${target.width}x${target.height}`
    if (this.sendOnControllerViewer([command])) {
      return target
    }
    await this.sendControlCommands([command, `vb,${this.targetBitrateKbps}`])
    this.lastAppliedBitrateKbps = this.targetBitrateKbps
    return target
  }

  /** 启动阶段无观看端时经短生命周期私有 WS 预热初始视口与码率上限，完成后立即撤销临时令牌。 */
  sendControlCommands(commands: readonly string[]): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Selkies stream closed'))
    const run = this.controlQueue.then(() => this.performControlCommands(commands))
    this.controlQueue = run.catch(() => undefined)
    return run
  }

  private async performControlCommands(commands: readonly string[]): Promise<void> {
    if (this.closed) throw new Error('Selkies stream closed')
    const token = randomBytes(32).toString('base64url')
    this.controlToken = token
    try {
      await this.synchronize()
      if (this.closed) throw new Error('Selkies stream closed')
      await new Promise<void>((resolve, reject) => {
        const Ws = loadWsClient()
        const socket = new Ws(`ws+unix:${this.socketPath}:${WEBSOCKETS_PATH}?token=${token}`, {
          handshakeTimeout: 2000,
          perMessageDeflate: false,
          maxPayload: 256 * 1024,
        })
        let settled = false
        let drainTimer: ReturnType<typeof setTimeout> | undefined
        const finish = (error?: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(drainTimer)
          if (this.activeControlCancel === cancel) this.activeControlCancel = undefined
          socket.terminate()
          if (error) reject(error)
          else resolve()
        }
        const cancel = () => finish(new Error('Selkies stream closed'))
        this.activeControlCancel = cancel
        const timer = setTimeout(() => finish(new Error('Selkies control sync timed out')), CONTROL_SYNC_TIMEOUT_MS)
        timer.unref()
        socket.once('open', () => {
          try {
            for (const command of commands) socket.send(command)
            // 留出极短回环刷新窗口让 Selkies 消费控制指令再断开临时连接。
            drainTimer = setTimeout(() => finish(), 60)
            drainTimer.unref()
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)))
          }
        })
        socket.once('error', error => finish(error instanceof Error ? error : new Error(String(error))))
        socket.once('close', () => finish())
      })
    } finally {
      if (this.controlToken === token) this.controlToken = undefined
      if (!this.closed) await this.synchronize()
    }
  }

  /** 仅在对应 Selkies 进程同时退出时调用。 */
  close(): void {
    this.closed = true
    this.controlToken = undefined
    this.activeControlCancel?.()
    for (const viewer of [...this.viewers.values()]) viewer.close()
  }
}
