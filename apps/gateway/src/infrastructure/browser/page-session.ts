import {
  normalizeBrowserViewport,
  type BrowserControlAction, type BrowserControlInput, type BrowserCursorImage,
  type BrowserPageView, type BrowserRuntimeDiagnostics, type BrowserStreamServerMessage, type BrowserStreamStats, type BrowserViewport,
} from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import { assertBrowserControlPage } from './control-input.js'
import type { BrowserDiagnosticLogger } from './process.js'
import { SelkiesInputTranslator } from './selkies-input.js'
import { encodeKeikoVideoFrame, type BrowserMedia, type MediaViewer } from './selkies-stream.js'

const WHEEL_DELTA_LIMIT = 10_000
const MAX_DRAG_POINTS = 16
/** Selkies 2.3.0 服务端按 2s 过期窗口监控按键，100ms 周期上报 `kh` 保持长按与服务端 auto-repeat。 */
const KEY_HEARTBEAT_MS = 100
/** 连续滚动暂停后补发 `sfe`，避免远端 Chromium 叠加多余惯性滑动。 */
const FINGER_SCROLL_END_MS = 120

type PointerMove = Extract<BrowserControlAction, { kind: 'pointer' }> & { readonly phase: 'move' }

/** 同一控制连接、视口代际、按键和修饰键下连续排队的拖动点批。 */
interface DragBatch {
  readonly points: PointerMove[]
}

/** 从锚点之后删除一个绕行距离最短的中间点，保留终点、转弯与整体轨迹形状。 */
function removeDragSample(points: PointerMove[], anchor: number): void {
  let remove = anchor + 1
  let leastDetour = Infinity
  let shortest = Infinity
  for (let i = anchor + 1; i < points.length - 1; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const c = points[i + 1]!
    const span = Math.hypot(c.x - a.x, c.y - a.y)
    const detour = Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(c.x - b.x, c.y - b.y) - span
    if (detour < leastDetour || (detour === leastDetour && span < shortest)) {
      leastDetour = detour
      shortest = span
      remove = i
    }
  }
  points.splice(remove, 1)
}

function mergeDrag(batch: DragBatch, next: DragBatch): DragBatch {
  batch.points.push(...next.points)
  if (batch.points.length > MAX_DRAG_POINTS) removeDragSample(batch.points, 0)
  return batch
}

function clampWheelDelta(value: number): number {
  return Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, value))
}

/** 原生浏览器会话运行时选项（初始 Wayland 视口尺寸、可选有效操作回调与诊断日志器）。 */
export interface BrowserPageSessionOptions {
  readonly viewport: BrowserViewport
  /** 仅在通过租约与视口代际校验的有效用户操作（不含纯鼠标悬停）发生时触发。 */
  readonly onActivity?: () => void
  readonly logger?: BrowserDiagnosticLogger
}

/**
 * 单个受管浏览器代际的共享画面、人工接管与原生 Wayland 输入会话。
 * 不再通过 CDP 模拟标签或页面输入，所有键鼠、中文 IME、原生光标与纯文本剪贴板均经 Gateway 租约门控后由 Selkies 处理。
 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  private readonly onChange: () => void
  private readonly onActivity?: () => void
  private readonly logger?: BrowserDiagnosticLogger
  private readonly translator = new SelkiesInputTranslator()
  private mediaService?: BrowserMedia
  private readonly controlEventSinks = new Map<string, (message: BrowserStreamServerMessage) => void>()
  private readonly videoViewers = new Set<MediaViewer>()
  private firstFrameTimer?: ReturnType<typeof setTimeout>
  private videoState: BrowserRuntimeDiagnostics['video'] = 'waiting'
  private viewport: BrowserViewport
  private epoch: number
  private started = false
  private lastCursor?: BrowserCursorImage
  private lastOwnerEpoch: number
  private keyHeartbeatTimer?: ReturnType<typeof setInterval>
  private fingerScrollTimer?: ReturnType<typeof setTimeout>
  private closed = false
  private closeWork?: Promise<void>

  constructor(
    onChange: () => void,
    options: BrowserPageSessionOptions,
    previous?: { pageEpoch: number; leaseEpoch: number },
  ) {
    this.epoch = (previous?.pageEpoch ?? 0) + 1
    this.onChange = onChange
    this.onActivity = options.onActivity
    this.logger = options.logger
    this.viewport = { width: options.viewport.width, height: options.viewport.height }
    this.lastOwnerEpoch = previous?.leaseEpoch ?? 0
    this.access = new BrowserAccess(() => this.handleAccessChange(), undefined, previous?.leaseEpoch, options.onActivity)
  }

  /** 进程就绪后、开放准入前绑定一次。生命周期由托管进程所有者管理。 */
  bindMedia(media: BrowserMedia): void {
    if (this.closed || this.started || this.mediaService) {
      throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    }
    this.mediaService = media
  }

  /** 当前会话绑定的 Selkies 原生 Wayland 媒体服务。 */
  get media(): BrowserMedia | undefined {
    return this.videoAvailable ? this.mediaService : undefined
  }

  /** 媒体进程就绪且会话未关闭时允许开放画面与接管。 */
  get videoAvailable(): boolean {
    return !this.closed && this.mediaService !== undefined
  }

  /** 只跟踪本代首个有效视频包；没有订阅者时不启动计时或主动拉流。 */
  get video(): BrowserRuntimeDiagnostics['video'] { return this.videoState }

  private stopWaitingForVideo(): void {
    clearTimeout(this.firstFrameTimer)
    this.firstFrameTimer = undefined
  }

  private reportVideo(state: 'first-frame' | 'failed'): void {
    this.stopWaitingForVideo()
    if (this.closed || this.videoState === state) return
    this.videoState = state
    this.onChange()
  }

  /** 为已认证的画面 WebSocket 挂载视频订阅，自动附带当前权威视口代际。 */
  attachVideoStream(callbacks: {
    readonly onVideoFrame: (packet: Buffer, keyFrame: boolean, frameId: number, stripeY: number) => void
    readonly onPadding?: (packet: Buffer) => void
    readonly onStats?: (stats: BrowserStreamStats) => void
    readonly onClose: () => void
  }): MediaViewer {
    const media = this.mediaService
    if (this.closed || !media) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    const viewer = media.attachViewer({
      onFrame: frame => {
        if (this.closed) return
        if (this.videoState !== 'first-frame') this.reportVideo('first-frame')
        callbacks.onVideoFrame(encodeKeikoVideoFrame(frame, this.epoch), frame.keyFrame, frame.frameId, frame.stripeY)
      },
      onPadding: packet => {
        if (this.closed) return
        callbacks.onPadding?.(packet)
      },
      onStats: stats => {
        if (this.closed) return
        callbacks.onStats?.(stats)
      },
      onClose: () => {
        if (this.videoViewers.delete(viewer) && !this.videoViewers.size && this.videoState === 'waiting') this.reportVideo('failed')
        callbacks.onClose()
      },
    })
    this.videoViewers.add(viewer)
    if (this.videoState === 'waiting' && !this.firstFrameTimer) {
      this.firstFrameTimer = setTimeout(() => this.reportVideo('failed'), 10_000)
      this.firstFrameTimer.unref()
    }
    return {
      ackFrame: (frameId, heldMs) => viewer.ackFrame(frameId, heldMs),
      close: () => {
        this.videoViewers.delete(viewer)
        if (!this.videoViewers.size) this.stopWaitingForVideo()
        viewer.close()
      },
    }
  }

  /**
   * 注册控制连接的下行文本事件回调（仅当前持有活跃租约的控制连接可接收原生光标与纯文本剪贴板）。
   * 连接关闭时自动释放远端残留按键/鼠标状态，防止卡键。
   */
  registerControlEvents(streamId: string, send: (message: BrowserStreamServerMessage) => void): () => void {
    this.controlEventSinks.set(streamId, send)
    if (this.lastCursor && this.isActiveWriter(streamId)) {
      try { send({ type: 'cursor', cursor: this.lastCursor }) } catch { /* 初始光标推送失败不影响控制流。 */ }
    }
    return () => {
      if (this.controlEventSinks.get(streamId) === send) {
        this.controlEventSinks.delete(streamId)
        this.resetRemoteInput()
      }
    }
  }

  /** 绑定 Selkies 控制事件下行并开放租约与票据准入。 */
  async start(): Promise<void> {
    if (this.closed || this.started) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    if (!this.videoAvailable || !this.mediaService) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    this.mediaService.setControlEventCallbacks({
      onCursor: cursor => {
        if (this.closed) return
        this.lastCursor = cursor
        this.emitToActiveController({ type: 'cursor', cursor })
      },
      onClipboard: text => {
        if (this.closed || !text) return
        this.emitToActiveController({ type: 'clipboard', text })
      },
    })
    this.started = true
    this.access.activate()
    this.onChange()
  }

  get page(): BrowserPageView {
    return {
      epoch: this.epoch,
      viewport: this.videoAvailable ? this.viewport : null,
    }
  }

  /**
   * 只向 Selkies 发送已通过协议与租约校验的原生 Wayland 动作。
   * - 悬停仅保留最新坐标，拖动按批次保序翻译为连续 `m` 指令；
   * - 连续 `wheel` 在队尾累加位移并经 `sf`/`sfe` 投递；
   * - `resize` 同步合成器分辨率并推进 `pageEpoch`，使旧坐标失效。
   */
  async control(streamId: string, input: BrowserControlInput): Promise<void> {
    const action = input.action
    if (action.kind === 'pointer' && action.phase === 'move') {
      const move: PointerMove = { ...action, phase: 'move' }
      const key = `move:${input.pageEpoch}:${action.buttons}:${action.modifiers}`
      if (move.buttons !== 0) {
        return this.access.dispatchCoalesced<DragBatch>(streamId, {
          key,
          payload: { points: [move] },
          merge: mergeDrag,
          run: async batch => {
            const view = this.page
            for (const point of batch.points) {
              assertBrowserControlPage({ pageEpoch: input.pageEpoch, action: point }, view)
            }
            const commands: string[] = []
            for (const point of batch.points) {
              commands.push(...this.translator.translate(point))
            }
            this.clearFingerScrollTimer()
            this.onActivity?.()
            await this.sendMediaCommands(commands)
          },
        })
      }
      await this.access.dispatchCoalesced<PointerMove>(streamId, {
        key,
        droppable: true,
        payload: move,
        merge: (_previous, next) => next,
        run: async latest => {
          assertBrowserControlPage({ pageEpoch: input.pageEpoch, action: latest }, this.page)
          const commands = this.translator.translate(latest)
          this.clearFingerScrollTimer()
          await this.sendMediaCommands(commands)
        },
      })
      return
    }
    if (action.kind === 'wheel') {
      type WheelInput = { readonly pageEpoch: number; readonly action: Extract<BrowserControlAction, { kind: 'wheel' }> }
      const wheelInput: WheelInput = { pageEpoch: input.pageEpoch, action }
      await this.access.dispatchCoalesced<WheelInput>(streamId, {
        key: `wheel:${input.pageEpoch}:${action.modifiers}`,
        droppable: false,
        payload: wheelInput,
        merge: (previous, next) => ({
          pageEpoch: next.pageEpoch,
          action: {
            ...next.action,
            deltaX: clampWheelDelta(previous.action.deltaX + next.action.deltaX),
            deltaY: clampWheelDelta(previous.action.deltaY + next.action.deltaY),
          },
        }),
        run: async merged => {
          assertBrowserControlPage(merged, this.page)
          const commands = this.translator.translate(merged.action)
          this.onActivity?.()
          await this.sendMediaCommands(commands)
          this.syncKeyHeartbeat()
          if (this.translator.isFingerScrolling) this.scheduleFingerScrollEnd()
        },
      })
      return
    }
    if (action.kind === 'resize') {
      type ResizeInput = { readonly pageEpoch: number; readonly action: Extract<BrowserControlAction, { kind: 'resize' }> }
      const resizeInput: ResizeInput = { pageEpoch: input.pageEpoch, action }
      await this.access.dispatchCoalesced<ResizeInput>(streamId, {
        key: `resize:${input.pageEpoch}`,
        droppable: false,
        payload: resizeInput,
        merge: (_previous, next) => next,
        run: async latest => {
          assertBrowserControlPage(latest, this.page)
          const target = normalizeBrowserViewport({ width: latest.action.width, height: latest.action.height })
          if (!target) throw new BrowserAccessError('INVALID_ARGUMENTS')
          if (target.width === this.viewport.width && target.height === this.viewport.height) return
          const media = this.media
          if (!media) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
          this.onActivity?.()
          let realized: BrowserViewport
          try {
            realized = await media.resize(target)
          } catch (error) {
            this.logger?.log('warn', 'ManagedBrowser', '动态调整托管浏览器视口失败', {
              target,
              error: error instanceof Error ? error.message : String(error),
            })
            throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
          }
          if (this.closed) return
          const next = normalizeBrowserViewport(realized)
          if (!next || next.width !== realized.width || next.height !== realized.height) {
            throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
          }
          if (next.width === this.viewport.width && next.height === this.viewport.height) return
          this.viewport = next
          this.epoch++
          this.onChange()
        },
      })
      return
    }

    const execute = async () => {
      assertBrowserControlPage(input, this.page)
      const commands = this.translator.translate(action)
      if (action.kind === 'pointer') this.clearFingerScrollTimer()
      this.onActivity?.()
      await this.sendMediaCommands(commands)
      this.syncKeyHeartbeat()
    }
    const release = action.kind === 'pointer' && action.phase === 'up'
    await this.access.dispatch(streamId, execute, release ? 'pointer-up' : 'normal')
  }

  /** 撤销授权、复位远端按键状态并结算已有输入。 */
  close(): Promise<void> {
    this.closed = true
    this.stopWaitingForVideo()
    this.clearTimers()
    this.resetRemoteInput()
    this.mediaService?.setControlEventCallbacks(undefined)
    this.controlEventSinks.clear()
    for (const viewer of [...this.videoViewers]) viewer.close()
    this.videoViewers.clear()
    return this.closeWork ??= this.access.deactivate()
  }

  private handleAccessChange(): void {
    const owner = this.access.owner
    if (owner.epoch !== this.lastOwnerEpoch) {
      this.lastOwnerEpoch = owner.epoch
      this.resetRemoteInput()
    }
    this.onChange()
  }

  private isActiveWriter(streamId: string): boolean {
    try {
      this.access.requireWriter(streamId)
      return true
    } catch {
      return false
    }
  }

  private emitToActiveController(message: BrowserStreamServerMessage): void {
    for (const [streamId, send] of this.controlEventSinks) {
      if (!this.isActiveWriter(streamId)) continue
      try { send(message) } catch { /* 单次下行控制事件失败不影响会话。 */ }
    }
  }

  private async sendMediaCommands(commands: readonly string[]): Promise<void> {
    if (commands.length === 0) return
    const media = this.media
    if (!media) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    try {
      await media.sendInput(commands)
    } catch (error) {
      this.logger?.log('warn', 'ManagedBrowser', '投递托管浏览器输入指令失败', {
        commandCount: commands.length,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    }
  }

  private resetRemoteInput(): void {
    this.clearTimers()
    const commands = this.translator.reset()
    if (commands.length === 0 || !this.mediaService) return
    void this.mediaService.sendInput(commands).catch(() => undefined)
  }

  private syncKeyHeartbeat(): void {
    if (this.closed || this.translator.activeKeysyms.length === 0) {
      this.clearKeyHeartbeatTimer()
      return
    }
    if (this.keyHeartbeatTimer) return
    this.keyHeartbeatTimer = setInterval(() => {
      if (this.closed) {
        this.clearKeyHeartbeatTimer()
        return
      }
      const heartbeat = this.translator.buildHeartbeat()
      if (!heartbeat || !this.mediaService) {
        this.clearKeyHeartbeatTimer()
        return
      }
      void this.mediaService.sendInput([heartbeat]).catch(() => undefined)
    }, KEY_HEARTBEAT_MS)
    this.keyHeartbeatTimer.unref()
  }

  private scheduleFingerScrollEnd(): void {
    this.clearFingerScrollTimer()
    this.fingerScrollTimer = setTimeout(() => {
      this.fingerScrollTimer = undefined
      if (this.closed || !this.mediaService) return
      const command = this.translator.endFingerScroll()
      if (command) void this.mediaService.sendInput([command]).catch(() => undefined)
    }, FINGER_SCROLL_END_MS)
    this.fingerScrollTimer.unref()
  }

  private clearKeyHeartbeatTimer(): void {
    clearInterval(this.keyHeartbeatTimer)
    this.keyHeartbeatTimer = undefined
  }

  private clearFingerScrollTimer(): void {
    clearTimeout(this.fingerScrollTimer)
    this.fingerScrollTimer = undefined
  }

  private clearTimers(): void {
    this.clearKeyHeartbeatTimer()
    this.clearFingerScrollTimer()
  }
}
