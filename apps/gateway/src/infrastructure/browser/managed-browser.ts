import type {
  BrowserProduct, BrowserSelectionView, BrowserSettings,
  BrowserStateView, UpdateBrowserSelectionInput,
} from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import { discoverManagedBrowser, resolveBrowserSelection } from './environment.js'
import type { BrowserDiscovery } from './environment.js'
import { BrowserPageSession } from './page-session.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences, type BrowserPreferences } from './preferences.js'
import { launchManagedBrowser } from './process.js'
import type { LaunchManagedBrowserOptions, OwnedBrowserProcess } from './process.js'

const MAX_STATUS_SUBSCRIBERS = 32
const BROWSER_ID = /^[a-z0-9_-]{1,64}$/

export interface ManagedBrowserHost {
  readonly discover: (executablePath?: string) => Promise<BrowserDiscovery>
  readonly launch: (
    paths: StoragePaths,
    executable: string,
    product?: BrowserProduct,
    options?: LaunchManagedBrowserOptions,
  ) => OwnedBrowserProcess | Promise<OwnedBrowserProcess>
}

const defaultHost: ManagedBrowserHost = {
  discover: discoverManagedBrowser,
  launch: launchManagedBrowser,
}

interface BrowserSessionOwner {
  readonly process: OwnedBrowserProcess
  readonly session: BrowserPageSession
  failed: boolean
}

interface StatusSubscriber {
  readonly authenticationId?: string
  readonly change: (state: BrowserStateView) => void
  readonly close: () => void
}

/** 一个 Gateway 实例只拥有一个受管浏览器会话代际；支持多浏览器选择并以独立持久 Profile 运行。 */
export class ManagedBrowser {
  private status: BrowserStateView['status']
  private environment: BrowserStateView['environment'] = null
  private selection: BrowserSelectionView
  private preferences: BrowserPreferences | null
  private readonly preferencesFile: string
  private readonly subscribers = new Set<StatusSubscriber>()
  private readonly idleMs: number
  private idleTimer?: ReturnType<typeof setTimeout>
  private idleSince?: number
  private sweepTimer?: ReturnType<typeof setInterval>
  private epochs = { pageEpoch: 0, leaseEpoch: 0 }
  private current?: BrowserSessionOwner
  private discovery?: Promise<BrowserDiscovery>
  private starting?: Promise<BrowserStateView>
  private stopping?: Promise<BrowserStateView>
  private draining = false

  constructor(
    private readonly paths: StoragePaths,
    private readonly settings: BrowserSettings = {},
    private readonly host: ManagedBrowserHost = defaultHost,
  ) {
    this.status = settings.enabled === false ? 'unavailable' : 'stopped'
    this.idleMs = (settings.idleShutdownMinutes ?? 30) * 60_000
    this.preferencesFile = resolveBrowserPreferencesFile(paths.configPath)
    this.preferences = readBrowserPreferences(this.preferencesFile)
    this.selection = {
      browserId: this.preferences?.browserId ?? null,
    }
  }

  /** 诊断快照不暴露宿主路径；进程未开放准入时不返回上一代页面数据。 */
  get state(): BrowserStateView {
    const session = this.status === 'running' ? this.current?.session : undefined
    return {
      status: this.status,
      environment: this.environment,
      selection: this.selection,
      owner: session?.access.owner ?? { kind: 'idle', epoch: this.epochs.leaseEpoch },
      page: session?.page ?? {
        epoch: 0, activeTabId: null, tabs: [], viewport: null, dialog: null,
        loading: false, canGoBack: false, canGoForward: false,
      },
      viewerCount: session?.access.viewerCount ?? 0,
    }
  }

  /** 重新检测不启动浏览器；未通过的宿主仍可继续使用 Gateway 其他业务。 */
  async detect(): Promise<BrowserStateView> {
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.settings.enabled === false || this.current || this.stopping) return this.state
    const found = await this.probe()
    if (!this.draining && !this.starting && !this.stopping && !this.current) {
      const resolved = this.applyDiscovery(found)
      this.status = resolved.target ? 'stopped' : 'unavailable'
      this.publish()
    }
    return this.state
  }

  /** 在线切换默认浏览器并持久化，仅在未运行态允许修改。 */
  async select(input: UpdateBrowserSelectionInput): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.current) throw new BrowserAccessError('BROWSER_BUSY')
    if (typeof input.browserId !== 'string' || !BROWSER_ID.test(input.browserId)) {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }

    const found = await this.probe()
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.current) throw new BrowserAccessError('BROWSER_BUSY')

    if (!found.candidates.some(item => item.view.id === input.browserId)) {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }

    const nextPreferences: BrowserPreferences = {
      version: 1,
      browserId: input.browserId,
    }
    writeBrowserPreferences(this.preferencesFile, nextPreferences)
    this.preferences = nextPreferences
    const resolved = this.applyDiscovery(found)
    this.status = resolved.target ? 'stopped' : 'unavailable'
    this.publish()
    return this.state
  }

  /** 并发打开合并到同一次启动；必须先完成上一会话的回收。 */
  async start(): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.stopping) throw new BrowserAccessError('BROWSER_BUSY')
    if (this.starting) return this.starting
    if (this.status === 'running') return this.state
    if (this.current) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    this.status = 'starting'
    this.starting = Promise.resolve().then(() => this.open()).finally(() => { this.starting = undefined })
    this.publish()
    return this.starting
  }

  /** 停止当前托管进程代际；未知退出状态保留进程所有权并允许重试回收。 */
  async stop(): Promise<BrowserStateView> {
    return this.stopInstance(false)
  }

  /** 传输层只取得当前正在运行的共享页面，不可访问进程和原始调试通道。 */
  requireSession(): BrowserPageSession {
    if (this.draining || this.status !== 'running' || !this.current) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
    return this.current.session
  }

  /** 状态监听不计入进程活跃；应用 drain 时主动结束 HTTP 流。 */
  subscribe(change: StatusSubscriber['change'], close: StatusSubscriber['close'], authenticationId?: string): () => void {
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.subscribers.size >= MAX_STATUS_SUBSCRIBERS) throw new BrowserAccessError('BROWSER_STREAM_LIMIT')
    const subscriber = { change, close, authenticationId }
    this.subscribers.add(subscriber)
    return () => { this.subscribers.delete(subscriber) }
  }

  /** 关闭当前登录凭据的状态和画面订阅，撤销其写租约。 */
  disconnectAuthentication(authenticationId: string): void {
    for (const subscriber of this.subscribers) {
      if (subscriber.authenticationId === authenticationId) this.closeSubscriber(subscriber)
    }
    this.current?.session.access.disconnectAuthentication(authenticationId)
  }

  /** 不等待进程退出即封闭启动、画面和接管；stop 再确认资源和 Profile 已经收口。 */
  beginDrain(): void {
    if (this.draining) return
    this.draining = true
    this.clearTimers()
    for (const subscriber of this.subscribers) this.closeSubscriber(subscriber)
    void this.current?.session.close().catch(() => undefined)
  }

  private preferredSelection() {
    return {
      browserId: this.preferences?.browserId,
      product: this.settings.product,
    }
  }

  private applyDiscovery(found: BrowserDiscovery) {
    const resolved = resolveBrowserSelection(found, this.preferredSelection())
    this.environment = resolved.environment
    this.selection = resolved.selection
    return resolved
  }

  private probe(): Promise<BrowserDiscovery> {
    return this.discovery ??= this.host.discover(this.settings.executablePath).then((found) => {
      this.applyDiscovery(found)
      return found
    }).finally(() => { this.discovery = undefined })
  }

  private async open(): Promise<BrowserStateView> {
    try {
      const found = await this.probe()
      const resolved = this.applyDiscovery(found)
      const target = resolved.target
      if (!target || this.draining || this.stopping) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      const launchOptions = found.ffmpegExecutable ? { ffmpegExecutable: found.ffmpegExecutable } : undefined
      const process = launchOptions
        ? await this.host.launch(this.paths, target.executable, target.product, launchOptions)
        : await this.host.launch(this.paths, target.executable, target.product)
      const failed = () => {
        if (this.current !== owner) return
        owner.failed = true
        if (this.status === 'running') void this.stopInstance(true).catch(() => undefined)
      }
      const session = new BrowserPageSession(
        process.cdp,
        () => this.publish(),
        failed,
        this.epochs,
        process.videoSource ? { videoSource: process.videoSource } : undefined,
      )
      const owner: BrowserSessionOwner = { process, session, failed: false }
      this.current = owner
      process.cdp.signal.addEventListener('abort', failed, { once: true })
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      await process.verify()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      await session.start()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      this.status = 'running'
      this.sweepTimer = setInterval(() => session.access.sweep(), 1000)
      this.sweepTimer.unref()
      this.publish()
      return this.state
    } catch (cause) {
      const unavailable = cause instanceof BrowserAccessError && cause.code === 'BROWSER_NOT_AVAILABLE'
      if (!this.stopping) {
        // 回收失败仍保留 current；业务错误不携带文件路径或原始 CDP 诊断。
        await this.releaseCurrent().catch(() => undefined)
        this.status = unavailable ? 'unavailable' : 'error'
        this.publish()
      }
      throw new BrowserAccessError(unavailable ? 'BROWSER_NOT_AVAILABLE' : 'BROWSER_PROCESS_FAILED')
    }
  }

  private stopInstance(failed: boolean): Promise<BrowserStateView> {
    if (this.stopping) return this.stopping
    if (!this.starting && !this.current) return Promise.resolve(this.state)
    this.clearTimers()
    this.status = 'stopping'
    this.stopping = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined)
      try {
        await this.releaseCurrent()
        this.status = failed ? 'error' : 'stopped'
      } catch {
        this.status = 'error'
        throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      } finally { this.publish() }
      return this.state
    }).finally(() => { this.stopping = undefined })
    void this.current?.session.close().catch(() => undefined)
    this.publish()
    return this.stopping
  }

  private async releaseCurrent(): Promise<void> {
    const owner = this.current
    if (!owner) return
    // CDP 断开后在途输入可能失败，仍须尝试回收/关闭连接，不把管道关闭当成进程退出证明。
    await owner.session.close().catch(() => undefined)
    this.epochs = { pageEpoch: owner.session.page.epoch, leaseEpoch: owner.session.access.owner.epoch }
    await owner.process.close()
    this.current = undefined
  }

  private publish(): void {
    this.updateIdleTimer()
    const state = this.state
    for (const subscriber of this.subscribers) {
      try { subscriber.change(state) } catch { this.closeSubscriber(subscriber) }
    }
  }

  private closeSubscriber(subscriber: StatusSubscriber): void {
    this.subscribers.delete(subscriber)
    try { subscriber.close() } catch { /* 传输失败不得影响进程生命周期。 */ }
  }

  private updateIdleTimer(): void {
    const access = this.current?.session.access
    if (this.draining || this.status !== 'running' || !this.idleMs || !access || access.viewerCount || access.owner.kind === 'user') {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
      this.idleSince = undefined
      return
    }
    if (this.idleTimer) return
    const remaining = (this.idleSince ??= performance.now()) + this.idleMs - performance.now()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (performance.now() >= this.idleSince! + this.idleMs) void this.stop().catch(() => undefined)
      else this.updateIdleTimer()
    }, Math.max(1, Math.min(remaining, 2_147_483_647)))
    this.idleTimer.unref()
  }

  private clearTimers(): void {
    clearInterval(this.sweepTimer)
    clearTimeout(this.idleTimer)
    this.sweepTimer = this.idleTimer = undefined
    this.idleSince = undefined
  }
}
