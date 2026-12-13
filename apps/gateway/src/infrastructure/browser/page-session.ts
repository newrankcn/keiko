import { setTimeout as sleep } from 'node:timers/promises'
import type {
  BrowserControlAction, BrowserControlInput, BrowserCursorStyle, BrowserPageDialogView,
  BrowserPageView, BrowserStreamCodec, BrowserStreamServerMessage, BrowserTabView, BrowserViewport,
} from '@keiko/protocol/gateway'
import { BROWSER_FRAME_MAX_JPEG_BYTES } from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import type { BrowserCdpEvent, BrowserCdpTransport } from './cdp-pipe.js'
import { copyBrowserSelectionText, readBrowserCursorStyle, sendBrowserPageInput } from './cdp-input.js'
import { assertBrowserControlPage } from './control-input.js'
import { BrowserFrames, type BrowserFrameSubscriberCounts } from './frames.js'
import type { BrowserDiagnosticLogger } from './process.js'
import {
  LinuxXvfbVideoCapture, type BrowserVideoCapture, type BrowserVideoSource, type ParsedH264AccessUnit,
} from './video-stream.js'

const MAX_TABS = 64
const MAX_FRAME_BASE64_LENGTH = Math.ceil(BROWSER_FRAME_MAX_JPEG_BYTES / 3) * 4
const DISCOVERY = { discover: true, filter: [{ type: 'page' }, { exclude: true }] }
// 降低默认 JPEG 质量以减小低带宽兜底通道单帧体积，兼顾文字可读性与交互帧率。
const CAPTURE = { format: 'jpeg', quality: 52, maxWidth: 1280, maxHeight: 800 }
const CURSOR_PROBE_DEBOUNCE_MS = 150
const CURSOR_PROBE_WHEEL_SUPPRESS_MS = 300
const WHEEL_DELTA_LIMIT = 10_000

/** 页面会话的可选运行时能力注入（Linux 私有 Xvfb 视频源、日志器与宿主平台）。 */
export interface BrowserPageSessionOptions {
  readonly videoSource?: BrowserVideoSource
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
  screencastActive: boolean
  captureRefresh?: Promise<void>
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

/** 一个受管浏览器的共享标签、双轨画面与人工接管。调用方拥有进程的关闭顺序。 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  readonly frames: BrowserFrames
  private readonly cdp: BrowserCdpTransport
  private readonly onChange: () => void
  private readonly onFailure: () => void
  private readonly hostPlatform: NodeJS.Platform
  private readonly videoSource?: BrowserVideoSource
  private readonly videoCapture?: BrowserVideoCapture
  private readonly controlEventSinks = new Map<string, (message: BrowserStreamServerMessage) => void>()
  private readonly tabs = new Map<string, BrowserTabView>()
  private readonly pendingOpeners = new Map<string, string>()
  private attached?: AttachedPage
  private viewport: BrowserViewport | null = null
  private dialog: BrowserPageDialogView | null = null
  private loading = false
  private canGoBack = false
  private canGoForward = false
  private started = false
  private attachSequence = 0
  private followWork?: Promise<void>
  private epoch: number
  private sequence = 0
  private videoSequence = 0
  private videoSynced = false
  private lastFrameTime = -Infinity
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
    onFailure: () => void,
    previous?: { pageEpoch: number; leaseEpoch: number },
    options?: BrowserPageSessionOptions,
  ) {
    this.epoch = (previous?.pageEpoch ?? 0) + 1
    this.cdp = cdp
    this.onChange = onChange
    this.onFailure = onFailure
    this.hostPlatform = options?.hostPlatform ?? process.platform
    this.videoSource = options?.videoSource
    this.frames = new BrowserFrames(counts => this.syncCaptureSources(counts))
    if (this.videoSource) {
      const factory = options?.createVideoCapture
        ?? ((source, onFrame, onFail) => new LinuxXvfbVideoCapture(source, onFrame, onFail, options?.logger))
      this.videoCapture = factory(
        this.videoSource,
        unit => this.publishVideoFrame(unit),
        () => this.handleVideoCaptureFailure(),
      )
    }
    this.access = new BrowserAccess(() => {
      this.frames.setControlling(this.access.owner.kind === 'user')
      this.onChange()
    }, pending => this.cdp.settlePageInput(pending), previous?.leaseEpoch)
    this.frames.setPage(this.epoch)
  }

  /** 判断当前页面会话是否可向客户端提供指定画面编码。 */
  supportsCodec(codec: BrowserStreamCodec): boolean {
    if (codec === 'jpeg') return true
    return codec === 'h264' && this.videoSource !== undefined && !this.videoFailed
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
      viewport: this.viewport, dialog: this.dialog,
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

  /** 先撤销授权并结算已有输入，尽力解绑活跃页面会话以停止远端取帧，随后清空画面缓存与编码进程。 */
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

  private syncCaptureSources(counts: BrowserFrameSubscriberCounts): void {
    if (this.closed) return
    const videoActive = counts.h264 > 0 && !this.dialog && this.attached !== undefined && !this.videoFailed
    this.videoCapture?.setActive(videoActive)
    if (this.videoSource && this.attached) {
      const shouldScreencast = counts.jpeg > 0
      if (shouldScreencast !== this.attached.screencastActive) {
        this.toggleScreencast(this.attached, shouldScreencast)
      }
    }
  }

  private toggleScreencast(page: AttachedPage, enable: boolean): void {
    const isCurrent = () => !this.closed && this.attached === page
    page.captureRefresh = (page.captureRefresh ?? Promise.resolve()).then(async () => {
      if (!isCurrent() || page.screencastActive === enable) return
      if (enable) {
        await this.cdp.send('Page.startScreencast', CAPTURE, page.sessionId)
        if (isCurrent()) page.screencastActive = true
      } else {
        await this.cdp.send('Page.stopScreencast', undefined, page.sessionId).catch(() => undefined)
        if (isCurrent()) page.screencastActive = false
      }
    }).catch(() => {
      if (isCurrent()) this.onFailure()
    })
  }

  private handleVideoCaptureFailure(): void {
    if (this.closed || this.videoFailed) return
    this.videoFailed = true
    this.videoSynced = false
    this.videoCapture?.close()
    // 仅断开 H.264 订阅连接促使其自动降级重连为 JPEG，不终止受管浏览器进程。
    this.frames.disconnectCodec('h264')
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
    this.lastFrameTime = -Infinity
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
      const page: AttachedPage = { tabId, sessionId, screencastActive: false }
      this.attached = page
      await this.syncAttachedPageMetadata(page)
      if (!isCurrentAttempt() || this.attached !== page) {
        await this.detach(sessionId)
        return
      }
      if (this.videoSource && !this.videoFailed) {
        this.viewport = { width: this.videoSource.width, height: this.videoSource.height }
      }
      this.onChange()
      const counts = this.frames.subscriberCounts
      const shouldStartScreencast = !this.videoSource || this.videoFailed || counts.jpeg > 0
      if (shouldStartScreencast) {
        await this.cdp.send('Page.startScreencast', CAPTURE, sessionId)
        if (isCurrentAttempt() && this.attached === page) page.screencastActive = true
      }
      if (isCurrentAttempt() && this.attached === page) {
        this.syncCaptureSources(this.frames.subscriberCounts)
      }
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

  /** 附加后同步主框架 ID 与历史栈能力；测试桩或早期空白页返回空对象时静默回退。 */
  private async syncAttachedPageMetadata(page: AttachedPage): Promise<void> {
    const [tree, history] = await Promise.all([
      this.cdp.send<{ frameTree?: unknown }>('Page.getFrameTree', undefined, page.sessionId).catch(() => undefined),
      this.cdp.send<{ currentIndex?: unknown; entries?: unknown }>('Page.getNavigationHistory', undefined, page.sessionId).catch(() => undefined),
    ])
    if (this.closed || this.attached !== page) return
    const frame = object(object(tree?.frameTree)?.frame)
    if (typeof frame?.id === 'string') page.mainFrameId = frame.id
    this.applyHistoryFlags(history?.currentIndex, history?.entries)
  }

  private async syncNavigationHistory(page: AttachedPage): Promise<void> {
    const history = await this.cdp.send<{ currentIndex?: unknown; entries?: unknown }>(
      'Page.getNavigationHistory', undefined, page.sessionId,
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
    // Detach 同时结束该页面客户端的取帧。目标先关闭时 Chrome 可以拒绝该命令。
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
    if (this.attached) this.lastFrameTime = Math.max(this.lastFrameTime, Date.now() / 1000)
    this.viewport = this.attached && this.videoSource && !this.videoFailed
      ? { width: this.videoSource.width, height: this.videoSource.height }
      : null
    this.dialog = null
    this.lastCursor = 'default'
    this.clearCursorProbe()
    this.advanceEpoch()
  }

  private advanceEpoch(): void {
    const preserveVideo = this.videoSource !== undefined && !this.videoFailed && this.videoSynced && !this.dialog
    this.sequence = 0
    if (!preserveVideo) this.videoSequence = 0
    this.frames.setPage(++this.epoch, preserveVideo ? { preserveVideo: true } : undefined)
    this.syncCaptureSources(this.frames.subscriberCounts)
    this.onChange()
  }

  private handleEvent(event: BrowserCdpEvent): void {
    if (this.closed) return
    const { method, params, sessionId } = event
    if (method === 'Page.screencastFrame' && sessionId && Number.isSafeInteger(params?.sessionId)) {
      // 已切换标签或被限速的帧也要确认，避免 Chrome 等待下游或残留帧。
      void this.cdp.send('Page.screencastFrameAck', { sessionId: params?.sessionId }, sessionId).catch(() => {
        if (!this.closed && this.attached?.sessionId === sessionId) this.onFailure()
      })
    }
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
    if (method === 'Page.screencastFrame') this.publishFrame(params)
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
        if (this.sequence === 0 && !this.dialog && this.attached.screencastActive) this.refreshCapture(this.attached)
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
      this.lastFrameTime = Math.max(this.lastFrameTime, Date.now() / 1000)
      this.advanceEpoch()
      if (this.attached.screencastActive) this.refreshCapture(this.attached)
    }
  }

  /** 静态页关闭对话框后可能不重绘。按页面串行重启采集，切页时放弃旧会话的刷新。 */
  private refreshCapture(page: AttachedPage): void {
    const epoch = this.epoch
    const isCurrent = () => !this.closed && this.attached === page && page.screencastActive
    page.captureRefresh = (page.captureRefresh ?? Promise.resolve()).then(async () => {
      if (!isCurrent() || this.epoch !== epoch || this.sequence > 0) return
      await this.cdp.send('Page.stopScreencast', undefined, page.sessionId)
      if (isCurrent()) await this.cdp.send('Page.startScreencast', CAPTURE, page.sessionId)
    }).catch(() => {
      if (isCurrent()) this.onFailure()
    })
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
    if (this.closed || this.dialog || !this.attached || !this.videoSource) return
    if (!this.videoSynced && !unit.keyFrame) return
    if (unit.keyFrame) this.videoSynced = true
    const viewport = this.viewport ?? { width: this.videoSource.width, height: this.videoSource.height }
    if (!this.viewport) {
      this.viewport = viewport
      this.onChange()
    }
    this.frames.publishVideo({ pageEpoch: this.epoch, sequence: ++this.videoSequence, ...viewport }, unit.data, unit.keyFrame)
  }

  private publishFrame(params: BrowserCdpEvent['params']): void {
    if (this.dialog) return
    const { data } = params ?? {}
    const metadata = object(params?.metadata)
    const width = metadata?.deviceWidth
    const height = metadata?.deviceHeight
    // 切页时换 CDP 会话。导航时同一会话可能还在编码上一页的画面。
    const capturedAt = metadata?.timestamp
    if (typeof data !== 'string' || !data || data.length > MAX_FRAME_BASE64_LENGTH ||
        typeof capturedAt !== 'number' || !Number.isFinite(capturedAt) || capturedAt <= this.lastFrameTime ||
        typeof width !== 'number' || !Number.isFinite(width) || width < 1 || width > 65535 ||
        typeof height !== 'number' || !Number.isFinite(height) || height < 1 || height > 65535) return
    const viewport = { width: Math.floor(width), height: Math.floor(height) }
    const sameViewport = this.viewport?.width === viewport.width && this.viewport.height === viewport.height
    // 无人订阅 JPEG 且当前代际已缓存首帧、视口未变时跳过 Base64 解码与封装，降低空闲开销。
    if (this.frames.subscriberCounts.jpeg === 0 && this.frames.hasCachedJpeg && sameViewport) {
      this.lastFrameTime = capturedAt
      return
    }
    const jpeg = Buffer.from(data, 'base64')
    if (jpeg.length > BROWSER_FRAME_MAX_JPEG_BYTES || jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8 ||
        jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return
    this.lastFrameTime = capturedAt
    if (!sameViewport) {
      this.viewport = viewport
      this.advanceEpoch()
    }
    this.frames.publish({ pageEpoch: this.epoch, sequence: ++this.sequence, ...viewport }, jpeg)
  }
}
