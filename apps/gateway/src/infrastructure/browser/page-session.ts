import { setTimeout as sleep } from 'node:timers/promises'
import type {
  BrowserControlAction, BrowserControlInput, BrowserCursorStyle, BrowserPageDialogView,
  BrowserPageView, BrowserStreamServerMessage, BrowserTabView, BrowserViewport,
} from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import type { BrowserCdpEvent, BrowserCdpTransport } from './cdp-pipe.js'
import { copyBrowserSelectionText, readBrowserCursorStyle, sendBrowserPageInput } from './cdp-input.js'
import { assertBrowserControlPage } from './control-input.js'
import { BrowserFrames } from './frames.js'
import type { BrowserDiagnosticLogger } from './process.js'
import {
  LinuxXvfbVideoCapture, type BrowserVideoCapture, type BrowserVideoSource, type ParsedH264AccessUnit,
} from './video-stream.js'
import type { BrowserMedia } from './selkies-signaling.js'

const MAX_TABS = 64
const DISCOVERY = { discover: true, filter: [{ type: 'page' }, { exclude: true }] }
const CURSOR_PROBE_DEBOUNCE_MS = 150
const CURSOR_PROBE_WHEEL_SUPPRESS_MS = 300
const WHEEL_DELTA_LIMIT = 10_000

/** 页面会话的可选运行时能力注入（Linux 私有 Xvfb 视频源、日志器与宿主平台）。 */
export interface BrowserPageSessionOptions {
  readonly videoSource?: BrowserVideoSource
  readonly mediaDisplay?: BrowserViewport
  readonly createVideoCapture?: (
    source: BrowserVideoSource,
    onFrame: (unit: ParsedH264AccessUnit) => void,
    onFailure: () => void,
  ) => BrowserVideoCapture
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

/** 一个受管浏览器的共享标签、H.264 画面与人工接管。调用方拥有进程的关闭顺序。 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  readonly frames: BrowserFrames
  private readonly cdp: BrowserCdpTransport
  private readonly onChange: () => void
  private readonly hostPlatform: NodeJS.Platform
  private readonly videoCapture?: BrowserVideoCapture
  private mediaService?: BrowserMedia
  private readonly controlEventSinks = new Map<string, (message: BrowserStreamServerMessage) => void>()
  private readonly tabs = new Map<string, BrowserTabView>()
  private readonly pendingOpeners = new Map<string, string>()
  private attached?: AttachedPage
  private readonly viewport: BrowserViewport | null
  private dialog: BrowserPageDialogView | null = null
  private loading = false
  private canGoBack = false
  private canGoForward = false
  private started = false
  private attachSequence = 0
  private followWork?: Promise<void>
  private epoch: number
  private videoSequence = 0
  private videoSynced = false
  private videoFailed = false
  private lastCursor: BrowserCursorStyle = 'default'
  private suppressCursorUntil = -Infinity
  private pendingCursor?: CursorProbeTarget
  private cursorTimer?: ReturnType<typeof setTimeout>
  private cursorProbing = false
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
    const { videoSource } = options
    const display = options.mediaDisplay ?? videoSource
    this.viewport = display ? { width: display.width, height: display.height } : null
    this.frames = new BrowserFrames(() => this.syncVideoCapture())
    if (videoSource) {
      const factory = options.createVideoCapture
        ?? ((source, onFrame, onFail) => new LinuxXvfbVideoCapture(source, onFrame, onFail, options.logger))
      this.videoCapture = factory(videoSource, unit => this.publishVideoFrame(unit), () => this.handleVideoCaptureFailure())
    }
    this.access = new BrowserAccess(onChange, pending => this.cdp.settlePageInput(pending), previous?.leaseEpoch)
    this.frames.setPage(this.epoch)
  }

  /** 进程就绪后、开放准入前绑定一次。生命周期由托管进程所有者管理。 */
  bindMedia(media: BrowserMedia): void {
    if (this.closed || this.started || this.videoCapture || this.mediaService || !this.viewport) {
      throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    }
    this.mediaService = media
  }

  /** 只为正在展示的可用网页开放媒体信令，对话框仍经原控制通道处理。 */
  get media(): BrowserMedia | undefined {
    return this.videoAvailable && this.attached && !this.dialog ? this.mediaService : undefined
  }

  get usesWebRtc(): boolean { return this.mediaService !== undefined }

  /** 采集进程失败后由用户重启托管浏览器，避免向无画面的会话发放新票据。 */
  get videoAvailable(): boolean {
    return !this.closed && (this.videoCapture !== undefined || this.usesWebRtc) && !this.videoFailed
  }

  /** 注册控制连接的下行文本事件回调（用于光标样式同步与主动复制回传）。 */
  registerControlEvents(streamId: string, send: (message: BrowserStreamServerMessage) => void): () => void {
    this.controlEventSinks.set(streamId, send)
    this.lastCursor = 'default'
    return () => {
      if (this.controlEventSinks.get(streamId) === send) this.controlEventSinks.delete(streamId)
      if (this.pendingCursor?.streamId === streamId) this.pendingCursor = undefined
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
      this.videoCapture?.close()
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
   * - 连续 pointer(move) 在队尾覆盖合并并允许满载淘汰；
   * - 连续 wheel 在队尾累加 deltaX/deltaY 合并；
   * - 页面代际与租约在出队时校验，对话框拥有独立的回复位置。
   */
  async control(streamId: string, input: BrowserControlInput): Promise<void> {
    const action = input.action
    if (action.kind === 'pointer' && action.phase === 'move') {
      type MoveInput = {
        readonly pageEpoch: number
        readonly action: Extract<BrowserControlAction, { kind: 'pointer' }> & { readonly phase: 'move' }
      }
      const moveInput: MoveInput = { pageEpoch: input.pageEpoch, action: { ...action, phase: 'move' } }
      await this.access.dispatchCoalesced<MoveInput>(streamId, {
        key: `move:${input.pageEpoch}:${action.buttons}:${action.modifiers}`,
        droppable: true,
        payload: moveInput,
        merge: (_previous, next) => next,
        run: async latest => {
          assertBrowserControlPage(latest, this.page)
          const page = this.attached
          if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
          await sendBrowserPageInput(this.cdp, page.sessionId, latest.action)
          if (latest.action.buttons === 0 && !this.dialog) {
            this.scheduleCursorProbe(streamId, page, latest.action.x, latest.action.y)
          }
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
      await sendBrowserPageInput(this.cdp, page.sessionId, action)
    }
    if (action.kind === 'dialog') {
      await this.access.respondToDialog(streamId, execute)
    } else {
      await this.access.dispatch(streamId, execute)
    }
  }

  /** 停止采集，撤销授权并结算已有输入，清空画面缓存并解绑当前页面的 CDP 会话。 */
  close(): Promise<void> {
    this.closed = true
    this.clearCursorProbe()
    this.controlEventSinks.clear()
    this.videoCapture?.close()
    return this.closeWork ??= this.access.deactivate().finally(async () => {
      const activeSessionId = this.attached?.sessionId
      this.attached = undefined
      this.unsubscribe?.()
      this.frames.close()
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

  /** 有订阅者和活跃页面时才采集，网页对话框由工作台独立展示。 */
  private syncVideoCapture(): void {
    if (this.closed || this.videoFailed) return
    if (this.usesWebRtc && !this.media) this.access.suspendMedia()
    this.videoCapture?.setActive(this.frames.hasSubscribers && !this.dialog && this.attached !== undefined)
  }

  private handleVideoCaptureFailure(): void {
    if (this.closed || this.videoFailed) return
    this.videoFailed = true
    this.videoCapture?.close()
    this.frames.close()
    this.onChange()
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

  private async attach(tabId: string): Promise<void> {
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
    this.assertTab(tabId)
    const { sessionId } = await this.cdp.send<{ sessionId: unknown }>('Target.attachToTarget', { targetId: tabId, flatten: true })
    if (!identifier(sessionId)) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    try {
      if (!isCurrentAttempt()) {
        await this.detach(sessionId)
        return
      }
      this.assertTab(tabId)
      await this.cdp.send('Target.activateTarget', { targetId: tabId })
      await this.cdp.send('Page.enable', undefined, sessionId)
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
      this.syncVideoCapture()
    } catch (error) {
      if (this.attached?.sessionId === sessionId) {
        this.attached = undefined
        this.loading = false
        this.canGoBack = false
        this.canGoForward = false
        this.invalidatePage()
      }
      await this.detach(sessionId)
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
    const preserveVideo = this.videoSynced && !this.dialog && this.attached !== undefined
    if (!preserveVideo) this.videoSynced = false
    this.frames.setPage(++this.epoch, preserveVideo ? { preserveVideo: true } : undefined)
    this.syncVideoCapture()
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

  private publishVideoFrame(unit: ParsedH264AccessUnit): void {
    if (this.closed || this.videoFailed || !this.viewport) return
    // 序号跨页面持续递增，让客户端能识别对话框或换页期间断开的参考帧链。
    const sequence = ++this.videoSequence
    if (this.dialog || !this.attached) {
      this.videoSynced = false
      return
    }
    if (!this.videoSynced && !unit.keyFrame) return
    this.videoSynced = this.frames.publishVideo({ pageEpoch: this.epoch, sequence, ...this.viewport }, unit.data, unit.keyFrame)
  }
}
