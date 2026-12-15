import {
  BROWSER_VIEWPORT_DEFAULT, normalizeBrowserViewport,
  type BrowserDownloadSource, type BrowserEnvironmentIssue, type BrowserInstallComponent, type BrowserInstallStateView, type BrowserInstallStatus,
  type BrowserOpenInput, type BrowserProduct, type BrowserSelectionView, type BrowserSettings,
  type BrowserStateView, type BrowserViewport, type InstallManagedBrowserInput, type UpdateBrowserSelectionInput,
} from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import {
  MANAGED_BROWSER_CANDIDATE_ID, resolveManagedBrowserCatalogTarget,
  resolveManagedBrowserDownloadUrl, resolveSelkiesDownloadUrl, SELKIES_ARTIFACT,
} from './catalog.js'
import type { ManagedBrowserArtifact } from './catalog.js'
import { detectSelkies, discoverManagedBrowser, resolveBrowserSelection } from './environment.js'
import type { BrowserDiscovery, SelkiesTarget } from './environment.js'
import { SelkiesMedia } from './selkies.js'
import type { BrowserMedia } from './selkies-stream.js'
import {
  installManagedBrowserArchive, installManagedSelkies, readInstalledManagedBrowser, readInstalledSelkies, uninstallManagedBrowserFiles,
} from './installer.js'
import type {
  BrowserInstallProgressEvent, InstalledManagedBrowserInfo,
  InstalledManagedBrowserRecord, InstallManagedBrowserOptions,
} from './installer.js'
import { BrowserPageSession } from './page-session.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences } from './preferences.js'
import type { BrowserPreferences } from './preferences.js'
import { launchManagedBrowser } from './process.js'
import type { BrowserDiagnosticLogger, LaunchManagedBrowserOptions, OwnedBrowserProcess } from './process.js'

const MAX_STATUS_SUBSCRIBERS = 32
const BROWSER_ID = /^[a-z0-9_-]{1,64}$/
const INSTALL_PROGRESS_PUBLISH_MS = 400
const INSTALL_PROGRESS_MIN_DELTA = 2

/** 宿主负责浏览器探测、进程及媒体装配，测试可注入不依赖真实合成器的实现。 */
export interface ManagedBrowserHost {
  readonly discover: typeof discoverManagedBrowser
  readonly createMedia?: (
    target: SelkiesTarget,
    initialViewport: BrowserViewport,
    failed: (issue: BrowserEnvironmentIssue) => void,
  ) => BrowserMedia
  readonly launch: (
    paths: StoragePaths,
    executable: string,
    product: BrowserProduct,
    options: LaunchManagedBrowserOptions,
  ) => OwnedBrowserProcess | Promise<OwnedBrowserProcess>
  readonly resolveCatalogTarget?: () => ManagedBrowserArtifact | null
  readonly readInstalled?: (installPath: string) => InstalledManagedBrowserInfo | null
  readonly install?: (options: InstallManagedBrowserOptions) => Promise<InstalledManagedBrowserRecord>
  readonly installSelkies?: typeof installManagedSelkies
  readonly uninstall?: (installPath: string) => void
}

const defaultHost: ManagedBrowserHost = {
  discover: discoverManagedBrowser,
  launch: launchManagedBrowser,
  resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget(),
  readInstalled: readInstalledManagedBrowser,
  install: installManagedBrowserArchive,
  uninstall: uninstallManagedBrowserFiles,
}

interface BrowserSessionOwner {
  readonly process: OwnedBrowserProcess
  readonly session: BrowserPageSession
  readonly media: BrowserMedia
  failed: boolean
}

interface StatusSubscriber {
  readonly authenticationId?: string
  readonly change: (state: BrowserStateView) => void
  readonly close: () => void
}

/** 一个 Gateway 实例只拥有一个受管浏览器会话代际；支持多浏览器选择并以独立持久 Profile 运行。 */
export class ManagedBrowser {
  private readonly videoBackend: BrowserStateView['videoBackend']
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
  private installing?: Promise<void>
  private installAbort?: AbortController
  private installStatus: BrowserInstallStatus = 'idle'
  private installSource: BrowserDownloadSource
  private installComponent: BrowserInstallComponent = 'chrome'
  private managedDisplay = false
  private installedVersion: string | null = null
  private installProgress: number | null = null
  private installDownloadedBytes: number | null = null
  private installTotalBytes: number | null = null
  private installErrorCode: string | null = null
  private draining = false

  constructor(
    private readonly paths: StoragePaths,
    private readonly settings: BrowserSettings = {},
    private readonly host: ManagedBrowserHost = defaultHost,
    private readonly logger?: BrowserDiagnosticLogger,
  ) {
    this.videoBackend = 'selkies'
    this.status = settings.enabled === false ? 'unavailable' : 'stopped'
    this.idleMs = (settings.idleShutdownMinutes ?? 30) * 60_000
    this.preferencesFile = resolveBrowserPreferencesFile(paths.configPath)
    this.preferences = readBrowserPreferences(this.preferencesFile)
    this.installSource = this.preferences?.downloadSource ?? settings.downloadSource ?? 'china'
    this.installedVersion = this.readInstalled()?.record.browserVersion ?? null
    this.managedDisplay = Boolean(readInstalledSelkies(this.paths.browserInstallPath))
    this.selection = {
      browserId: this.preferences?.browserId ?? null,
    }
  }

  /** 诊断快照不暴露宿主路径；进程未开放准入时不返回上一代页面数据。 */
  get state(): BrowserStateView {
    const session = this.status === 'running' ? this.current?.session : undefined
    const environment = this.environment
    return {
      status: this.status,
      videoBackend: this.videoBackend,
      environment: environment && session && !session.videoAvailable
        ? { ...environment, videoCodecs: [], issues: [...environment.issues, 'video-capture-failed'] }
        : environment,
      selection: this.selection,
      owner: session?.access.owner ?? { kind: 'idle', epoch: this.epochs.leaseEpoch },
      page: session?.page ?? { epoch: 0, viewport: null },
      viewerCount: session?.access.viewerCount ?? 0,
      install: this.installSnapshot(),
    }
  }

  /** 重新检测不启动浏览器；未通过的宿主仍可继续使用 Gateway 其他业务。 */
  async detect(): Promise<BrowserStateView> {
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.settings.enabled === false || this.current || this.stopping || this.installing) return this.state
    this.installedVersion = this.readInstalled()?.record.browserVersion ?? null
    this.managedDisplay = Boolean(readInstalledSelkies(this.paths.browserInstallPath))
    const found = await this.probe()
    if (!this.draining && !this.starting && !this.stopping && !this.current && !this.installing) {
      const resolved = this.applyDiscovery(found)
      this.status = resolved.target ? 'stopped' : 'unavailable'
      this.publish()
    }
    return this.state
  }

  /** 在线切换默认浏览器并持久化，仅在未运行态允许修改。 */
  async select(input: UpdateBrowserSelectionInput): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.current || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    if (typeof input.browserId !== 'string' || !BROWSER_ID.test(input.browserId)) {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }

    const found = await this.probe()
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.current || this.installing) throw new BrowserAccessError('BROWSER_BUSY')

    if (!found.candidates.some(item => item.view.id === input.browserId)) {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }

    this.savePreferences({
      browserId: input.browserId,
      downloadSource: this.installSource,
    })
    const resolved = this.applyDiscovery(found)
    this.status = resolved.target ? 'stopped' : 'unavailable'
    this.publish()
    return this.state
  }

  /** 一次请求补齐浏览器环境。探测后重新检查互斥条件，避免并发启动或重复安装。 */
  async install(input: InstallManagedBrowserInput = {}): Promise<BrowserStateView> {
    const assertAvailable = () => {
      if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      if (this.starting || this.stopping || this.current || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    }
    assertAvailable()
    if (input.source !== undefined && input.source !== 'china' && input.source !== 'global') {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }
    const artifact = this.resolveCatalogTarget()
    if (!artifact) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    await this.probe()
    assertAvailable()
    this.installedVersion = this.readInstalled()?.record.browserVersion ?? null
    const plan = this.installPlan(artifact)
    if (!plan.length) {
      this.resetInstallState()
      return this.state
    }
    this.installSource = input.source ?? this.installSource
    this.savePreferences({
      ...(this.preferences?.browserId ? { browserId: this.preferences.browserId } : {}),
      downloadSource: this.installSource,
    })
    const controller = new AbortController()
    this.installAbort = controller
    this.installComponent = plan[0]
    this.installStatus = 'downloading'
    this.installProgress = 0
    this.installDownloadedBytes = 0
    this.installTotalBytes = this.installBytes(artifact, plan)
    this.installErrorCode = null
    this.installing = Promise.resolve().then(() => this.runInstall(artifact, plan, controller)).finally(() => {
      if (this.installAbort === controller) this.installAbort = undefined
      this.installing = undefined
    })
    this.publish()
    return this.state
  }

  /** 取消正在进行的内置浏览器下载/解压并清理暂存目录；空闲态调用为幂等操作。 */
  async cancelInstall(): Promise<BrowserStateView> {
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    const runningTask = this.installing
    if (!runningTask) return this.state
    this.installAbort?.abort()
    await runningTask.catch(() => undefined)
    return this.state
  }

  /** 卸载已安装的内置托管浏览器，保留持久 Profile，随后重新探测宿主环境。 */
  async uninstall(): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.current || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    try {
      const uninstallFn = this.host.uninstall ?? uninstallManagedBrowserFiles
      uninstallFn(this.paths.browserInstallPath)
    } catch {
      throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
    }
    this.installedVersion = null
    this.managedDisplay = false
    this.resetInstallState()
    if (this.preferences?.browserId === MANAGED_BROWSER_CANDIDATE_ID) {
      this.savePreferences({ downloadSource: this.installSource })
    }
    const found = await this.probe()
    if (!this.draining && !this.starting && !this.stopping && !this.current && !this.installing) {
      const resolved = this.applyDiscovery(found)
      this.status = resolved.target ? 'stopped' : 'unavailable'
      this.publish()
    }
    return this.state
  }

  /** 并发打开合并到同一次启动；必须先完成上一会话的回收。可选传入初始视口尺寸。 */
  async start(input: BrowserOpenInput = {}): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    let initialViewport = BROWSER_VIEWPORT_DEFAULT
    if (input.viewport !== undefined) {
      const normalized = normalizeBrowserViewport(input.viewport)
      if (!normalized) throw new BrowserAccessError('INVALID_ARGUMENTS')
      initialViewport = normalized
    }
    if (this.stopping || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    if (this.starting) return this.starting
    if (this.status === 'running') return this.state
    if (this.current) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
    this.status = 'starting'
    this.starting = Promise.resolve().then(() => this.open(initialViewport)).finally(() => { this.starting = undefined })
    this.publish()
    return this.starting
  }

  /** 停止当前托管进程代际；未知退出状态保留进程所有权并允许重试回收。 */
  async stop(): Promise<BrowserStateView> {
    if (this.draining && this.installing) {
      this.installAbort?.abort()
      await this.installing.catch(() => undefined)
    }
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

  /** 不等待进程退出即封闭启动、安装、画面和接管；stop 再确认资源和 Profile 已经收口。 */
  beginDrain(): void {
    if (this.draining) return
    this.draining = true
    this.installAbort?.abort()
    this.clearTimers()
    for (const subscriber of this.subscribers) this.closeSubscriber(subscriber)
    void this.current?.session.close().catch(() => undefined)
  }

  private resolveCatalogTarget(): ManagedBrowserArtifact | null {
    return (this.host.resolveCatalogTarget ?? (() => resolveManagedBrowserCatalogTarget()))()
  }

  private readInstalled(): InstalledManagedBrowserInfo | null {
    return (this.host.readInstalled ?? readInstalledManagedBrowser)(this.paths.browserInstallPath)
  }

  private savePreferences(patch: { readonly browserId?: string; readonly downloadSource?: BrowserDownloadSource }): void {
    const next: BrowserPreferences = {
      version: 1,
      ...(patch.browserId ? { browserId: patch.browserId } : {}),
      ...(patch.downloadSource ? { downloadSource: patch.downloadSource } : {}),
    }
    writeBrowserPreferences(this.preferencesFile, next)
    this.preferences = next
  }

  /** 复用已检测到的兼容浏览器与显示服务；显式路径只允许管理员修正。 */
  private installPlan(target: ManagedBrowserArtifact): BrowserInstallComponent[] {
    const steps: BrowserInstallComponent[] = []
    const needsChrome = this.installedVersion === null
      ? !this.environment?.browsers.length : this.installedVersion !== target.version
    if (!this.settings.executablePath && needsChrome) steps.push('chrome')
    if (target.platform === 'linux64' && !this.settings.selkies?.executablePath
      && this.environment?.issues.some(issue => issue === 'selkies-not-found' || issue === 'selkies-version-unsupported')) {
      steps.push('selkies')
    }
    return steps
  }

  private installBytes(target: ManagedBrowserArtifact, steps: readonly BrowserInstallComponent[]): number {
    return steps.reduce((sum, step) => sum + (step === 'chrome' ? target.size : SELKIES_ARTIFACT.size), 0)
  }

  private installSnapshot(): BrowserInstallStateView {
    const target = this.resolveCatalogTarget()
    const supported = this.settings.enabled !== false && target !== null && (!this.settings.executablePath
      || (target.platform === 'linux64' && !this.settings.selkies?.executablePath))
    const pending = supported ? this.installPlan(target) : []
    return {
      status: this.installStatus,
      ...(this.installStatus !== 'idle' ? { component: this.installComponent } : {}),
      pending,
      managed: this.installedVersion !== null || this.managedDisplay,
      source: this.installSource,
      customSourceConfigured: this.settings.downloadBaseUrl !== undefined,
      supported,
      targetVersion: supported && !this.settings.executablePath ? target.version : null,
      targetBytes: this.installTotalBytes ?? (supported && pending.length ? this.installBytes(target, pending) : null),
      installedVersion: this.installedVersion,
      progress: this.installProgress,
      downloadedBytes: this.installDownloadedBytes,
      totalBytes: this.installTotalBytes,
      errorCode: this.installErrorCode,
    }
  }

  /** 每个文件单独校验并原子落盘。已完成的步骤留给重试复用，进度按整个任务的字节数汇总。 */
  private async runInstall(
    artifact: ManagedBrowserArtifact,
    steps: readonly BrowserInstallComponent[],
    controller: AbortController,
  ): Promise<void> {
    const { signal } = controller
    const total = this.installBytes(artifact, steps)
    let completed = 0
    let lastPublishedAt = performance.now()
    let lastPublishedPercent = 0
    try {
      for (const step of steps) {
        signal.throwIfAborted()
        const size = step === 'chrome' ? artifact.size : SELKIES_ARTIFACT.size
        const onProgress = (event: BrowserInstallProgressEvent) => {
          if (signal.aborted) return
          const phaseChanged = this.installComponent !== step || this.installStatus !== event.status
          this.installComponent = step
          this.installStatus = event.status
          this.installDownloadedBytes = completed + (event.downloadedBytes ?? size)
          this.installProgress = Math.floor(this.installDownloadedBytes * 100 / total)
          const now = performance.now()
          if (phaseChanged || this.installProgress - lastPublishedPercent >= INSTALL_PROGRESS_MIN_DELTA
            || now - lastPublishedAt >= INSTALL_PROGRESS_PUBLISH_MS) {
            lastPublishedPercent = this.installProgress
            lastPublishedAt = now
            this.publish()
          }
        }
        onProgress({ status: 'downloading', downloadedBytes: 0, totalBytes: size, progress: 0 })
        const options = { installPath: this.paths.browserInstallPath, signal, onProgress }
        if (step === 'selkies') {
          const install = this.host.installSelkies ?? installManagedSelkies
          await install({
            ...options, url: resolveSelkiesDownloadUrl(this.installSource, this.settings.downloadBaseUrl),
            verify: async executablePath => Boolean((await detectSelkies({ settings: { executablePath } })).target),
          })
          this.managedDisplay = true
        } else {
          const install = this.host.install ?? installManagedBrowserArchive
          const url = resolveManagedBrowserDownloadUrl(artifact, this.installSource, this.settings.downloadBaseUrl)
          const record = await install({ ...options, url, artifact })
          this.installedVersion = record.browserVersion
        }
        completed += size
        signal.throwIfAborted()
      }
      const found = await this.probe()
      signal.throwIfAborted()
      if (steps.includes('selkies') && !found.selkies) throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
      if (steps.includes('chrome') && found.candidates.some(item => item.view.id === MANAGED_BROWSER_CANDIDATE_ID)) {
        this.savePreferences({ browserId: MANAGED_BROWSER_CANDIDATE_ID, downloadSource: this.installSource })
      }
      this.status = this.applyDiscovery(found).target ? 'stopped' : 'unavailable'
      this.resetInstallState()
    } catch (error) {
      const failedStep = this.installComponent
      this.resetInstallState()
      this.installedVersion = this.readInstalled()?.record.browserVersion ?? null
      if (completed && !this.draining) {
        const found = await this.probe().catch(() => null)
        if (found) this.status = this.applyDiscovery(found).target ? 'stopped' : 'unavailable'
      }
      if (!signal.aborted && !this.draining) {
        this.installStatus = 'failed'
        this.installComponent = failedStep
        this.installErrorCode = error instanceof BrowserAccessError ? error.code : 'BROWSER_INSTALL_FAILED'
      }
    }
    this.publish()
  }

  private resetInstallState(): void {
    this.installComponent = 'chrome'
    this.installStatus = 'idle'
    this.installProgress = null
    this.installDownloadedBytes = null
    this.installTotalBytes = null
    this.installErrorCode = null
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
    if (this.discovery) return this.discovery
    const { executablePath, selkies } = this.settings
    const query = this.host.discover(
      executablePath,
      executablePath ? undefined : this.paths.browserInstallPath,
      { settings: selkies, ...(selkies?.executablePath ? {} : { installPath: this.paths.browserInstallPath }) },
    )
    return this.discovery = query.then((found) => {
      this.applyDiscovery(found)
      return found
    }).finally(() => { this.discovery = undefined })
  }

  private async open(initialViewport: BrowserViewport): Promise<BrowserStateView> {
    let preOwnedMedia: BrowserMedia | undefined
    try {
      const found = await this.probe()
      const resolved = this.applyDiscovery(found)
      const target = resolved.target
      if (!target || !found.selkies || this.draining || this.stopping) {
        throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      }

      const ownerHolder: { current?: BrowserSessionOwner } = {}
      let startupMediaFailed = false
      const failed = () => {
        const currentOwner = ownerHolder.current
        if (!currentOwner || this.current !== currentOwner) return
        currentOwner.failed = true
        if (this.status === 'running') void this.stopInstance(true).catch(() => undefined)
      }
      const mediaFailed = (issue: BrowserEnvironmentIssue) => {
        if (this.stopping) return
        const currentOwner = ownerHolder.current
        if (currentOwner) {
          if (this.current !== currentOwner || currentOwner.failed) return
          if (this.environment && !this.environment.issues.includes(issue)) {
            this.environment = { ...this.environment, videoCodecs: [], issues: [...this.environment.issues, issue] }
          }
          failed()
          return
        }
        startupMediaFailed = true
        if (this.environment && !this.environment.issues.includes(issue)) {
          this.environment = { ...this.environment, videoCodecs: [], issues: [...this.environment.issues, issue] }
        }
      }

      // 原生 Wayland 模式下须先拉起 Selkies 合成器产生私有 wayland-0 套接字，再启动浏览器接入。
      const media = preOwnedMedia = this.host.createMedia
        ? this.host.createMedia(found.selkies, initialViewport, mediaFailed)
        : new SelkiesMedia(found.selkies, initialViewport, mediaFailed, this.logger)
      const waylandDisplay = await media.start().catch((error: unknown) => {
        if (!startupMediaFailed) mediaFailed('selkies-start-failed')
        throw error
      })
      if (this.draining || this.stopping || startupMediaFailed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')

      const process = await this.host.launch(this.paths, target.executable, target.product, {
        waylandDisplay,
        logger: this.logger,
      })
      const session = new BrowserPageSession(
        () => this.publish(),
        {
          viewport: { width: waylandDisplay.width, height: waylandDisplay.height },
          logger: this.logger,
        },
        this.epochs,
      )
      const owner: BrowserSessionOwner = { process, session, media, failed: false }
      ownerHolder.current = owner
      this.current = owner
      preOwnedMedia = undefined

      process.signal.addEventListener('abort', () => {
        if (this.current === owner && this.status === 'running' && !owner.failed && !this.stopping) {
          const reason: unknown = process.signal.reason
          this.logger?.log('error', 'ManagedBrowser', '托管浏览器进程运行中异常退出，正在回收实例', {
            reason: reason instanceof Error ? reason.message : String(reason ?? 'unknown'),
            ...(process.failureDetail ? { detail: process.failureDetail } : {}),
          })
        }
        failed()
      }, { once: true })

      if (this.draining || this.stopping || startupMediaFailed || owner.failed) {
        throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      }
      await process.verify()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      session.bindMedia(media)
      await session.start()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      this.status = 'running'
      this.sweepTimer = setInterval(() => session.access.sweep(), 1000)
      this.sweepTimer.unref()
      this.publish()
      return this.state
    } catch (cause) {
      if (preOwnedMedia) {
        await preOwnedMedia.close().catch((cleanupError: unknown) => {
          this.logger?.log('error', 'ManagedBrowser', 'Selkies 媒体启动失败后的回收失败', { error: cleanupError })
        })
      }
      const unavailable = cause instanceof BrowserAccessError && cause.code === 'BROWSER_NOT_AVAILABLE'
      this.logger?.log('error', 'ManagedBrowser', '托管浏览器启动失败', {
        code: unavailable ? 'BROWSER_NOT_AVAILABLE' : 'BROWSER_PROCESS_FAILED',
        cause,
      })
      if (!this.stopping) {
        // 回收失败仍保留 current；业务错误不携带文件路径或原始 CDP 诊断。
        await this.releaseCurrent().catch((cleanupError: unknown) => {
          this.logger?.log('error', 'ManagedBrowser', '托管浏览器启动失败后的进程回收失败', { error: cleanupError })
        })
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
      } catch (cause) {
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器进程回收失败', { failed, cause })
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
    // 原生 Wayland 模式下须先关闭浏览器落盘 Profile，再停止 Selkies 合成器。
    await owner.process.close()
    await owner.media.close()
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
