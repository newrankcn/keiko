import { setTimeout as sleep } from 'node:timers/promises'
import type { BrowserControlInput, BrowserPageDialogView, BrowserPageView, BrowserTabView, BrowserViewport } from '@keiko/protocol/gateway'
import { BROWSER_FRAME_MAX_JPEG_BYTES } from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import type { BrowserCdpEvent, BrowserCdpTransport } from './cdp-pipe.js'
import { sendBrowserPageInput } from './cdp-input.js'
import { assertBrowserControlPage } from './control-input.js'
import { BrowserFrames } from './frames.js'

const MAX_TABS = 64
const MAX_FRAME_BASE64_LENGTH = Math.ceil(BROWSER_FRAME_MAX_JPEG_BYTES / 3) * 4
const DISCOVERY = { discover: true, filter: [{ type: 'page' }, { exclude: true }] }
// 页面可能只绘制一帧。采集首帧和静态页末帧，下行频率由 BrowserFrames 限制。
const CAPTURE = { format: 'jpeg', quality: 72, maxWidth: 1280, maxHeight: 800 }

interface AttachedPage {
  readonly tabId: string
  readonly sessionId: string
  mainFrameId?: string
  captureRefresh?: Promise<void>
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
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

/** 一个受管或直连浏览器的共享标签、画面与人工接管。调用方拥有进程或连接的关闭顺序。 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  readonly frames = new BrowserFrames()
  private readonly cdp: BrowserCdpTransport
  private readonly onChange: () => void
  private readonly onFailure: () => void
  private readonly avoidOrigins: ReadonlySet<string>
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
  private lastFrameTime = -Infinity
  private unsubscribe?: () => void
  private closed = false
  private closeWork?: Promise<void>

  constructor(cdp: BrowserCdpTransport, onChange: () => void, onFailure: () => void,
    previous?: { pageEpoch: number; leaseEpoch: number },
    options?: { readonly avoidOrigins?: readonly string[] },
  ) {
    this.epoch = (previous?.pageEpoch ?? 0) + 1
    this.cdp = cdp
    this.onChange = onChange
    this.onFailure = onFailure
    this.avoidOrigins = new Set(options?.avoidOrigins ?? [])
    this.access = new BrowserAccess(() => {
      this.frames.setControlling(this.access.owner.kind === 'user')
      this.onChange()
    }, pending => this.cdp.settlePageInput(pending), previous?.leaseEpoch)
    this.frames.setPage(this.epoch)
  }

  /** 发现并接入首个合适的网页目标（直连时尽量避开工作台自身标签防镜像套娃），待通道准备好才开放租约和票据。 */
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

  /** 只向当前页面发送已通过解析的动作。页面代际与租约在出队时校验，对话框拥有独立的回复位置。 */
  async control(streamId: string, input: BrowserControlInput): Promise<void> {
    const execute = async () => {
      assertBrowserControlPage(input, this.page)
      const action = input.action
      if (action.kind === 'new-tab') return this.openTab()
      if (action.kind === 'activate-tab') return this.attach(action.tabId)
      if (action.kind === 'close-tab') return this.closeTab(action.tabId)
      const page = this.attached
      if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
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
    if (input.action.kind === 'dialog') {
      await this.access.respondToDialog(streamId, execute)
    } else {
      await this.access.dispatch(streamId, execute)
    }
  }

  /** 先撤销授权并结算已有输入，尽力解绑活跃页面会话以停止远端取帧，随后清空画面缓存。 */
  close(): Promise<void> {
    this.closed = true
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

  private isAvoidedTab(tab: BrowserTabView): boolean {
    if (!this.avoidOrigins.size || tab.url === 'about:blank') return false
    try { return this.avoidOrigins.has(new URL(tab.url).origin) }
    catch { return false }
  }

  private pickInitialTabId(): string | undefined {
    let fallbackBlank: string | undefined
    for (const tab of this.tabs.values()) {
      if (this.isAvoidedTab(tab)) continue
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
      const candidates = [ids[index + 1], ids[index - 1], ...ids].filter((id): id is string => Boolean(id) && id !== tabId)
      const neighborId = candidates.find(id => {
        const tab = this.tabs.get(id)
        return tab ? !this.isAvoidedTab(tab) : false
      }) ?? candidates[0]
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
      const page: AttachedPage = { tabId, sessionId }
      this.attached = page
      await this.syncAttachedPageMetadata(page)
      if (!isCurrentAttempt() || this.attached !== page) {
        await this.detach(sessionId)
        return
      }
      this.onChange()
      await this.cdp.send('Page.startScreencast', CAPTURE, sessionId)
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
    this.viewport = null
    this.dialog = null
    this.advanceEpoch()
  }

  private advanceEpoch(): void {
    this.sequence = 0
    this.frames.setPage(++this.epoch)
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
        if (this.sequence === 0 && !this.dialog) this.refreshCapture(this.attached)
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
      this.refreshCapture(this.attached)
    }
  }

  /** 静态页关闭对话框后可能不重绘。按页面串行重启采集，切页时放弃旧会话的刷新。 */
  private refreshCapture(page: AttachedPage): void {
    const epoch = this.epoch
    const isCurrent = () => !this.closed && this.attached === page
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
    this.advanceEpoch()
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
    const jpeg = Buffer.from(data, 'base64')
    const viewport = { width: Math.floor(width), height: Math.floor(height) }
    if (jpeg.length > BROWSER_FRAME_MAX_JPEG_BYTES || jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8 ||
        jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return
    this.lastFrameTime = capturedAt
    if (this.viewport?.width !== viewport.width || this.viewport.height !== viewport.height) {
      this.viewport = viewport
      this.advanceEpoch()
    }
    this.frames.publish({ pageEpoch: this.epoch, sequence: ++this.sequence, ...viewport }, jpeg)
  }
}
