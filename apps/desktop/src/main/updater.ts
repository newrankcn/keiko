import type { KeyObject } from 'node:crypto'
import { rmSync } from 'node:fs'
import path from 'node:path'
import { app, autoUpdater as electronNativeUpdater, shell } from 'electron'
import electronUpdater, { type UpdateInfo } from 'electron-updater'
import {
  KEIKO_DESKTOP_UPDATE_TARGETS,
  readKeikoDesktopUpdatePublicKey,
  type KeikoDesktopUpdateArtifact,
  type KeikoDesktopUpdateTarget,
} from '@keiko/protocol/desktop-update'
import {
  compareKeikoVersions,
  type KeikoDesktopSigningMode,
  type KeikoDesktopUpdateInstallMode,
  type KeikoDesktopUpdateState,
  type KeikoDistributionSourceId,
  type KeikoUpdateChannel,
} from '@keiko/protocol/gateway'
import type { DesktopSettingsStore } from './settings.js'
import {
  inspectDesktopInstallation, prepareDesktopInstall, UnsupportedDesktopInstallation,
  type DesktopInstallationContext, type PreparedDesktopInstall,
} from './update-installation.js'
import { downloadDesktopUpdate, fetchDesktopUpdateManifest, GITHUB_RELEASES_PAGE, OSS_DESKTOP_FEED_BASE, takeDesktopUpdateResult } from './update-transfer.js'

// electron-vite 只在构建时注入，运行时不读取环境变量中的公钥。
declare const __KEIKO_DESKTOP_UPDATE_PUBLIC_KEY__: string
const { autoUpdater } = electronUpdater
// Node Fetch 的手动跳转返回 Location，由独立更新器逐跳验证。
const fetchUpdate = globalThis.fetch

interface DesktopUpdaterActions {
  confirmInstall: (version: string) => Promise<boolean>
  installAfterStop: (finish: (allowQuit: () => void) => Promise<void>) => Promise<void>
}

/** 管理桌面更新候选；渲染进程只能操作已选源、版本及主进程核验的候选。 */
export class DesktopUpdater {
  private state: KeikoDesktopUpdateState
  private readonly listeners = new Set<(state: KeikoDesktopUpdateState) => void>()
  private readonly independent?: { key: KeyObject; target: KeikoDesktopUpdateTarget }
  private readonly defaultMode: KeikoDesktopUpdateInstallMode
  private artifact?: KeikoDesktopUpdateArtifact
  private downloadedFile?: string
  private keepDownloadedFile = false

  constructor(
    private readonly currentVersion: string,
    signingMode: KeikoDesktopSigningMode,
    private readonly isPackaged: boolean,
    private readonly settings: DesktopSettingsStore,
    private readonly installation: DesktopInstallationContext,
    private readonly actions: DesktopUpdaterActions,
  ) {
    const target = KEIKO_DESKTOP_UPDATE_TARGETS.find((item) => item === `${process.platform}-${process.arch}`)
    const key = __KEIKO_DESKTOP_UPDATE_PUBLIC_KEY__
    if (isPackaged && signingMode === 'unsigned' && key && target) {
      this.independent = { key: readKeikoDesktopUpdatePublicKey(key), target }
    }
    this.defaultMode = isPackaged && signingMode === 'signed' ? 'native' : this.independent ? 'verified' : 'manual'
    const prefs = settings.getPreferences()
    const error = isPackaged ? takeDesktopUpdateResult(installation.userData) : undefined
    this.state = {
      status: error ? 'error' : 'idle',
      currentVersion,
      signingMode,
      installMode: this.defaultMode,
      channel: prefs.updateChannel,
      source: prefs.updateSource,
      error,
    }
    if (isPackaged) {
      autoUpdater.autoDownload = false
      autoUpdater.autoInstallOnAppQuit = false
      autoUpdater.disableWebInstaller = true
      autoUpdater.on('download-progress', (progress) => {
        if (this.state.installMode === 'native' && this.state.status === 'downloading') this.emitProgress(progress.percent)
      })
      // 检查和下载的拒绝由各自操作处理；原生重启另订阅该事件等待交接。
      autoUpdater.on('error', () => undefined)
    }
  }

  getState(): KeikoDesktopUpdateState { return { ...this.state } }

  subscribe(listener: (state: KeikoDesktopUpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 切换源或通道会立即废弃已下载候选；进行中不接收新的配置。 */
  setFeedConfig(input: { channel?: KeikoUpdateChannel; source?: KeikoDistributionSourceId }): KeikoDesktopUpdateState {
    if (this.busy()) return this.getState()
    const prefs = this.settings.updatePreferences({
      ...(input.channel ? { updateChannel: input.channel } : {}),
      ...(input.source ? { updateSource: input.source } : {}),
    })
    if (prefs.updateChannel !== this.state.channel || prefs.updateSource !== this.state.source) {
      this.clearCandidate()
      this.emit({ status: 'idle', channel: prefs.updateChannel, source: prefs.updateSource, checkedAt: undefined })
    }
    return this.getState()
  }

  /** 开发态不联网；独立验签清单无效时不回退到不可信安装。 */
  async checkForUpdates(): Promise<KeikoDesktopUpdateState> {
    if (this.busy()) return this.getState()
    this.clearCandidate()
    this.emit({ status: 'checking' })
    try {
      if (!this.isPackaged) this.emit({ status: 'not-available', latestVersion: this.currentVersion })
      else if (!this.independent || !(await this.checkVerifiedFeed(this.independent))) {
        await this.checkLegacyFeed(this.defaultMode === 'native' ? 'native' : 'manual')
      }
    } catch (error) {
      this.emit({ status: 'error', error: errorMessage(error, '检查桌面更新失败，请稍后重试。') })
    } finally { this.emit({ checkedAt: new Date().toISOString() }) }
    return this.getState()
  }

  /** 下载成功只代表可供确认安装；普通退出时不触发安装。 */
  async downloadUpdate(): Promise<void> {
    if (this.state.status !== 'available' || !this.state.latestVersion || !this.isPackaged) return
    const { installMode, source, latestVersion } = this.state
    if (installMode === 'manual') return this.openDownloadPage()
    this.emit({ status: 'downloading', progressPercent: 0, error: undefined })
    try {
      if (installMode === 'verified') {
        if (!this.artifact) throw new Error('当前没有已验签的桌面更新候选。')
        this.downloadedFile = await downloadDesktopUpdate(source, latestVersion, this.artifact, this.installation.userData, fetchUpdate,
          (progress) => this.emitProgress(progress))
      } else await autoUpdater.downloadUpdate()
      this.emit({ status: 'downloaded', progressPercent: 100 })
    } catch (error) {
      this.emit({ status: 'available', progressPercent: undefined, error: errorMessage(error, '下载桌面更新失败，请重试。') })
    }
  }

  /** 仅在主进程确认、验签候选准备以及受管 Gateway 停机之后允许安装交接。 */
  async quitAndInstall(): Promise<void> {
    if (this.state.status !== 'downloaded' || !this.state.latestVersion || !this.isPackaged) return
    const { installMode, latestVersion } = this.state
    if (installMode === 'manual') return
    this.emit({ status: 'installing', error: undefined })
    let prepared: PreparedDesktopInstall | undefined
    try {
      if (!await this.actions.confirmInstall(latestVersion)) {
        this.emit({ status: 'downloaded' })
        return
      }
      if (installMode === 'native') {
        await this.actions.installAfterStop(quitWithNativeUpdater)
        return
      }
      if (!this.downloadedFile || !this.artifact) throw new Error('没有已校验的更新文件，请重新下载。')
      const candidate = await prepareDesktopInstall(this.installation, this.downloadedFile, latestVersion, this.artifact,
        () => { this.keepDownloadedFile = true })
      prepared = candidate
      await this.actions.installAfterStop(async (allowQuit) => {
        await candidate.handoff()
        allowQuit()
        app.quit()
      })
    } catch (error) {
      const canRetryInstall = installMode === 'native' || (prepared !== undefined && !this.keepDownloadedFile)
      if (!canRetryInstall) this.discardDownload()
      const message = errorMessage(error, '未能安装桌面更新，请重试。')
      this.emit({
        status: canRetryInstall ? 'downloaded' : 'available',
        ...(error instanceof UnsupportedDesktopInstallation ? { installMode: 'manual' } : {}),
        error: message,
      })
      // 停机失败时业务窗口可能已切换到壳层诊断；托盘同样能重试。
    } finally {
      await prepared?.discard().catch((error: unknown) => console.error('[desktop update] 暂存清理失败', error))
    }
  }

  /** 手动入口只打开预设发行源；版本来自已验证候选或安全的版本信息。 */
  async openDownloadPage(): Promise<void> {
    try { await shell.openExternal(this.downloadUrl(this.state.latestVersion)) }
    catch { this.emit({ error: '无法打开下载页面。' }) }
  }

  /** 不动已交给平台安装器的文件；失败安装需要保留同版 EXE 供修复。 */
  dispose(): void { this.discardDownload() }

  private async checkVerifiedFeed(independent: NonNullable<DesktopUpdater['independent']>): Promise<boolean> {
    const manifest = await fetchDesktopUpdateManifest(this.state.source, this.state.channel, independent.key, fetchUpdate)
    if (!manifest) return false
    if (compareKeikoVersions(manifest.version, this.currentVersion) <= 0) {
      this.emit({ status: 'not-available', latestVersion: this.currentVersion })
      return true
    }
    let reason: string | undefined
    try { await inspectDesktopInstallation(this.installation) }
    catch (error) { reason = errorMessage(error, '无法确认安装位置。') }
    this.artifact = manifest.artifacts[independent.target]
    this.emit({ status: 'available', installMode: reason ? 'manual' : 'verified', latestVersion: manifest.version,
      downloadUrl: this.downloadUrl(manifest.version), ...(reason ? { error: reason } : {}) })
    return true
  }

  private async checkLegacyFeed(installMode: 'native' | 'manual'): Promise<void> {
    const { channel, source } = this.state
    const feedChannel = channel === 'stable' ? 'latest' : channel
    autoUpdater.channel = feedChannel
    // electron-updater 的 channel setter 会重开 allowDowngrade，必须在设置通道后关闭。
    autoUpdater.allowDowngrade = false
    autoUpdater.allowPrerelease = channel !== 'stable'
    if (source === 'newrankcn') {
      autoUpdater.setFeedURL({ provider: 'generic', url: `${OSS_DESKTOP_FEED_BASE}/${channel}`, channel: feedChannel })
    } else {
      autoUpdater.setFeedURL({ provider: 'github', owner: 'newrankcn', repo: 'keiko',
        releaseType: channel === 'stable' ? 'release' : 'prerelease' })
    }
    const result = await autoUpdater.checkForUpdates()
    const info = result?.updateInfo
    if (!result?.isUpdateAvailable || !info || compareKeikoVersions(info.version, this.currentVersion) <= 0) {
      this.emit({ status: 'not-available', installMode, latestVersion: this.currentVersion })
      return
    }
    this.emit({ status: 'available', installMode, latestVersion: info.version, releaseDate: info.releaseDate,
      releaseNotes: formatReleaseNotes(info.releaseNotes), downloadUrl: this.downloadUrl(info.version) })
  }

  private busy(): boolean {
    return this.state.status === 'checking' || this.state.status === 'downloading' || this.state.status === 'installing'
  }

  private discardDownload(): void {
    if (this.downloadedFile && !this.keepDownloadedFile) {
      try { rmSync(path.dirname(this.downloadedFile), { recursive: true, force: true }) }
      catch (error) { console.error('[desktop update] 下载清理失败', error) }
    }
    this.downloadedFile = undefined
    this.keepDownloadedFile = false
  }

  private clearCandidate(): void {
    this.discardDownload()
    this.artifact = undefined
    this.emit({ installMode: this.defaultMode, latestVersion: undefined, releaseDate: undefined,
      releaseNotes: undefined, downloadUrl: undefined, progressPercent: undefined, error: undefined })
  }

  private downloadUrl(version?: string): string {
    if (!version) return this.state.channel === 'stable' ? `${GITHUB_RELEASES_PAGE}/latest` : GITHUB_RELEASES_PAGE
    const safe = encodeURIComponent(version)
    if (this.state.source === 'newrankcn' && (process.arch === 'arm64' || process.arch === 'x64')) {
      const filename = process.platform === 'darwin' ? `Keiko-${safe}-darwin-${process.arch}.dmg`
        : process.platform === 'win32' ? `Keiko-${safe}-win32-${process.arch}-setup.exe` : null
      if (filename) return `${OSS_DESKTOP_FEED_BASE}/${safe}/${filename}`
    }
    return `${GITHUB_RELEASES_PAGE}/tag/v${safe}`
  }

  private emitProgress(progress: number): void {
    const percent = Math.max(0, Math.min(100, Math.round(progress)))
    if (Number.isFinite(percent) && percent !== this.state.progressPercent) this.emit({ progressPercent: percent })
  }

  private emit(patch: Partial<KeikoDesktopUpdateState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) {
      try { listener(this.getState()) } catch { /* 单个订阅方异常不影响状态广播。 */ }
    }
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

/** 继续使用原生平台签名路径；原生 updater 报错时通知主进程恢复旧窗口。 */
async function quitWithNativeUpdater(allowQuit: () => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onQuit = () => { cleanup(); allowQuit(); resolve() }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const cleanup = () => {
      electronNativeUpdater.removeListener('before-quit-for-update', onQuit)
      autoUpdater.removeListener('error', onError)
    }
    electronNativeUpdater.once('before-quit-for-update', onQuit)
    autoUpdater.once('error', onError)
    try { autoUpdater.quitAndInstall(false, true) }
    catch (error) { cleanup(); reject(error) }
  })
}

function formatReleaseNotes(notes: UpdateInfo['releaseNotes']): string | undefined {
  if (typeof notes === 'string') return notes.trim() || undefined
  if (Array.isArray(notes)) {
    const joined = notes.map((entry) => (typeof entry.note === 'string' ? entry.note.trim() : '')).filter(Boolean).join('\n\n')
    return joined || undefined
  }
  return undefined
}
