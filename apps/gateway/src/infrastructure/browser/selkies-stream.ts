import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import type { RawData, WebSocket } from 'ws'
import {
  BROWSER_BINARY_FRAME_PADDING, BROWSER_BINARY_FRAME_VIDEO, BROWSER_VIDEO_FRAME_HEADER_BYTES,
  BROWSER_SELKIES_PER_VIEWER_MAX_KBPS, BROWSER_SELKIES_TOTAL_BUDGET_KBPS,
  type BrowserCursorImage, type BrowserStreamStats, type BrowserViewport,
} from '@keiko/protocol/gateway'
import { parseSelkiesCursorMessage, SelkiesClipboardAssembler } from './selkies-input.js'

const WEBSOCKETS_PATH = '/api/websockets'
const HEALTH_PATH = '/api/health'
const SELKIES_VIDEO_HEADER_BYTES = 12
/** Selkies 启动范围和动态分配共用的最低视频编码码率。 */
export const MIN_VIDEO_BITRATE_KBPS = 400
// 总预算中预留约 12% 给协议与控制消息；关键帧和测速填充仍可能产生瞬时峰值。
const VIDEO_BUDGET_KBPS = Math.floor(BROWSER_SELKIES_TOTAL_BUDGET_KBPS * 0.88)
const CONTROL_SYNC_TIMEOUT_MS = 2500
/** 接管重连或控制端切换期间等待内部控制连接就绪的超时（覆盖 `/api/tokens` 与 3s 握手）。 */
const CONTROLLER_WAIT_TIMEOUT_MS = 6000
/** 活跃视频播放期间 Wayland 调整分辨率与编码器重建的同步确认超时。 */
const RESIZE_SYNC_TIMEOUT_MS = 8000

/** `SelkiesStreamBridge` 可选超时参数（主要用于测试覆写，缺省使用生产默认值）。 */
export interface SelkiesStreamBridgeOptions {
  readonly controlSyncTimeoutMs?: number
  readonly controllerWaitTimeoutMs?: number
  readonly resizeSyncTimeoutMs?: number
}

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

/** 媒体桥接级控制事件回调（仅由会话层转发给当前已授权的控制连接，绝不广播给只读观众）。 */
export interface MediaControlEventCallbacks {
  readonly onCursor?: (cursor: BrowserCursorImage) => void
  readonly onClipboard?: (text: string) => void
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
  setControlEventCallbacks(callbacks?: MediaControlEventCallbacks): void
  sendInput(commands: readonly string[]): Promise<void>
  resize(viewport: BrowserViewport): Promise<BrowserViewport>
  close(): Promise<void>
}

interface ActiveViewer {
  readonly token: string
  role: 'controller' | 'viewer'
  readonly callbacks: MediaViewerCallbacks
  socket?: WebSocket
  resolution?: BrowserViewport
  generation: number
  open: boolean
  closed: boolean
  readonly close: () => void
}

/** 进程启动、重连和人数变化共用单路 CBR 上限；无观看者时按单人预算初始化。 */
export function computeSelkiesPerViewerBitrateKbps(viewerCount: number): number {
  const share = Math.floor(VIDEO_BUDGET_KBPS / Math.max(1, viewerCount))
  return Math.min(BROWSER_SELKIES_PER_VIEWER_MAX_KBPS, Math.max(MIN_VIDEO_BITRATE_KBPS, share))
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

/** Selkies 首条设置消息建立显示归属，控制连接同时提供期望的初始视口。 */
function initialSettings(viewport?: BrowserViewport): string {
  return `SETTINGS,${JSON.stringify({
    displayId: 'primary',
    ...(viewport ? { initialClientWidth: viewport.width, initialClientHeight: viewport.height } : {}),
  })}`
}

/** 只接受 Selkies 对主显示器（或单显示器省略 displayId）的有效尺寸广播。 */
function parseStreamResolution(text: string): BrowserViewport | undefined {
  try {
    const message: unknown = JSON.parse(text)
    if (!message || typeof message !== 'object') return undefined
    const value = message as { type?: unknown; displayId?: unknown; width?: unknown; height?: unknown }
    if (value.type !== 'stream_resolution' ||
        (value.displayId !== undefined && value.displayId !== 'primary') ||
        typeof value.width !== 'number' || typeof value.height !== 'number' ||
        !Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width <= 0 || value.height <= 0) {
      return undefined
    }
    return { width: value.width, height: value.height }
  } catch {
    return undefined
  }
}

/**
 * Selkies 2.3.0 WebSockets 代理桥接：
 * - 保留 Selkies 原生 `--congestion-control=true`，透传每个浏览器的真实 `CLIENT_FRAME_ACK`；
 * - 客户端永不直连 Selkies，仅 Gateway 的单一内部 `controller` 连接持有 `mk_control` 权限，
 *   经 Gateway 租约与协议白名单校验后注入 Wayland 键鼠/滚轮/IME/纯文本剪贴板，并单路接收光标与剪贴板下行；
 * - Gateway 在初次连接、重连、视口变更或观看人数变化时下发 `r,<W>x<H>` 与 `vb,<kbps>`，按应用预算调整编码上限。
 */
export class SelkiesStreamBridge {
  /** 无活跃观看者或控制连接时保留的占位令牌，确保 Selkies 始终处于安全模式。 */
  private readonly idleSentinelToken = randomBytes(32).toString('base64url')
  private readonly viewers = new Map<string, ActiveViewer>()
  private controlToken?: string
  private controlEventCallbacks?: MediaControlEventCallbacks
  private lastCursor?: BrowserCursorImage
  private controlQueue: Promise<unknown> = Promise.resolve()
  private resizeQueue: Promise<unknown> = Promise.resolve()
  private readonly controllerWaiters = new Set<() => void>()
  private activeControlCancel?: () => void
  private pending = Promise.resolve()
  private syncScheduled = false
  private readonly controlSyncTimeoutMs: number
  private readonly controllerWaitTimeoutMs: number
  private readonly resizeSyncTimeoutMs: number
  private targetBitrateKbps: number
  private lastAppliedBitrateKbps: number
  private syncSequence = 0
  private viewport: BrowserViewport
  private viewportConfirmed = false
  private closed = false

  constructor(
    private readonly socketPath: string,
    private readonly master: string,
    initialViewport: BrowserViewport,
    private readonly failed: () => void,
    options: SelkiesStreamBridgeOptions = {},
  ) {
    this.viewport = { width: initialViewport.width, height: initialViewport.height }
    this.targetBitrateKbps = computeSelkiesPerViewerBitrateKbps(1)
    this.lastAppliedBitrateKbps = this.targetBitrateKbps
    this.controlSyncTimeoutMs = options.controlSyncTimeoutMs ?? CONTROL_SYNC_TIMEOUT_MS
    this.controllerWaitTimeoutMs = options.controllerWaitTimeoutMs ?? CONTROLLER_WAIT_TIMEOUT_MS
    this.resizeSyncTimeoutMs = options.resizeSyncTimeoutMs ?? RESIZE_SYNC_TIMEOUT_MS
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

  /** 注册光标位图与纯文本剪贴板下行回调；若此前已收到有效光标则立即回放一次。 */
  setControlEventCallbacks(callbacks?: MediaControlEventCallbacks): void {
    this.controlEventCallbacks = callbacks
    if (callbacks?.onCursor && this.lastCursor) {
      try { callbacks.onCursor(this.lastCursor) } catch { /* 回调失败不影响媒体桥接。 */ }
    }
  }

  /** 向 Selkies 当前内部 `controller` 连接投递已翻译的 Wayland 输入/剪贴板协议指令；切换控制连接期间自动等待并重试一次。 */
  async sendInput(commands: readonly string[]): Promise<void> {
    if (commands.length === 0) return
    if (this.closed) throw new Error('Selkies stream closed')
    if (this.sendOnControllerViewer(commands)) return
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = await this.waitForController()
      if (controller?.socket && controller.open && controller.socket.readyState === controller.socket.OPEN) {
        try {
          for (const command of commands) controller.socket.send(command)
          return
        } catch (error) {
          if (!this.closed && (this.pickControllerViewer() || this.viewers.size > 0)) continue
          throw error
        }
      }
      if (!this.closed && this.viewers.size > 0) continue
      await this.sendControlCommands(commands)
      return
    }
    throw new Error('Selkies controller connection unavailable')
  }

  private async replaceTokens(): Promise<void> {
    const entries: Array<[string, { role: 'viewer' | 'controller'; slot: null; mk_control?: boolean }]> = []
    let hasController = false
    for (const viewer of this.viewers.values()) {
      if (viewer.role === 'controller') {
        hasController = true
        entries.push([viewer.token, { role: 'controller', slot: null, mk_control: true }])
      } else {
        entries.push([viewer.token, { role: 'viewer', slot: null }])
      }
    }
    if (this.controlToken) {
      hasController = true
      entries.push([this.controlToken, { role: 'controller', slot: null, mk_control: true }])
    }
    if (!hasController) {
      entries.push([this.idleSentinelToken, { role: 'controller', slot: null, mk_control: true }])
    }
    const table = Object.fromEntries(entries)
    if (await localRequest(this.socketPath, '/api/tokens', this.master, JSON.stringify(table)) !== 200) {
      throw new Error('Selkies authorization failed')
    }
  }

  /** 合并尚未执行的令牌表同步，避免接管切换时因旧连接关闭与角色晋升连续发出重复 `/api/tokens` 请求。 */
  private synchronize(): Promise<void> {
    if (this.syncScheduled) return this.pending
    this.syncScheduled = true
    this.pending = this.pending.then(async () => {
      this.syncScheduled = false
      if (!this.closed) await this.replaceTokens()
    }).catch(() => {
      this.syncScheduled = false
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

  private ensureControllerRole(): void {
    if (this.pickControllerViewer()) return
    const next = this.viewers.values().next().value
    if (!next || next.closed) return
    next.role = 'controller'
    // Selkies 会撤销角色变化的现有连接，先重建内部连接，保留用户侧观看句柄。
    const oldSocket = next.socket
    next.socket = undefined
    next.open = false
    this.connectViewer(next)
    oldSocket?.terminate()
  }

  private notifyControllerWaiters(): void {
    for (const check of this.controllerWaiters) check()
  }

  /** 有观看者时等待控制连接就绪，避免临时控制连接抢占其显示归属。 */
  private waitForController(): Promise<ActiveViewer | undefined> {
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, viewer?: ActiveViewer) => {
        clearTimeout(timer)
        this.controllerWaiters.delete(check)
        if (error) reject(error)
        else resolve(viewer)
      }
      const check = () => {
        if (this.closed) return finish(new Error('Selkies stream closed'))
        const viewer = this.pickControllerViewer()
        if (!viewer) return finish()
        if (viewer.open && viewer.socket && viewer.socket.readyState === viewer.socket.OPEN) finish(undefined, viewer)
      }
      const timer = setTimeout(() => finish(new Error('Selkies controller connection timed out')), this.controllerWaitTimeoutMs)
      timer.unref()
      this.controllerWaiters.add(check)
      check()
    })
  }

  /** 等待 Selkies 的顺序回显和目标尺寸回报（含主显示器尺寸广播或完整目标尺寸视频帧），断线或超时均不将请求值当作实际尺寸。 */
  private sendAndWaitForSync(
    socket: WebSocket,
    commands: readonly string[],
    target?: BrowserViewport,
    previousResolution?: BrowserViewport,
    timeoutMs = this.controlSyncTimeoutMs,
  ): Promise<void> {
    this.syncSequence = (this.syncSequence + 1) % Number.MAX_SAFE_INTEGER
    const marker = `_sent,${this.syncSequence}`
    return new Promise((resolve, reject) => {
      let settled = false
      let markerReceived = false
      let resolution = previousResolution
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('message', onMessage)
        socket.off('close', onClose)
        socket.off('error', onError)
        if (error) reject(error)
        else resolve()
      }
      const onMessage = (data: RawData, binary: boolean) => {
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        if (binary) {
          if (target && bytes.length > 0 && bytes[0] === BROWSER_BINARY_FRAME_VIDEO) {
            const frame = parseSelkiesVideoPacket(bytes)
            if (frame && frame.stripeY === 0 && frame.width === target.width && frame.height === target.height) {
              resolution = { width: frame.width, height: frame.height }
            }
          }
        } else {
          const text = bytes.toString('utf8')
          if (text === marker) markerReceived = true
          else if (target) {
            const actual = parseStreamResolution(text)
            if (actual) resolution = actual
          }
        }
        if (markerReceived && (!target || (resolution?.width === target.width && resolution.height === target.height))) finish()
      }
      const onClose = () => finish(new Error('Selkies connection closed before synchronization'))
      const onError = (error: Error) => finish(error)
      const timer = setTimeout(() => finish(new Error('Selkies synchronization timed out')), timeoutMs)
      timer.unref()
      socket.on('message', onMessage)
      socket.once('close', onClose)
      socket.once('error', onError)
      try {
        if (socket.readyState !== socket.OPEN) return onClose()
        for (const command of commands) socket.send(command)
        // Selkies 依次处理同一连接上的消息，回显代表此前的设置或 resize 已处理完成。
        socket.send(marker)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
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
      maxBitrateKbps: BROWSER_SELKIES_TOTAL_BUDGET_KBPS,
      viewerCount: this.viewers.size,
    }
    for (const viewer of this.viewers.values()) {
      if (viewer.closed) continue
      try { viewer.callbacks.onStats?.(stats) } catch { /* 单连接统计回调失败不影响其余观众。 */ }
    }
  }

  private updateBitrateForViewerCount(forceApply = false): void {
    const next = computeSelkiesPerViewerBitrateKbps(this.viewers.size)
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
   * - 自动按当前观看人数同步 `vb,<kbps>` 限制单路编码码率。
   */
  attachViewer(callbacks: MediaViewerCallbacks): MediaViewer {
    if (this.closed) throw new Error('Selkies stream closed')
    const token = randomBytes(32).toString('base64url')
    const role: 'controller' | 'viewer' = this.pickControllerViewer() ? 'viewer' : 'controller'
    const viewer: ActiveViewer = {
      token,
      role,
      callbacks,
      generation: 0,
      open: false,
      closed: false,
      close: () => {
        if (viewer.closed) return
        viewer.closed = true
        viewer.generation++
        viewer.open = false
        this.viewers.delete(token)
        viewer.socket?.terminate()
        viewer.socket = undefined
        if (!this.closed) {
          this.ensureControllerRole()
          void this.synchronize()
          this.updateBitrateForViewerCount()
        }
        this.notifyControllerWaiters()
        callbacks.onClose()
      },
    }
    this.viewers.set(token, viewer)
    // 观看人数变化立即在已有控制连接上同步单路码率并广播统计，避免新观众加入后仍按旧上限编码。
    this.updateBitrateForViewerCount()
    this.connectViewer(viewer)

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

  /** 建立或重建单个内部观看连接，旧连接的迟到事件不得关闭新连接。 */
  private connectViewer(viewer: ActiveViewer): void {
    const generation = ++viewer.generation
    viewer.resolution = undefined
    const current = () => !viewer.closed && !this.closed && viewer.generation === generation
    // 临时控制连接先完成并退出，避免两条 controller 连接互相抢占主显示器。
    void this.controlQueue.then(async () => {
      if (current()) await this.synchronize()
      if (!current()) return
      const Ws = loadWsClient()
      const socket = new Ws(`ws+unix:${this.socketPath}:${WEBSOCKETS_PATH}?token=${viewer.token}`, {
        handshakeTimeout: 3000,
        perMessageDeflate: false,
        maxPayload: 2 * 1024 * 1024,
      })
      viewer.socket = socket
      const clipboardAssembler = new SelkiesClipboardAssembler()
      const closeCurrent = () => {
        clipboardAssembler.reset()
        if (current() && viewer.socket === socket) viewer.close()
      }
      socket.once('error', closeCurrent)
      socket.once('close', closeCurrent)
      socket.once('open', () => {
        if (!current() || viewer.socket !== socket) return socket.terminate()
        viewer.open = true
        try {
          socket.send(initialSettings(viewer.role === 'controller' ? this.viewport : undefined))
          if (viewer.role === 'controller') {
            socket.send(`vb,${this.targetBitrateKbps}`)
            this.lastAppliedBitrateKbps = this.targetBitrateKbps
          }
          socket.send('START_VIDEO')
        } catch {
          viewer.close()
          return
        }
        this.notifyControllerWaiters()
        this.broadcastStats()
      })
      socket.on('message', (data, binary) => {
        if (!current() || viewer.socket !== socket) return
        const packet = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        if (!binary) {
          const text = packet.toString('utf8')
          viewer.resolution = parseStreamResolution(text) ?? viewer.resolution
          if (viewer.role === 'controller') {
            const cursor = parseSelkiesCursorMessage(text)
            if (cursor) {
              this.lastCursor = cursor
              try { this.controlEventCallbacks?.onCursor?.(cursor) } catch { /* 单次光标回调失败不影响视频流。 */ }
              return
            }
            const clipboardText = clipboardAssembler.feed(text)
            if (clipboardText !== null) {
              try { this.controlEventCallbacks?.onClipboard?.(clipboardText) } catch { /* 单次剪贴板回调失败不影响视频流。 */ }
            }
          }
          return
        }
        if (packet.length < 1) return
        if (packet[0] === BROWSER_BINARY_FRAME_PADDING) {
          viewer.callbacks.onPadding?.(packet)
          return
        }
        if (packet[0] === BROWSER_BINARY_FRAME_VIDEO) {
          const frame = parseSelkiesVideoPacket(packet)
          if (frame) viewer.callbacks.onFrame(frame)
        }
      })
    }).catch(() => { if (current()) viewer.close() })
  }

  /** 将视口同步至 Selkies，并在收到对应尺寸回报后返回；失败时保留上次确认的尺寸。 */
  resize(viewport: BrowserViewport): Promise<BrowserViewport> {
    const target = { width: viewport.width, height: viewport.height }
    const run = this.resizeQueue.then(async () => {
      if (this.closed) throw new Error('Selkies stream closed')
      if (this.viewportConfirmed && this.viewport.width === target.width && this.viewport.height === target.height) {
        return this.viewport
      }
      while (true) {
        const controller = await this.waitForController()
        if (controller?.socket) {
          const socket = controller.socket
          try {
            // 上次确认超时后重试时，Selkies 对已生效的相同尺寸不再广播，需结合该连接最近一次回报。
            await this.sendAndWaitForSync(
              socket,
              [`r,${target.width}x${target.height}`],
              target,
              controller.resolution,
              this.resizeSyncTimeoutMs,
            )
          } catch (error) {
            const replacement = this.pickControllerViewer()
            if (!this.closed && replacement && (replacement !== controller || replacement.socket !== socket)) continue
            throw error
          }
          // 确认期间若控制连接切换，新连接的初始设置可能覆盖尺寸，需要在新连接上重新同步。
          if (this.pickControllerViewer() === controller && controller.socket === socket && controller.open) break
          if (!this.closed && this.pickControllerViewer()) continue
          throw new Error('Selkies controller changed before resize completed')
        }
        // 等待结果返回期间可能有新观看者接入，须先等待其控制连接。
        if (this.viewers.size > 0) continue
        await this.sendControlCommands([`vb,${this.targetBitrateKbps}`], target)
        this.lastAppliedBitrateKbps = this.targetBitrateKbps
        break
      }
      this.viewport = target
      this.viewportConfirmed = true
      return target
    })
    this.resizeQueue = run.catch(() => undefined)
    return run
  }

  /** 无观看端时使用临时控制连接，完成初始化和命令发送后撤销令牌。 */
  sendControlCommands(commands: readonly string[], viewport?: BrowserViewport): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Selkies stream closed'))
    const run = this.controlQueue.then(() => this.performControlCommands(commands, viewport))
    this.controlQueue = run.catch(() => undefined)
    return run
  }

  private async performControlCommands(commands: readonly string[], viewport?: BrowserViewport): Promise<void> {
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
        const finish = (error?: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (this.activeControlCancel === cancel) this.activeControlCancel = undefined
          socket.terminate()
          if (error) reject(error)
          else resolve()
        }
        const cancel = () => finish(new Error('Selkies stream closed'))
        this.activeControlCancel = cancel
        const timer = setTimeout(() => finish(new Error('Selkies control sync timed out')), this.controlSyncTimeoutMs)
        timer.unref()
        socket.once('open', () => {
          const initial = initialSettings(viewport ?? this.viewport)
          void this.sendAndWaitForSync(socket, [initial, ...commands], viewport).then(() => finish(), finish)
        })
        socket.once('error', error => finish(error instanceof Error ? error : new Error(String(error))))
        socket.once('close', () => finish(new Error('Selkies control connection closed before synchronization')))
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
    this.notifyControllerWaiters()
  }
}
