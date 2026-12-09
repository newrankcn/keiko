import type { BrowserControlInput, BrowserPageDialogView, BrowserPageView, BrowserTabView, BrowserViewport } from '@keiko/protocol/gateway'
import { BROWSER_FRAME_MAX_JPEG_BYTES } from '@keiko/protocol/gateway'
import { BrowserAccess, BrowserAccessError } from './access.js'
import type { BrowserCdpEvent, BrowserCdpPipe } from './cdp-pipe.js'
import { sendBrowserPageInput } from './cdp-input.js'
import { assertBrowserControlPage } from './control-input.js'
import { BrowserFrames } from './frames.js'

const MAX_TABS = 64
const MAX_FRAME_BASE64_LENGTH = Math.ceil(BROWSER_FRAME_MAX_JPEG_BYTES / 3) * 4
const DISCOVERY = { discover: true, filter: [{ type: 'page' }, { exclude: true }] }
// 页面可能只绘制一帧。采集首帧和静态页末帧，下行频率由 BrowserFrames 限制。
const CAPTURE = { format: 'jpeg', quality: 65, maxWidth: 1280, maxHeight: 800 }

interface AttachedPage {
  readonly tabId: string
  readonly sessionId: string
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

/** 一个受管 Chrome 进程的共享标签、画面与人工接管。调用方拥有进程和私有管道的关闭顺序。 */
export class BrowserPageSession {
  readonly access: BrowserAccess
  readonly frames = new BrowserFrames()
  private readonly cdp: BrowserCdpPipe
  private readonly onChange: () => void
  private readonly onFailure: () => void
  private readonly tabs = new Map<string, BrowserTabView>()
  private attached?: AttachedPage
  private viewport: BrowserViewport | null = null
  private dialog: BrowserPageDialogView | null = null
  private epoch: number
  private sequence = 0
  private lastFrameTime = -Infinity
  private unsubscribe?: () => void
  private closed = false
  private closeWork?: Promise<void>

  constructor(cdp: BrowserCdpPipe, onChange: () => void, onFailure: () => void,
    previous?: { pageEpoch: number; leaseEpoch: number },
  ) {
    this.epoch = (previous?.pageEpoch ?? 0) + 1
    this.cdp = cdp
    this.onChange = onChange
    this.onFailure = onFailure
    this.access = new BrowserAccess(() => {
      this.frames.setControlling(this.access.owner.kind === 'user')
      this.onChange()
    }, pending => this.cdp.settlePageInput(pending), previous?.leaseEpoch)
    this.frames.setPage(this.epoch)
  }

  /** 发现并接入首个网页目标，待私有调试通道准备好才开放租约和画面票据。 */
  async start(): Promise<void> {
    if (this.closed || this.unsubscribe) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    this.unsubscribe = this.cdp.subscribe(event => this.handleEvent(event))
    try {
      await this.cdp.send('Target.setDiscoverTargets', DISCOVERY)
      const { targetInfos } = await this.cdp.send<{ targetInfos: unknown[] }>('Target.getTargets', { filter: DISCOVERY.filter })
      for (const info of targetInfos) this.updateTab(info)
      const tabId = this.tabs.keys().next().value
      if (tabId) await this.attach(tabId)
      else await this.openTab()
      if (this.closed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      this.access.activate()
      this.onChange()
    } catch (error) {
      // 调用方回收刚启动的 Chrome 进程，避免重用不完整的启动状态。
      this.unsubscribe?.()
      this.unsubscribe = undefined
      throw error
    }
  }

  get page(): BrowserPageView {
    return {
      epoch: this.epoch, activeTabId: this.attached?.tabId ?? null, tabs: [...this.tabs.values()],
      viewport: this.viewport, dialog: this.dialog,
    }
  }

  /** 只向当前页面发送已通过解析的动作。页面代际与租约在出队时校验，对话框拥有独立的回复位置。 */
  async control(streamId: string, input: BrowserControlInput): Promise<void> {
    const execute = async () => {
      assertBrowserControlPage(input, this.page)
      const action = input.action
      if (action.kind === 'new-tab') return this.openTab()
      if (action.kind === 'activate-tab') return this.attach(action.tabId)
      const page = this.attached
      if (!page) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
      if (action.kind === 'navigate') {
        this.invalidatePage()
        const result = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url: action.url }, page.sessionId)
        if (result.errorText) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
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

  /** 先撤销授权并结算已有输入，随后清空画面缓存。浏览器本身由进程监管器回收。 */
  close(): Promise<void> {
    this.closed = true
    return this.closeWork ??= this.access.deactivate().finally(() => {
      this.unsubscribe?.()
      this.frames.close()
    })
  }

  private async openTab(): Promise<void> {
    if (this.tabs.size >= MAX_TABS) throw new BrowserAccessError('BROWSER_BUSY')
    const { targetId } = await this.cdp.send<{ targetId: unknown }>('Target.createTarget', { url: 'about:blank' })
    if (!identifier(targetId)) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    if (!this.tabs.has(targetId)) this.tabs.set(targetId, { id: targetId, title: '', url: 'about:blank' })
    await this.attach(targetId)
  }

  private async attach(tabId: string): Promise<void> {
    this.assertTab(tabId)
    const old = this.attached
    if (old?.tabId === tabId) return
    this.attached = undefined
    this.lastFrameTime = -Infinity
    this.invalidatePage()
    if (old) await this.detach(old.sessionId)
    this.assertTab(tabId)
    const { sessionId } = await this.cdp.send<{ sessionId: unknown }>('Target.attachToTarget', { targetId: tabId, flatten: true })
    if (!identifier(sessionId)) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    try {
      this.assertTab(tabId)
      await this.cdp.send('Target.activateTarget', { targetId: tabId })
      await this.cdp.send('Page.enable', undefined, sessionId)
      this.assertTab(tabId)
      this.attached = { tabId, sessionId }
      this.onChange()
      await this.cdp.send('Page.startScreencast', CAPTURE, sessionId)
    } catch (error) {
      if (this.attached?.sessionId === sessionId) {
        this.attached = undefined
        this.invalidatePage()
      }
      await this.detach(sessionId)
      throw error
    }
  }

  private assertTab(tabId: string): void {
    if (this.closed || !this.tabs.has(tabId)) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
  }

  private async detach(sessionId: string): Promise<void> {
    // Detach 同时结束该页面客户端的取帧。目标先关闭时 Chrome 可以拒绝该命令。
    await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
  }

  private updateTab(value: unknown): void {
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
    if (id === this.attached?.tabId && previous?.url !== url) this.invalidatePage()
    else this.onChange()
  }

  private removeTab(id: string): void {
    if (!this.tabs.delete(id)) return
    if (id === this.attached?.tabId) {
      const { sessionId } = this.attached
      this.attached = undefined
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
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      this.updateTab(params?.targetInfo)
      return
    }
    if (method === 'Target.targetDestroyed' && identifier(params?.targetId)) {
      this.removeTab(params.targetId)
      return
    }
    if (method === 'Target.detachedFromTarget' && this.attached && params?.sessionId === this.attached.sessionId) {
      this.attached = undefined
      this.invalidatePage()
      return
    }
    if (!this.attached || this.attached.sessionId !== sessionId) return
    if (method === 'Page.screencastFrame') this.publishFrame(params)
    if (method === 'Page.frameNavigated') {
      const frame = object(params?.frame)
      if (frame && frame.parentId === undefined) {
        if (pageUrl(frame.url)) this.invalidatePage()
        else this.removeTab(this.attached.tabId)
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
