import { setTimeout as sleep } from 'node:timers/promises'
import {
  normalizeBrowserViewport,
  type BrowserControlAction, type BrowserControlInput, type BrowserCursorStyle, type BrowserPageDialogView,
  type BrowserPageView, type BrowserStreamServerMessage, type BrowserStreamStats, type BrowserTabView, type BrowserViewport,
} from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import type { BrowserCdpEvent, BrowserCdpTransport } from './cdp-pipe.js'
import { copyBrowserSelectionText, readBrowserCursorStyle, sendBrowserPageInput } from './cdp-input.js'
import { assertBrowserControlPage } from './control-input.js'
import type { BrowserDiagnosticLogger } from './process.js'
import { encodeKeikoVideoFrame, type BrowserMedia, type MediaViewer } from './selkies-stream.js'

const MAX_TABS = 64
const DISCOVERY = { discover: true, filter: [{ type: 'page' }, { exclude: true }] }
const CURSOR_PROBE_DEBOUNCE_MS = 150
const CURSOR_PROBE_WHEEL_SUPPRESS_MS = 300
const WHEEL_DELTA_LIMIT = 10_000
const PAGE_ENABLE_TIMEOUT_MS = 15_000
const MAX_DRAG_POINTS = 8
// 排队和逐点等待应答共用约一帧的追赶预算，不取消在途命令，也不丢弃末点。
const DRAG_REPLAY_BUDGET_MS = 16

type PointerMove = Extract<BrowserControlAction, { kind: 'pointer' }> & { readonly phase: 'move' }

/** 同一控制连接、页面代际、按键和修饰键下连续排队的拖动，不跨越其他输入。 */
interface DragBatch {
  readonly points: PointerMove[]
  readonly queuedAt: number
  received: number
}

/** 从锚点之后删除一个绕行距离最短的中间点，保留终点、转弯和已送达的前缀。 */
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

/** 队尾只追加新收到的单点，积压时才压缩真实轨迹。 */
function mergeDrag(batch: DragBatch, next: DragBatch): DragBatch {
  batch.points.push(...next.points)
  batch.received += next.received
  if (batch.points.length > MAX_DRAG_POINTS) removeDragSample(batch.points, 0)
  return batch
}

/** 页面会话的运行时选项（初始 Wayland 视口尺寸、宿主平台与可选日志器）。 */
export interface BrowserPageSessionOptions {
  readonly viewport: BrowserViewport
  readonly hostPlatform?: NodeJS.Platform
  readonly logger?: BrowserDiagnosticLogger
}

interface AttachedPage {
  readonly tabId: string
  readonly sessionId: string
  mainFrameId?: string
}

interface CursorProbeTarget {
  readonly streamId: string
  readonly page: AttachedPage
  readonly x: number
  readonly y: number
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

function clampWheelDelta(value: number): number {
  return Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, value))
}

function pageUrl(value: unknown): string | undefined {
  if (value === 'about:blank') return value
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)) return undefined
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    return url.href
  } catch {
    return undefined
  }
}

/** 一个受管浏览器的共享标签、WebSockets 视频流与人工接管。调用方拥有进程和媒体的关闭顺序。 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  private readonly cdp: BrowserCdpTransport
  private readonly onChange: () => void
  private readonly hostPlatform: NodeJS.Platform
  private readonly logger?: BrowserDiagnosticLogger
  private mediaService?: BrowserMedia
  private readonly controlEventSinks = new Map<string, (message: BrowserStreamServerMessage) => void>()
  private readonly videoViewers = new Set<MediaViewer>()
  private readonly tabs = new Map<string, BrowserTabView>()
  private readonly pendingOpeners = new Map<string, string>()
  private attached?: AttachedPage
  private viewport: BrowserViewport
  private dialog: BrowserPageDialogView | null = null
  private loading = false
  private canGoBack = false
  private canGoForward = false
  private started = false
  private attachSequence = 0
  private followWork?: Promise<void>
  private epoch: number
  private lastCursor: BrowserCursorStyle = 'default'
  private suppressCursorUntil = -Infinity
  private pendingCursor?: CursorProbeTarget
  private cursorTimer?: ReturnType<typeof setTimeout>
  private cursorProbing = false
  private dragStats?: { streamId: string; received: number; reduced: number; maxQueueMs: number; maxDispatchMs: number }
  private unsubscribe?: () => void
  private closed = false
  private closeWork?: Promise<void>

  constructor(
    cdp: BrowserCdpTransport,
    onChange: () => void,
    options: BrowserPageSessionOptions,
    previous?: { pageEpoch: number; leaseEpoch: number },
  ) {
    this.epoch = (previous?.pageEpoch ?? 0) + 1
    this.cdp = cdp
    this.onChange = onChange
    this.hostPlatform = options.hostPlatform ?? process.platform
    this.logger = options.logger
    this.viewport = { width: options.viewport.width, height: options.viewport.height }
    this.access = new BrowserAccess(onChange, pending => this.cdp.settlePageInput(pending), previous?.leaseEpoch)
  }

  /** 进程就绪后、开放准入前绑定一次。生命周期由托管进程所有者管理。 */
  bindMedia(media: BrowserMedia): void {
    if (this.closed || this.started || this.mediaService) {
      throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    }
    this.mediaService = media
  }

  /** 只为正在展示的可用网页开放媒体信令，对话框仍经原控制通道处理。 */
  get media(): BrowserMedia | undefined {
    return this.videoAvailable && this.attached && !this.dialog ? this.mediaService : undefined
  }

  /** 媒体进程就绪且会话未关闭时允许开放画面与接管。 */
  get videoAvailable(): boolean {
    return !this.closed && this.mediaService !== undefined
  }

  /** 为已认证的画面 WebSocket 挂载视频订阅，自动附带当前权威页面代际并在打开网页对话框时静默画面。 */
  attachVideoStream(callbacks: {
    readonly onVideoFrame: (packet: Buffer, keyFrame: boolean) => void
    readonly onPadding?: (packet: Buffer) => void
    readonly onStats?: (stats: BrowserStreamStats) => void
    readonly onClose: () => void
  }): MediaViewer {
    const media = this.mediaService
    if (this.closed || !media) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    // attachViewer 不会在返回前同步触发 onClose（真实实现只在 socket 事件或异步失败后回调），
    // 故可直接用 const 绑定；若将来出现同步回调，这里会因暂时性死区抛错，需改回延迟绑定。
    const viewer = media.attachViewer({
      onFrame: frame => {
        if (this.closed || !this.attached || this.dialog) return
        callbacks.onVideoFrame(encodeKeikoVideoFrame(frame, this.epoch), frame.keyFrame)
      },
      onPadding: packet => {
        if (this.closed || !this.attached || this.dialog) return
        callbacks.onPadding?.(packet)
      },
      onStats: stats => {
        if (this.closed) return
        callbacks.onStats?.(stats)
      },
      onClose: () => {
        this.videoViewers.delete(viewer)
        callbacks.onClose()
      },
    })
    this.videoViewers.add(viewer)
    return {
      ackFrame: (frameId, heldMs) => viewer.ackFrame(frameId, heldMs),
      close: () => {
        this.videoViewers.delete(viewer)
        viewer.close()
      },
    }
  }

  /** 注册控制连接的下行文本事件回调（用于光标样式同步与主动复制回传）。 */
  registerControlEvents(streamId: string, send: (message: BrowserStreamServerMessage) => void): () => void {
    this.controlEventSinks.set(streamId, send)
    this.lastCursor = 'default'
    return () => {
      if (this.controlEventSinks.get(streamId) === send) this.controlEventSinks.delete(streamId)
      if (this.pendingCursor?.streamId === streamId) this.pendingCursor = undefined
      if (this.dragStats?.streamId === streamId) this.dragStats = undefined
    }
  }

  /** 发现并接入首个合适的网页目标，待通道准备好才开放租约和票据。 */
  async start(): Promise<void> {
    if (this.closed || this.unsubscribe) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    if (!this.videoAvailable) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    this.unsubscribe = this.cdp.subscribe(event => this.handleEvent(event))
    try {
      await this.cdp.send('Target.setDiscoverTargets', DISCOVERY)
      const { targetInfos } = await this.cdp.send<{ targetInfos: unknown[] }>('Target.getTargets', { filter: DISCOVERY.filter })
      for (const info of targetInfos) this.updateTab(info)
      const tabId = this.pickInitialTabId()
      if (tabId) await this.attach(tabId)
      else await this.openTab()
      if (this.closed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      this.started = true
      this.access.activate()
      this.onChange()
    } catch (error) {
      // 调用方回收或断开当前浏览器连接，避免重用不完整的启动状态。
      this.unsubscribe?.()
      this.unsubscribe = undefined
      throw error
    }
  }

  get page(): BrowserPageView {
    return {
      epoch: this.epoch, activeTabId: this.attached?.tabId ?? null, tabs: [...this.tabs.values()],
      viewport: this.attached && this.videoAvailable ? this.viewport : null, dialog: this.dialog,
      loading: this.loading, canGoBack: this.canGoBack, canGoForward: this.canGoForward,
    }
  }

  /**
   * 只向当前页面发送已通过解析的动作。
   * - 悬停只保留最新坐标，按住移动按相邻小批次保序投递；
   * - 连续 wheel 在队尾累加 deltaX/deltaY 合并；
   * - 页面代际与租约在出队时校验，对话框拥有独立的回复位置。
   */
  async control(streamId: string, input: BrowserControlInput): Promise<void> {
    const action = input.action
    if (action.kind === 'pointer' && action.phase === 'move') {
      const move: PointerMove = { ...action, phase: 'move' }
      const key = `move:${input.pageEpoch}:${action.buttons}:${action.modifiers}`
      if (move.buttons !== 0) {
        return this.access.dispatchCoalesced<DragBatch>(streamId, {
          key,
          payload: { points: [move], queuedAt: performance.now(), received: 1 },
          merge: mergeDrag,
          run: batch => this.dispatchDrag(streamId, input.pageEpoch, batch),
        })
      }
      await this.access.dispatchCoalesced<PointerMove>(streamId, {
        key,
        droppable: true,
        payload: move,
        merge: (_previous, next) => next,
        run: async latest => {
          assertBrowserControlPage({ pageEpoch: input.pageEpoch, action: latest }, this.page)
          const page = this.attached
          if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
          await sendBrowserPageInput(this.cdp, page.sessionId, latest)
          if (!this.dialog) this.scheduleCursorProbe(streamId, page, latest.x, latest.y)
        },
      })
      return
    }
    if (action.kind === 'wheel') {
      // 滚轮滚动期间抑制光标探测，避免 Runtime.evaluate(getComputedStyle) 阻塞渲染主线程。
      this.suppressCursorUntil = performance.now() + CURSOR_PROBE_WHEEL_SUPPRESS_MS
      this.clearCursorProbe()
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
          const page = this.attached
          if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
          await sendBrowserPageInput(this.cdp, page.sessionId, merged.action)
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
          this.clearCursorProbe()
          this.advanceEpoch()
        },
      })
      return
    }

    const execute = async () => {
      assertBrowserControlPage(input, this.page)
      if (action.kind === 'new-tab') return this.openTab()
      if (action.kind === 'activate-tab') return this.attach(action.tabId)
      if (action.kind === 'close-tab') return this.closeTab(action.tabId)
      const page = this.attached
      if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
      if (action.kind === 'copy') {
        const text = await copyBrowserSelectionText(this.cdp, page.sessionId, this.hostPlatform)
        if (text && !this.closed && this.attached === page) {
          this.emitControlEvent(streamId, { type: 'clipboard', text })
        }
        return
      }
      if (action.kind === 'navigate') {
        this.invalidatePage()
        const result = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url: action.url }, page.sessionId)
        if (result.errorText) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
        return
      }
      if (action.kind === 'go-back') return this.navigateHistory(-1)
      if (action.kind === 'go-forward') return this.navigateHistory(1)
      if (action.kind === 'reload') {
        this.loading = true
        this.invalidatePage()
        try {
          await this.cdp.send('Page.reload', {}, page.sessionId)
        } catch (error) {
          if (this.attached === page && this.loading) {
            this.loading = false
            this.onChange()
          }
          throw error
        }
        return
      }
      if (action.kind === 'stop-loading') {
        await this.cdp.send('Page.stopLoading', undefined, page.sessionId)
        if (this.attached === page && this.loading) {
          this.loading = false
          this.onChange()
        }
        return
      }
      if (action.kind === 'pointer' && action.phase === 'down') {
        this.clearCursorProbe()
        this.dragStats = undefined
      }
      await sendBrowserPageInput(this.cdp, page.sessionId, action)
      if (action.kind === 'pointer' && action.phase === 'up' && this.dragStats?.streamId === streamId) {
        const { received, reduced, maxQueueMs, maxDispatchMs } = this.dragStats
        this.dragStats = undefined
        this.logger?.log('debug', 'ManagedBrowser', '托管浏览器拖动输入统计', { received, reduced, maxQueueMs, maxDispatchMs })
      }
    }
    if (action.kind === 'dialog') {
      await this.access.respondToDialog(streamId, execute)
    } else {
      const release = action.kind === 'pointer' && action.phase === 'up'
      await this.access.dispatch(streamId, execute, release ? 'pointer-up' : 'normal')
    }
  }

  /** 逐点等待 Chrome 应答，避免同批 mouseMoved 被再次合并；只精简未投递的尾段，松键仍排在末点之后。 */
  private async dispatchDrag(streamId: string, pageEpoch: number, batch: DragBatch): Promise<void> {
    const page = this.attached
    if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
    const view = this.page
    for (const action of batch.points) assertBrowserControlPage({ pageEpoch, action }, view)
    const started = performance.now()
    // 已在前一条输入后等满一帧时，直接送本批末点，避免再为过时的首点多等一次 CDP 往返。
    if (started - batch.queuedAt >= DRAG_REPLAY_BUDGET_MS) batch.points.splice(0, batch.points.length - 1)
    for (let i = 0; i < batch.points.length; i++) {
      if (i > 0) {
        this.access.requireWriter(streamId)
        if (this.epoch !== pageEpoch || this.attached !== page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
        // 根据本批已完成的 CDP 往返估算还能投递多少点，不用固定 sleep 拖慢快速页面。
        const now = performance.now()
        const perPointMs = Math.max(1, (now - started) / i)
        const remainingMs = DRAG_REPLAY_BUDGET_MS - (now - batch.queuedAt)
        const capacity = Math.max(1, Math.floor(remainingMs / perPointMs))
        while (batch.points.length - i > capacity) removeDragSample(batch.points, i - 1)
      }
      await sendBrowserPageInput(this.cdp, page.sessionId, batch.points[i]!)
    }
    if (!this.logger || this.epoch !== pageEpoch) return
    if (this.dragStats?.streamId !== streamId) {
      this.dragStats = { streamId, received: 0, reduced: 0, maxQueueMs: 0, maxDispatchMs: 0 }
    }
    const stats = this.dragStats
    stats.received += batch.received
    stats.reduced += batch.received - batch.points.length
    stats.maxQueueMs = Math.max(stats.maxQueueMs, Math.round(started - batch.queuedAt))
    stats.maxDispatchMs = Math.max(stats.maxDispatchMs, Math.round(performance.now() - started))
  }

  /** 撤销授权并结算已有输入，解绑当前页面的 CDP 会话。 */
  close(): Promise<void> {
    this.closed = true
    this.clearCursorProbe()
    this.controlEventSinks.clear()
    for (const viewer of [...this.videoViewers]) viewer.close()
    this.videoViewers.clear()
    return this.closeWork ??= this.access.deactivate().finally(async () => {
      const activeSessionId = this.attached?.sessionId
      this.attached = undefined
      this.unsubscribe?.()
      if (activeSessionId && !this.cdp.signal.aborted) {
        const deadline = new AbortController()
        try {
          await Promise.race([
            this.detach(activeSessionId),
            sleep(800, undefined, { signal: deadline.signal }).catch(() => undefined),
          ])
        } finally {
          deadline.abort()
        }
      }
    })
  }

  private emitControlEvent(streamId: string, message: BrowserStreamServerMessage): void {
    const send = this.controlEventSinks.get(streamId)
    if (!send) return
    try { send(message) } catch { /* 下行事件发送失败不打断页面会话。 */ }
  }

  private clearCursorProbe(): void {
    clearTimeout(this.cursorTimer)
    this.cursorTimer = undefined
    this.pendingCursor = undefined
  }

  private takePendingCursor(): CursorProbeTarget | undefined {
    const target = this.pendingCursor
    this.pendingCursor = undefined
    return target
  }

  private scheduleCursorProbe(streamId: string, page: AttachedPage, x: number, y: number): void {
    if (this.closed || this.loading || !this.controlEventSinks.has(streamId)) return
    this.pendingCursor = { streamId, page, x, y }
    clearTimeout(this.cursorTimer)
    this.cursorTimer = undefined
    if (this.cursorProbing) return
    const wait = Math.max(CURSOR_PROBE_DEBOUNCE_MS, this.suppressCursorUntil - performance.now())
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = undefined
      void this.runCursorProbe()
    }, Math.ceil(wait))
    this.cursorTimer.unref()
  }

  private async runCursorProbe(): Promise<void> {
    if (this.closed || this.cursorProbing) return
    const target = this.takePendingCursor()
    if (!target || this.dialog || this.attached !== target.page || !this.controlEventSinks.has(target.streamId)) return
    this.cursorProbing = true
    try {
      const cursor = await readBrowserCursorStyle(this.cdp, target.page.sessionId, target.x, target.y)
      if (cursor && cursor !== this.lastCursor && !this.closed && !this.dialog && this.attached === target.page) {
        this.lastCursor = cursor
        this.emitControlEvent(target.streamId, { type: 'cursor', cursor })
      }
    } finally {
      this.cursorProbing = false
      const next = this.takePendingCursor()
      if (next && !this.closed) {
        this.scheduleCursorProbe(next.streamId, next.page, next.x, next.y)
      }
    }
  }

  /** 保留用于切页/对话框变更时通知状态订阅者，画面帧推送会在回调内按当前页面状态实时门控。 */
  private syncMedia(): void {
    // WebSocket 单通道下无需断开媒体连接，打开对话框时自动停止发送画面帧。
  }

  private pickInitialTabId(): string | undefined {
    let fallbackBlank: string | undefined
    for (const tab of this.tabs.values()) {
      if (tab.url !== 'about:blank') return tab.id
      fallbackBlank ??= tab.id
    }
    return fallbackBlank
  }

  private async openTab(): Promise<void> {
    if (this.tabs.size >= MAX_TABS) throw new BrowserAccessError('BROWSER_BUSY')
    const { targetId } = await this.cdp.send<{ targetId: unknown }>('Target.createTarget', { url: 'about:blank' })
    if (!identifier(targetId)) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    if (!this.tabs.has(targetId)) this.tabs.set(targetId, { id: targetId, title: '', url: 'about:blank' })
    await this.attach(targetId)
  }

  private async closeTab(tabId: string): Promise<void> {
    this.assertTab(tabId)
    const ids = [...this.tabs.keys()]
    const isActive = this.attached?.tabId === tabId
    if (isActive) {
      const index = ids.indexOf(tabId)
      const neighborId = ids[index + 1] ?? ids[index - 1]
      if (neighborId) {
        // 先切换至相邻标签，再关闭原标签，避免画面出现无活跃页空窗。
        await this.attach(neighborId)
      } else {
        // 关闭最后一个标签前先补一个空白页，保持浏览器窗口存活。
        await this.openTab()
      }
    }
    const result = await this.cdp.send<{ success?: boolean }>('Target.closeTarget', { targetId: tabId }).catch(() => undefined)
    if (result?.success !== false) this.removeTab(tabId)
  }

  private async navigateHistory(delta: -1 | 1): Promise<void> {
    const page = this.attached
    if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
    const result = await this.cdp.send<{ currentIndex?: unknown; entries?: unknown }>('Page.getNavigationHistory', undefined, page.sessionId)
    if (this.closed || this.attached !== page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
    const { currentIndex, entries } = result
    if (typeof currentIndex !== 'number' || !Number.isInteger(currentIndex) || !Array.isArray(entries)) return
    const target = object(entries[currentIndex + delta])
    if (!target || typeof target.id !== 'number' || !pageUrl(target.url)) {
      this.updateHistoryFlags(currentIndex, entries)
      return
    }
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: target.id }, page.sessionId)
    if (this.closed || this.attached !== page) return
    void this.syncNavigationHistory(page)
  }

  /**
   * 附加至目标标签页并启用 Page 域事件；高负载页面 `Page.enable` 给予更宽裕超时。
   * 若附加失败且调试管道仍健康、原标签页仍存在且未被更新切换抢占，则自动回退至原标签页避免画面空窗。
   */
  private async attach(tabId: string, allowRollback = true): Promise<void> {
    this.assertTab(tabId)
    const old = this.attached
    if (old?.tabId === tabId) return
    const sequence = ++this.attachSequence
    const isCurrentAttempt = () => !this.closed && this.attachSequence === sequence
    this.attached = undefined
    this.loading = false
    this.canGoBack = false
    this.canGoForward = false
    this.invalidatePage()
    if (old) await this.detach(old.sessionId)
    if (!isCurrentAttempt()) return
    let sessionId: unknown
    try {
      this.assertTab(tabId)
      const attached = await this.cdp.send<{ sessionId: unknown }>('Target.attachToTarget', { targetId: tabId, flatten: true })
      sessionId = attached.sessionId
      if (!identifier(sessionId)) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      if (!isCurrentAttempt()) {
        await this.detach(sessionId)
        return
      }
      this.assertTab(tabId)
      await this.cdp.send('Target.activateTarget', { targetId: tabId })
      await this.cdp.send('Page.enable', undefined, sessionId, { timeoutMs: PAGE_ENABLE_TIMEOUT_MS })
      if (!isCurrentAttempt()) {
        await this.detach(sessionId)
        return
      }
      this.assertTab(tabId)
      const page: AttachedPage = { tabId, sessionId }
      this.attached = page
      await this.syncAttachedPageMetadata(page)
      if (!isCurrentAttempt() || this.attached !== page) {
        await this.detach(sessionId)
        return
      }
      this.onChange()
      this.syncMedia()
    } catch (error) {
      if (identifier(sessionId)) {
        if (this.attached?.sessionId === sessionId) {
          this.attached = undefined
          this.loading = false
          this.canGoBack = false
          this.canGoForward = false
          this.invalidatePage()
        }
        await this.detach(sessionId)
      }
      if (allowRollback && old && isCurrentAttempt() && !this.cdp.signal.aborted && this.tabs.has(old.tabId)) {
        this.logger?.log('warn', 'ManagedBrowser', '托管浏览器标签页附加失败，正在回退至原标签页', {
          error: error instanceof Error ? error.message : String(error),
        })
        await this.attach(old.tabId, false).catch(() => undefined)
      }
      throw error
    }
  }

  /** 附加后同步主框架 ID 与历史栈能力；测试桩、繁忙页面或早期空白页超时时静默回退，不熔断调试管道。 */
  private async syncAttachedPageMetadata(page: AttachedPage): Promise<void> {
    const [tree, history] = await Promise.all([
      this.cdp.send<{ frameTree?: unknown }>('Page.getFrameTree', undefined, page.sessionId, { timeoutMs: 3000, softTimeout: true }).catch(() => undefined),
      this.cdp.send<{ currentIndex?: unknown; entries?: unknown }>('Page.getNavigationHistory', undefined, page.sessionId, { timeoutMs: 3000, softTimeout: true }).catch(() => undefined),
    ])
    if (this.closed || this.attached !== page) return
    const frame = object(object(tree?.frameTree)?.frame)
    if (typeof frame?.id === 'string') page.mainFrameId = frame.id
    this.applyHistoryFlags(history?.currentIndex, history?.entries)
  }

  private async syncNavigationHistory(page: AttachedPage): Promise<void> {
    const history = await this.cdp.send<{ currentIndex?: unknown; entries?: unknown }>(
      'Page.getNavigationHistory', undefined, page.sessionId, { timeoutMs: 3000, softTimeout: true },
    ).catch(() => undefined)
    if (this.closed || this.attached !== page || !history) return
    this.updateHistoryFlags(history.currentIndex, history.entries)
  }

  private applyHistoryFlags(currentIndex: unknown, entries: unknown): boolean {
    if (typeof currentIndex !== 'number' || !Number.isInteger(currentIndex) || !Array.isArray(entries)) return false
    const back = currentIndex > 0 ? object(entries[currentIndex - 1]) : undefined
    const forward = currentIndex >= 0 && currentIndex + 1 < entries.length ? object(entries[currentIndex + 1]) : undefined
    const canGoBack = Boolean(back && typeof back.id === 'number' && pageUrl(back.url))
    const canGoForward = Boolean(forward && typeof forward.id === 'number' && pageUrl(forward.url))
    if (canGoBack === this.canGoBack && canGoForward === this.canGoForward) return false
    this.canGoBack = canGoBack
    this.canGoForward = canGoForward
    return true
  }

  private updateHistoryFlags(currentIndex: unknown, entries: unknown): void {
    if (this.applyHistoryFlags(currentIndex, entries)) this.onChange()
  }

  private followOpenedTab(tabId: string): void {
    this.followWork = (this.followWork ?? Promise.resolve()).then(async () => {
      if (this.closed || !this.tabs.has(tabId) || this.attached?.tabId === tabId || this.dialog) return
      await this.attach(tabId)
    }).catch(() => undefined)
  }

  private assertTab(tabId: string): void {
    if (this.closed || !this.tabs.has(tabId)) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
  }

  private async detach(sessionId: string): Promise<void> {
    // 目标先关闭时 Chrome 可以拒绝解绑命令。
    await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
  }

  private updateTab(value: unknown, allowFollow = false): void {
    const info = object(value)
    if (!info || info.type !== 'page' || !identifier(info.targetId)) return
    const id = info.targetId
    const url = pageUrl(info.url)
    if (!url) {
      this.removeTab(id)
      return
    }
    const previous = this.tabs.get(id)
    if (!previous && this.tabs.size >= MAX_TABS) return
    const title = typeof info.title === 'string' ? info.title.slice(0, 512) : ''
    if (title === previous?.title && url === previous.url) return
    this.tabs.set(id, { id, title, url })
    if (id === this.attached?.tabId && previous?.url !== url) {
      this.invalidatePage()
      return
    }
    this.onChange()
    if (allowFollow && this.started && !previous && this.attached && !this.dialog) {
      const openerId = identifier(info.openerId) ? info.openerId : this.pendingOpeners.get(id)
      if (openerId === this.attached.tabId) {
        this.pendingOpeners.delete(id)
        this.followOpenedTab(id)
      }
    }
  }

  private removeTab(id: string): void {
    if (!this.tabs.delete(id)) return
    if (id === this.attached?.tabId) {
      const { sessionId } = this.attached
      this.attached = undefined
      this.loading = false
      this.canGoBack = false
      this.canGoForward = false
      this.invalidatePage()
      void this.detach(sessionId)
    } else {
      this.onChange()
    }
  }

  private invalidatePage(): void {
    this.dialog = null
    this.lastCursor = 'default'
    this.clearCursorProbe()
    this.advanceEpoch()
  }

  private advanceEpoch(): void {
    this.dragStats = undefined
    this.epoch++
    this.syncMedia()
    this.onChange()
  }

  private handleEvent(event: BrowserCdpEvent): void {
    if (this.closed) return
    const { method, params, sessionId } = event
    if (method === 'Target.targetCreated') {
      const info = object(params?.targetInfo)
      if (info && info.type === 'page' && identifier(info.targetId) && identifier(info.openerId)) {
        if (this.pendingOpeners.size >= MAX_TABS * 2) {
          const oldest = this.pendingOpeners.keys().next().value
          if (oldest !== undefined) this.pendingOpeners.delete(oldest)
        }
        this.pendingOpeners.set(info.targetId, info.openerId)
      }
      this.updateTab(info, true)
      return
    }
    if (method === 'Target.targetInfoChanged') {
      this.updateTab(params?.targetInfo, true)
      return
    }
    if (method === 'Target.targetDestroyed' && identifier(params?.targetId)) {
      this.pendingOpeners.delete(params.targetId)
      this.removeTab(params.targetId)
      return
    }
    if (method === 'Target.detachedFromTarget' && this.attached && params?.sessionId === this.attached.sessionId) {
      this.attached = undefined
      this.loading = false
      this.canGoBack = false
      this.canGoForward = false
      this.invalidatePage()
      return
    }
    if (!this.attached || this.attached.sessionId !== sessionId) return
    if (method === 'Page.frameStartedLoading') {
      const frameId = params?.frameId
      if (typeof frameId === 'string' && (!this.attached.mainFrameId || frameId === this.attached.mainFrameId) && !this.loading) {
        this.loading = true
        this.onChange()
      }
    }
    if (method === 'Page.frameStoppedLoading') {
      const frameId = params?.frameId
      if (typeof frameId === 'string' && (!this.attached.mainFrameId || frameId === this.attached.mainFrameId)) {
        if (this.loading) {
          this.loading = false
          this.onChange()
        }
        void this.syncNavigationHistory(this.attached)
      }
    }
    if (method === 'Page.frameNavigated') {
      const frame = object(params?.frame)
      if (frame && frame.parentId === undefined) {
        if (typeof frame.id === 'string') this.attached.mainFrameId = frame.id
        const nextUrl = pageUrl(frame.url)
        if (nextUrl) {
          const currentTab = this.tabs.get(this.attached.tabId)
          if (currentTab && currentTab.url !== nextUrl) {
            this.tabs.set(currentTab.id, { ...currentTab, url: nextUrl })
          }
          this.invalidatePage()
          void this.syncNavigationHistory(this.attached)
        } else {
          this.removeTab(this.attached.tabId)
        }
      }
    }
    if (method === 'Page.navigatedWithinDocument') {
      const frameId = params?.frameId
      if (typeof frameId === 'string' && (!this.attached.mainFrameId || frameId === this.attached.mainFrameId)) {
        const nextUrl = pageUrl(params?.url)
        if (nextUrl) {
          const currentTab = this.tabs.get(this.attached.tabId)
          if (currentTab && currentTab.url !== nextUrl) {
            this.tabs.set(currentTab.id, { ...currentTab, url: nextUrl })
            this.onChange()
          }
          void this.syncNavigationHistory(this.attached)
        }
      }
    }
    if (method === 'Page.javascriptDialogOpening') this.openDialog(params)
    if (method === 'Page.javascriptDialogClosed' && this.attached && this.dialog) {
      this.dialog = null
      this.advanceEpoch()
    }
  }

  private openDialog(params: BrowserCdpEvent['params']): void {
    if (!params) return
    const type = params.type
    if (type !== 'alert' && type !== 'confirm' && type !== 'prompt' && type !== 'beforeunload') return
    this.dialog = {
      type, message: typeof params.message === 'string' ? params.message.slice(0, 4096) : '',
      ...(type === 'prompt' && typeof params.defaultPrompt === 'string' ? { defaultPrompt: params.defaultPrompt.slice(0, 4096) } : {}),
    }
    this.clearCursorProbe()
    this.advanceEpoch()
  }
}
