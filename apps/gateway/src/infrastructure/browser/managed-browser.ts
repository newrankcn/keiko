import path from 'node:path'
import {
  BROWSER_IDLE_SHUTDOWN_MS, BROWSER_VIEWPORT_DEFAULT, normalizeBrowserViewport,
  type BrowserDownloadSource, type BrowserEnvironmentIssue, type BrowserInstallComponent, type BrowserInstallStateView, type BrowserInstallStatus,
  type BrowserLifecycleView, type BrowserOpenInput, type BrowserProduct, type BrowserRestrictionStatus,
  type BrowserRuntimeDiagnostics, type BrowserSelectionView, type BrowserSettings,
  type BrowserStateView, type BrowserViewport, type InstallManagedBrowserInput, type UpdateBrowserSelectionInput,
} from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import {
  MANAGED_BROWSER_CANDIDATE_ID, MANAGED_BROWSER_VERSION, resolveManagedBrowserCatalogTarget,
  resolveManagedBrowserDownloadUrl, resolveSelkiesDownloadUrl, SELKIES_ARTIFACT,
  STANDARD_CHROME_CANDIDATE_ID, STANDARD_CHROME_EXECUTABLE,
} from './catalog.js'
import type { ManagedBrowserArtifact } from './catalog.js'
import { chromeRestrictionVerifier } from './chrome-restrictions.js'
import { detectSelkies, discoverManagedBrowser, resolveBrowserSelection } from './environment.js'
import type { BrowserDiscovery, DiscoveredBrowserCandidate, SelkiesTarget } from './environment.js'
import { SelkiesMedia } from './selkies.js'
import type { BrowserMedia } from './selkies-stream.js'
import {
  hasLegacyManagedBrowserFiles, installStandardChrome, installStandardSelkies,
  readInstalledManagedBrowser, readStandardBrowserRecord, uninstallStandardBrowser,
} from './installer.js'
import type {
  BrowserInstallProgressEvent, InstallStandardChromeOptions, InstallStandardSelkiesOptions,
  StandardBrowserInstallRecord, UninstallStandardBrowserOptions,
} from './installer.js'
import { BrowserPageSession } from './page-session.js'
import { readBrowserPreferences, resolveBrowserPreferencesFile, writeBrowserPreferences } from './preferences.js'
import type { BrowserPreferences } from './preferences.js'
import { BrowserProfileBlockedError, launchManagedBrowser, managedProfileBlocked } from './process.js'
import type { BrowserDiagnosticLogger, LaunchManagedBrowserOptions, OwnedBrowserProcess } from './process.js'
import { installLinuxAptDependencies } from './system-dependencies.js'
import type { LinuxAptDependencyTarget, LinuxStandardInstallerTarget } from './system-dependencies.js'

const MAX_STATUS_SUBSCRIBERS = 32
const BROWSER_ID = /^[a-z0-9_-]{1,64}$/
const INSTALL_PROGRESS_PUBLISH_MS = 400
const INSTALL_PROGRESS_MIN_DELTA = 2

/** 仅供已确认作用域的受信宿主使用；验证失败没有信号，原生限制失效须立即撤销。 */
type RestrictionVerifier = (instance: OwnedBrowserProcess, version: string) => Promise<AbortSignal | undefined>

/** 宿主负责浏览器探测、进程及媒体装配，测试可注入不依赖真实合成器的实现。 */
export interface ManagedBrowserHost {
  readonly discover: typeof discoverManagedBrowser
  /** 受信宿主只为已隔离的精确候选提供验证器；返回的信号须在原生强制策略失效时立即撤销。 */
  readonly restrictionVerifier?: (candidate: DiscoveredBrowserCandidate) => RestrictionVerifier | undefined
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
  readonly readStandardRecord?: (installPath: string) => StandardBrowserInstallRecord | null
  readonly hasLegacyManagedFiles?: (installPath: string) => boolean
  readonly install?: (options: InstallStandardChromeOptions) => Promise<StandardBrowserInstallRecord>
  readonly installSelkies?: (options: InstallStandardSelkiesOptions) => Promise<StandardBrowserInstallRecord>
  readonly installSystemDependencies?: typeof installLinuxAptDependencies
  readonly uninstall?: (options: UninstallStandardBrowserOptions) => Promise<void> | void
}

const defaultHost: ManagedBrowserHost = {
  discover: discoverManagedBrowser,
  restrictionVerifier: chromeRestrictionVerifier,
  launch: launchManagedBrowser,
  resolveCatalogTarget: () => resolveManagedBrowserCatalogTarget(),
  readStandardRecord: readStandardBrowserRecord,
  hasLegacyManagedFiles: hasLegacyManagedBrowserFiles,
  install: installStandardChrome,
  installSelkies: installStandardSelkies,
  uninstall: uninstallStandardBrowser,
}

interface BrowserSessionOwner {
  readonly process: OwnedBrowserProcess
  readonly session: BrowserPageSession
  readonly media: BrowserMedia
  runtime?: BrowserRuntimeDiagnostics
  policy?: AbortSignal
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
  private idleTimer?: ReturnType<typeof setTimeout>
  private lastActivityAt?: number
  private sweepTimer?: ReturnType<typeof setInterval>
  private epochs = { pageEpoch: 0, leaseEpoch: 0 }
  private current?: BrowserSessionOwner
  private pendingMedia?: BrowserMedia
  private verifying?: AbortController
  private lifecycle?: BrowserLifecycleView
  private restrictions: BrowserRestrictionStatus = 'unconfirmed'

  /** 未移交给浏览器的合成器也必须确认退出，不能在清理失败后丢失句柄。 */
  private get ownsResources(): boolean { return Boolean(this.current || this.pendingMedia) }
  private discovery?: Promise<BrowserDiscovery>
  private starting?: Promise<BrowserStateView>
  private stopping?: Promise<BrowserStateView>
  private installing?: Promise<void>
  private installAbort?: AbortController
  private installStatus: BrowserInstallStatus = 'idle'
  private installSource: BrowserDownloadSource
  private installComponent: BrowserInstallComponent = 'chrome'
  private standardInstaller?: LinuxStandardInstallerTarget
  private pendingSystemDependencies?: LinuxAptDependencyTarget
  private standardRecord: StandardBrowserInstallRecord | null = null
  private legacyManaged = false
  private detectedStandardChromeVersion: string | null = null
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
    this.preferencesFile = resolveBrowserPreferencesFile(paths.configPath)
    this.preferences = readBrowserPreferences(this.preferencesFile)
    this.installSource = this.preferences?.downloadSource ?? settings.downloadSource ?? 'china'
    this.refreshManagedRecord()
    this.selection = {
      browserId: this.preferences?.browserId ?? null,
    }
  }

  /** 诊断快照不暴露宿主路径；进程未开放准入时不返回上一代页面数据。 */
  get state(): BrowserStateView {
    const owner = this.status === 'running' && !this.draining ? this.current : undefined
    const session = owner?.session
    const environment = this.environment
    return {
      status: this.status,
      videoBackend: this.videoBackend,
      supportsTextReplacement: true,
      environment: environment && session && !session.videoAvailable
        ? { ...environment, videoCodecs: [], issues: [...environment.issues, 'video-capture-failed'] }
        : environment,
      selection: this.selection,
      restrictions: owner?.policy && !owner.policy.aborted ? 'verified' : this.restrictions,
      ...(owner?.runtime ? { runtime: { ...owner.runtime, video: owner.session.video } } : {}),
      ...(this.lifecycle ? { lifecycle: this.lifecycle } : {}),
      owner: session?.access.owner ?? { kind: 'idle', epoch: this.epochs.leaseEpoch },
      page: session?.page ?? { epoch: 0, viewport: null },
      viewerCount: session?.access.viewerCount ?? 0,
      install: this.installSnapshot(),
    }
  }

  /** 重新检测不启动浏览器；未通过的宿主仍可继续使用 Gateway 其他业务。 */
  async detect(): Promise<BrowserStateView> {
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.settings.enabled === false || this.ownsResources || this.stopping || this.installing) return this.state
    this.refreshManagedRecord()
    const found = await this.probe()
    if (!this.draining && !this.starting && !this.stopping && !this.ownsResources && !this.installing) {
      const resolved = this.applyDiscovery(found)
      this.status = resolved.target ? 'stopped' : 'unavailable'
      this.publish()
    }
    return this.state
  }

  /** 在线切换默认浏览器并持久化，仅在未运行态允许修改。 */
  async select(input: UpdateBrowserSelectionInput): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.ownsResources || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    if (typeof input.browserId !== 'string' || !BROWSER_ID.test(input.browserId)) {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }

    const found = await this.probe()
    if (this.draining) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.ownsResources || this.installing) throw new BrowserAccessError('BROWSER_BUSY')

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
      if (this.starting || this.stopping || this.ownsResources || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    }
    assertAvailable()
    if (input.source !== undefined && input.source !== 'china' && input.source !== 'global') {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }
    const artifact = this.resolveCatalogTarget()
    if (!artifact) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    const found = await this.probe()
    assertAvailable()
    this.refreshManagedRecord()
    const resolved = this.applyDiscovery(found)
    this.status = resolved.target ? 'stopped' : 'unavailable'
    const installer = this.standardInstaller
    const plan = this.installPlan(artifact)
    if (!plan.length) {
      this.resetInstallState()
      this.publish()
      return this.state
    }
    if (!installer) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    this.installSource = input.source ?? this.installSource
    this.savePreferences({
      ...(this.preferences?.browserId ? { browserId: this.preferences.browserId } : {}),
      downloadSource: this.installSource,
    })
    const controller = new AbortController()
    const depTarget = this.pendingSystemDependencies
    const totalBytes = this.installBytes(artifact, plan)
    this.installAbort = controller
    this.installComponent = plan[0]!
    this.installStatus = plan[0] === 'dependencies' ? 'installing' : 'downloading'
    this.installProgress = plan[0] === 'dependencies' ? null : 0
    this.installDownloadedBytes = plan[0] === 'dependencies' ? null : 0
    this.installTotalBytes = totalBytes > 0 ? totalBytes : null
    this.installErrorCode = null
    this.installing = Promise.resolve().then(() => this.runInstall(artifact, plan, installer, depTarget, controller)).finally(() => {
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

  /** 卸载由 Keiko 标准安装的浏览器与历史私有目录残留，保留持久 Profile 与公共系统依赖。 */
  async uninstall(): Promise<BrowserStateView> {
    if (this.draining || this.settings.enabled === false) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    if (this.starting || this.stopping || this.ownsResources || this.installing) throw new BrowserAccessError('BROWSER_BUSY')
    const hadManagedChrome = Boolean(this.standardRecord?.chrome)
    try {
      const uninstallFn = this.host.uninstall ?? uninstallStandardBrowser
      await uninstallFn({
        installPath: this.paths.browserInstallPath,
        cachePath: this.paths.cachePath,
        installer: this.standardInstaller,
        logger: this.logger,
      })
    } catch (error) {
      this.logger?.log('error', 'ManagedBrowser', '卸载托管浏览器组件失败', { error })
      throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
    }
    this.refreshManagedRecord()
    this.detectedStandardChromeVersion = null
    this.resetInstallState()
    if (this.preferences?.browserId === MANAGED_BROWSER_CANDIDATE_ID
      || (hadManagedChrome && this.preferences?.browserId === STANDARD_CHROME_CANDIDATE_ID)) {
      this.savePreferences({ downloadSource: this.installSource })
    }
    const found = await this.probe()
    if (!this.draining && !this.starting && !this.stopping && !this.ownsResources && !this.installing) {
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
    if (this.ownsResources) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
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
    return this.stopInstance(this.draining ? 'gateway' : 'manual')
  }

  /** 传输层只取得当前正在运行的共享页面，不可访问进程和原始调试通道。 */
  requireSession(): BrowserPageSession {
    if (this.draining || this.status !== 'running' || !this.current) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
    if (!this.current.policy || this.current.policy.aborted) throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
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
    this.verifying?.abort()
    this.installAbort?.abort()
    this.clearTimers()
    if (this.ownsResources || this.starting) {
      this.status = 'stopping'
      this.lifecycle = this.stopSummary('gateway', 'pending')
      this.publish()
    }
    for (const subscriber of this.subscribers) this.closeSubscriber(subscriber)
    void this.current?.session.close().catch(() => undefined)
  }

  private resolveCatalogTarget(): ManagedBrowserArtifact | null {
    return (this.host.resolveCatalogTarget ?? (() => resolveManagedBrowserCatalogTarget()))()
  }

  private refreshManagedRecord(): void {
    this.standardRecord = (this.host.readStandardRecord ?? readStandardBrowserRecord)(this.paths.browserInstallPath)
    this.legacyManaged = (this.host.hasLegacyManagedFiles ?? hasLegacyManagedBrowserFiles)(this.paths.browserInstallPath)
    const legacyVersion = this.legacyManaged ? readInstalledManagedBrowser(this.paths.browserInstallPath)?.record.browserVersion ?? null : null
    this.installedVersion = this.detectedStandardChromeVersion ?? this.standardRecord?.chrome?.browserVersion ?? legacyVersion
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

  /** 规划标准目录安装步骤：Chrome `.deb` 通过 APT 一并补齐依赖；若标准 Chrome 已装齐仅缺宿主依赖则单独补齐。 */
  private installPlan(target: ManagedBrowserArtifact): BrowserInstallComponent[] {
    const steps: BrowserInstallComponent[] = []
    const needsChrome = !this.settings.executablePath && this.detectedStandardChromeVersion !== target.version
    if (needsChrome) {
      steps.push('chrome')
    } else if (target.platform === 'linux64' && this.pendingSystemDependencies?.packages.length) {
      steps.push('dependencies')
    }
    if (target.platform === 'linux64' && !this.settings.selkies?.executablePath
      && this.environment?.issues.some(issue => issue === 'selkies-not-found' || issue === 'selkies-version-unsupported' || issue === 'selkies-probe-failed')) {
      steps.push('selkies')
    }
    return steps
  }

  private installBytes(target: ManagedBrowserArtifact, steps: readonly BrowserInstallComponent[]): number {
    return steps.reduce((sum, step) => {
      if (step === 'chrome') return sum + target.size
      if (step === 'selkies') return sum + SELKIES_ARTIFACT.size
      return sum
    }, 0)
  }

  private installSnapshot(): BrowserInstallStateView {
    const target = this.resolveCatalogTarget()
    const hasInstaller = this.environment === null || Boolean(this.standardInstaller)
    const supported = this.settings.enabled !== false && target !== null && hasInstaller && (!this.settings.executablePath
      || (target.platform === 'linux64' && (!this.settings.selkies?.executablePath || Boolean(this.pendingSystemDependencies?.packages.length))))
    const pending = supported ? this.installPlan(target) : []
    const plannedBytes = supported && pending.length ? this.installBytes(target, pending) : 0
    return {
      status: this.installStatus,
      ...(this.installStatus !== 'idle' ? { component: this.installComponent } : {}),
      pending,
      managed: Boolean(this.standardRecord?.chrome || this.standardRecord?.selkies || this.legacyManaged),
      source: this.installSource,
      customSourceConfigured: this.settings.downloadBaseUrl !== undefined,
      supported,
      targetVersion: supported && !this.settings.executablePath ? target.version : null,
      targetBytes: this.installTotalBytes ?? (plannedBytes > 0 ? plannedBytes : null),
      installedVersion: this.installedVersion,
      progress: this.installProgress,
      downloadedBytes: this.installDownloadedBytes,
      totalBytes: this.installTotalBytes,
      errorCode: this.installErrorCode,
    }
  }

  /** 每个组件单独校验并标准安装到系统目录。已完成的步骤留给重试复用，进度按整个任务的字节数汇总。 */
  private async runInstall(
    artifact: ManagedBrowserArtifact,
    steps: readonly BrowserInstallComponent[],
    installer: LinuxStandardInstallerTarget,
    depTarget: LinuxAptDependencyTarget | undefined,
    controller: AbortController,
  ): Promise<void> {
    const { signal } = controller
    const total = this.installBytes(artifact, steps)
    let completed = 0
    let completedSteps = 0
    let lastPublishedAt = performance.now()
    let lastPublishedPercent = 0
    try {
      for (const step of steps) {
        signal.throwIfAborted()
        if (step === 'dependencies') {
          if (!depTarget?.packages.length) {
            this.logger?.log('error', 'ManagedBrowser', '托管浏览器系统依赖安装计划为空', { steps })
            throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
          }
          this.installComponent = 'dependencies'
          this.installStatus = 'installing'
          this.installProgress = null
          this.installDownloadedBytes = null
          this.publish()
          const installDeps = this.host.installSystemDependencies ?? installLinuxAptDependencies
          await installDeps(depTarget, { signal, logger: this.logger })
          completedSteps += 1
          signal.throwIfAborted()
          continue
        }
        const size = step === 'chrome' ? artifact.size : SELKIES_ARTIFACT.size
        const onProgress = (event: BrowserInstallProgressEvent) => {
          if (signal.aborted) return
          const phaseChanged = this.installComponent !== step || this.installStatus !== event.status
          this.installComponent = step
          this.installStatus = event.status
          if (event.status === 'installing') {
            this.installDownloadedBytes = null
            this.installProgress = null
            if (phaseChanged) this.publish()
            return
          }
          this.installDownloadedBytes = completed + (event.downloadedBytes ?? size)
          this.installProgress = total > 0 ? Math.floor(this.installDownloadedBytes * 100 / total) : 100
          const now = performance.now()
          if (phaseChanged || this.installProgress - lastPublishedPercent >= INSTALL_PROGRESS_MIN_DELTA
            || now - lastPublishedAt >= INSTALL_PROGRESS_PUBLISH_MS) {
            lastPublishedPercent = this.installProgress
            lastPublishedAt = now
            this.publish()
          }
        }
        onProgress({ status: 'downloading', downloadedBytes: 0, totalBytes: size, progress: 0 })
        const options = {
          installPath: this.paths.browserInstallPath,
          installer,
          signal,
          onProgress,
          logger: this.logger,
        }
        if (step === 'selkies') {
          const install = this.host.installSelkies ?? installStandardSelkies
          this.standardRecord = await install({
            ...options,
            url: resolveSelkiesDownloadUrl(this.installSource, this.settings.downloadBaseUrl),
            verify: async executablePath => Boolean((await detectSelkies({ settings: { executablePath } })).target),
          })
        } else {
          const install = this.host.install ?? installStandardChrome
          const url = resolveManagedBrowserDownloadUrl(artifact, this.installSource, this.settings.downloadBaseUrl)
          this.standardRecord = await install({ ...options, url, artifact })
        }
        completed += size
        completedSteps += 1
        signal.throwIfAborted()
      }
      this.refreshManagedRecord()
      const found = await this.probe()
      signal.throwIfAborted()
      if ((steps.includes('chrome') || steps.includes('dependencies')) && found.environment.issues.includes('missing-shared-libraries')) {
        const component = steps.includes('chrome') ? 'chrome' : 'dependencies'
        this.installComponent = component
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器安装后仍缺失共享库', {
          component,
          steps,
          missingLibraries: found.environment.missingLibraries ?? [],
          issues: found.environment.issues,
        })
        throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
      }
      if (steps.includes('chrome') && !found.candidates.some(item =>
        item.view.id === STANDARD_CHROME_CANDIDATE_ID
        && item.executable === STANDARD_CHROME_EXECUTABLE
        && item.view.version === artifact.version)) {
        this.installComponent = 'chrome'
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器安装后未检测到预期版本标准 Chrome', {
          expectedId: STANDARD_CHROME_CANDIDATE_ID,
          expectedExecutable: STANDARD_CHROME_EXECUTABLE,
          expectedVersion: artifact.version,
          candidates: found.candidates.map(item => ({
            id: item.view.id,
            version: item.view.version,
            executable: item.executable,
          })),
          rejected: found.environment.host?.rejected ?? [],
          issues: found.environment.issues,
        })
        throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
      }
      if (steps.includes('selkies') && !found.selkies) {
        this.installComponent = 'selkies'
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器安装后未检测到可用 Selkies', {
          selkies: found.environment.selkies ?? null,
          issues: found.environment.issues,
        })
        throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
      }
      if ((steps.includes('chrome') || (steps.includes('dependencies') && (!this.preferences?.browserId || this.preferences.browserId === MANAGED_BROWSER_CANDIDATE_ID)))
        && found.candidates.some(item => item.view.id === STANDARD_CHROME_CANDIDATE_ID)) {
        this.savePreferences({ browserId: STANDARD_CHROME_CANDIDATE_ID, downloadSource: this.installSource })
      }
      this.status = this.applyDiscovery(found).target ? 'stopped' : 'unavailable'
      this.resetInstallState()
    } catch (error) {
      const failedStep = this.installComponent
      this.resetInstallState()
      this.refreshManagedRecord()
      if (completedSteps > 0 && !this.draining) {
        const found = await this.probe().catch(() => null)
        if (found) this.status = this.applyDiscovery(found).target ? 'stopped' : 'unavailable'
      }
      if (!signal.aborted && !this.draining) {
        const errorCode = error instanceof BrowserAccessError ? error.code : 'BROWSER_INSTALL_FAILED'
        this.installStatus = 'failed'
        this.installComponent = failedStep
        this.installErrorCode = errorCode
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器安装失败', {
          component: failedStep,
          errorCode,
          steps,
          completedSteps,
          source: this.installSource,
          ...(error instanceof BrowserAccessError ? {} : { error }),
        })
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

  /** 离线只判断能否进入验证阶段，实际生效结果严格绑定到启动后的进程。 */
  private applyDiscovery(found: BrowserDiscovery) {
    this.standardInstaller = found.standardInstaller
    this.pendingSystemDependencies = found.systemDependencies?.packages.length ? found.systemDependencies : undefined
    const standardChrome = found.candidates.find(item =>
      item.view.id === STANDARD_CHROME_CANDIDATE_ID
      && item.executable === STANDARD_CHROME_EXECUTABLE)
    this.detectedStandardChromeVersion = standardChrome?.view.version ?? null
    this.refreshManagedRecord()
    const resolved = resolveBrowserSelection(found, this.settings.executablePath ? {} : this.preferredSelection())
    // 未安装时同样报告宿主能力，避免用户反复安装组件来解决策略验证问题。
    const { environment } = resolved
    const missingVerifier = environment.platform === 'linux' && environment.arch === 'x64'
      && !this.host.restrictionVerifier
    this.environment = missingVerifier
      ? { ...environment, issues: [...environment.issues, 'browser-restriction-verifier-unavailable'] }
      : environment
    this.selection = resolved.selection
    const selected = found.candidates.find(item => item.view.id === resolved.selection.browserId)
    const { target } = resolved
    const verify = selected && this.host.restrictionVerifier?.(selected)
    const baseline = selected?.view.id === STANDARD_CHROME_CANDIDATE_ID
      && selected.executable === STANDARD_CHROME_EXECUTABLE
      && selected.view.product === 'chrome' && selected.view.version === MANAGED_BROWSER_VERSION
    this.restrictions = found.environment.platform !== 'linux' || found.environment.arch !== 'x64'
      || (selected && !verify && !baseline) ? 'unsupported' : 'unconfirmed'
    if (found.environment.platform === 'linux' && !this.ownsResources && managedProfileBlocked(this.paths)) {
      this.lifecycle = this.stopSummary('profile-blocked', 'unconfirmed')
      return { target: undefined, verify: undefined }
    }
    if (this.lifecycle?.reason === 'profile-blocked') this.lifecycle = undefined
    const isolationBlocked = environment.issues.some(issue =>
      issue === 'browser-policy-isolation-unavailable' || issue === 'browser-policy-conflict')
    return { target: verify && !isolationBlocked && this.restrictions !== 'unsupported' ? target : undefined, verify }
  }

  private probe(): Promise<BrowserDiscovery> {
    if (this.discovery) return this.discovery
    const { executablePath, selkies } = this.settings
    const query = this.host.discover(
      executablePath,
      executablePath ? undefined : this.paths.browserInstallPath,
      { settings: selkies, stateHome: path.join(this.paths.cachePath, 'selkies') },
    )
    return this.discovery = query.finally(() => { this.discovery = undefined })
  }

  /** 验证超时或停止直接拒绝准入；迟到的信号不能使已回收的实例复活。 */
  private async verifyRestrictions(
    verify: RestrictionVerifier,
    instance: OwnedBrowserProcess,
    version: string,
  ): Promise<AbortSignal | undefined> {
    const cancelled = this.verifying = new AbortController()
    const timeout = setTimeout(() => cancelled.abort(), 5000)
    timeout.unref()
    const cancel = () => cancelled.abort()
    instance.signal.addEventListener('abort', cancel, { once: true })
    try {
      const aborted = new Promise<undefined>(resolve => cancelled.signal.addEventListener('abort', () => resolve(undefined), { once: true }))
      return await Promise.race([aborted, verify(instance, version)])
    } catch { return undefined }
    finally {
      clearTimeout(timeout)
      instance.signal.removeEventListener('abort', cancel)
      this.verifying = undefined
    }
  }

  private async open(initialViewport: BrowserViewport): Promise<BrowserStateView> {
    let acceptingMedia = true
    try {
      const found = await this.probe()
      const resolved = this.applyDiscovery(found)
      const target = resolved.target
      if (!target || !resolved.verify || !found.selkies || this.draining || this.stopping) {
        throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      }

      const ownerHolder: { current?: BrowserSessionOwner } = {}
      let startupMediaFailed = false
      const failed = (reason: 'browser-interrupted' | 'selkies-interrupted' | 'policy-lost') => {
        const currentOwner = ownerHolder.current
        if (!currentOwner || this.current !== currentOwner) return
        currentOwner.failed = true
        this.verifying?.abort()
        if (this.status === 'running') void this.stopInstance(reason).catch(() => undefined)
      }
      const mediaFailed = (issue: BrowserEnvironmentIssue) => {
        if (!acceptingMedia || this.draining || this.stopping) return
        const currentOwner = ownerHolder.current
        if (currentOwner) {
          if (this.current !== currentOwner || currentOwner.failed) return
          if (this.environment && !this.environment.issues.includes(issue)) {
            this.environment = { ...this.environment, videoCodecs: [], issues: [...this.environment.issues, issue] }
          }
          failed('selkies-interrupted')
          return
        }
        startupMediaFailed = true
        if (this.environment && !this.environment.issues.includes(issue)) {
          this.environment = { ...this.environment, videoCodecs: [], issues: [...this.environment.issues, issue] }
        }
      }

      // 原生 Wayland 模式下须先拉起 Selkies 合成器产生私有 wayland-0 套接字，再启动浏览器接入。
      const media = this.pendingMedia = this.host.createMedia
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
          onActivity: () => this.recordActivity(),
          logger: this.logger,
        },
        this.epochs,
      )
      const owner: BrowserSessionOwner = { process, session, media, failed: false }
      ownerHolder.current = owner
      this.current = owner
      this.pendingMedia = undefined

      process.signal.addEventListener('abort', () => {
        if (this.current === owner && this.status === 'running' && !owner.failed && !this.stopping) {
          const reason: unknown = process.signal.reason
          this.logger?.log('error', 'ManagedBrowser', '托管浏览器进程运行中异常退出，正在回收实例', {
            reason: reason instanceof Error ? reason.message : String(reason ?? 'unknown'),
            ...(process.failureDetail ? { detail: process.failureDetail } : {}),
          })
        }
        failed('browser-interrupted')
      }, { once: true })

      if (process.signal.aborted || this.draining || this.stopping || startupMediaFailed || owner.failed) {
        throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      }
      const info = await process.verify()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      const policy = await this.verifyRestrictions(resolved.verify, process, info.version)
      if (!policy || policy.aborted) {
        if (!this.stopping && !this.draining && !owner.failed && this.environment) {
          this.environment = { ...this.environment, issues: [...this.environment.issues, 'browser-policy-verification-failed'] }
        }
        throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      }
      owner.policy = policy
      if (policy !== process.signal) policy.addEventListener('abort', () => failed('policy-lost'), { once: true, signal: process.signal })
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      session.bindMedia(media)
      await session.start()
      if (this.draining || this.stopping || owner.failed) throw new BrowserAccessError('BROWSER_PROCESS_FAILED')
      const { view } = target.candidate
      owner.runtime = {
        product: view.product, source: view.managed ? 'managed' : view.id === 'custom' ? 'custom' : 'system',
        version: info.version, language: info.language, sandbox: info.sandbox, profile: info.profile,
        compositing: 'unknown', wayland: 'ready', video: 'waiting',
      }
      this.lifecycle = undefined
      this.lastActivityAt = performance.now()
      this.status = 'running'
      // 只在本代就绪后软探测一次，超时或迟到不得影响视频、输入和后续实例。
      if (process.readCompositing) void process.readCompositing().then(compositing => {
        if (this.current !== owner || this.status !== 'running' || !owner.runtime || compositing === 'unknown') return
        owner.runtime = { ...owner.runtime, compositing }
        this.publish()
      }).catch(() => undefined)
      this.sweepTimer = setInterval(() => session.access.sweep(), 1000)
      this.sweepTimer.unref()
      this.publish()
      return this.state
    } catch (cause) {
      acceptingMedia = false
      const blocked = cause instanceof BrowserProfileBlockedError || this.lifecycle?.reason === 'profile-blocked'
      const unavailable = cause instanceof BrowserAccessError && cause.code === 'BROWSER_NOT_AVAILABLE'
      this.logger?.log('error', 'ManagedBrowser', '托管浏览器启动失败', {
        code: unavailable ? 'BROWSER_NOT_AVAILABLE' : 'BROWSER_PROCESS_FAILED', cause,
      })
      if (!this.stopping) {
        let cleanup: BrowserLifecycleView['cleanup'] = blocked ? 'unconfirmed' : 'complete'
        try { await this.releaseCurrent() }
        catch (error) {
          cleanup = 'failed'
          this.logger?.log('error', 'ManagedBrowser', '托管浏览器启动失败后的进程回收失败', { error })
        }
        if (!this.stopping) {
          this.lifecycle = this.stopSummary(blocked ? 'profile-blocked' : this.draining ? 'gateway' : 'startup-failed', cleanup)
          this.status = this.draining && cleanup === 'complete' ? 'stopped'
            : unavailable && cleanup !== 'failed' ? 'unavailable' : 'error'
          this.publish()
        }
      }
      throw new BrowserAccessError(unavailable ? 'BROWSER_NOT_AVAILABLE' : 'BROWSER_PROCESS_FAILED')
    }
  }

  /** 只描述持久目录的保留策略，不推断未落盘内容、恢复标签或站点会话。 */
  private stopSummary(reason: BrowserLifecycleView['reason'], cleanup: BrowserLifecycleView['cleanup']): BrowserLifecycleView {
    return {
      reason, cleanup,
      profile: reason === 'profile-blocked' || reason === 'startup-failed' ? 'unknown' : 'retained',
      canRestart: cleanup === 'complete' && !this.draining && reason !== 'profile-blocked',
    }
  }

  private stopInstance(reason: BrowserLifecycleView['reason']): Promise<BrowserStateView> {
    if (this.stopping) return this.stopping
    if (!this.starting && !this.ownsResources) return Promise.resolve(this.state)
    this.clearTimers()
    this.verifying?.abort()
    const failed = reason === 'browser-interrupted' || reason === 'selkies-interrupted' || reason === 'policy-lost'
    const cause = this.lifecycle?.cleanup === 'failed' ? this.lifecycle.reason : reason
    this.lifecycle = this.stopSummary(cause, 'pending')
    this.status = 'stopping'
    this.stopping = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined)
      try {
        await this.releaseCurrent()
        this.lifecycle = this.stopSummary(cause, cause === 'profile-blocked' ? 'unconfirmed' : 'complete')
        this.status = failed ? 'error' : 'stopped'
      } catch (error) {
        this.logger?.log('error', 'ManagedBrowser', '托管浏览器进程回收失败', { reason, error })
        this.lifecycle = this.stopSummary(cause, 'failed')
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
    if (owner) {
      await owner.session.close().catch(() => undefined)
      this.epochs = { pageEpoch: owner.session.page.epoch, leaseEpoch: owner.session.access.owner.epoch }
      // 浏览器进程组退出、Profile 落盘之后才允许停止 Wayland 合成器。失败时保留所有权供重试。
      await owner.process.close()
      this.pendingMedia = owner.media
      this.current = undefined
    }
    await this.pendingMedia?.close()
    this.pendingMedia = undefined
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

  /** 空闲自动关闭的统一阻断检查；未来接入 Agent 浏览器占用时可直接在此汇入。 */
  private isIdleShutdownBlocked(): boolean {
    return this.draining || this.status !== 'running' || !this.current
  }

  /** 记录一次有效浏览器操作；仅刷新单调时钟，由懒重排定时器在到期时按最新时间顺延。 */
  private recordActivity(): void {
    if (this.isIdleShutdownBlocked()) return
    this.lastActivityAt = performance.now()
  }

  private updateIdleTimer(): void {
    if (this.isIdleShutdownBlocked()) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
      this.lastActivityAt = undefined
      return
    }
    if (this.idleTimer) return
    const lastActivity = this.lastActivityAt ??= performance.now()
    const remaining = lastActivity + BROWSER_IDLE_SHUTDOWN_MS - performance.now()
    if (remaining <= 0) {
      void this.stopInstance('idle').catch(() => undefined)
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.isIdleShutdownBlocked()) return
      const deadline = (this.lastActivityAt ?? performance.now()) + BROWSER_IDLE_SHUTDOWN_MS
      if (performance.now() >= deadline) void this.stopInstance('idle').catch(() => undefined)
      else this.updateIdleTimer()
    }, Math.max(1, Math.min(remaining, 2_147_483_647)))
    this.idleTimer.unref()
  }

  private clearTimers(): void {
    clearInterval(this.sweepTimer)
    clearTimeout(this.idleTimer)
    this.sweepTimer = this.idleTimer = undefined
    this.lastActivityAt = undefined
  }
}
