import { shell } from 'electron'
import electronUpdater, { type UpdateInfo } from 'electron-updater'
import type {
  KeikoDesktopSigningMode,
  KeikoDesktopUpdateState,
  KeikoDistributionSourceId,
  KeikoUpdateChannel,
} from '@keiko/protocol/gateway'
import { isSafeExternalUrl } from './navigation-guard.js'
import type { DesktopSettingsStore } from './settings.js'

const { autoUpdater } = electronUpdater

const GITHUB_RELEASES_PAGE = 'https://github.com/newrankcn/keiko/releases'
const OSS_DESKTOP_FEED_BASE = 'https://niop-github-obj.newrank.cn/keiko/desktop'

/**
 * 桌面原生更新器（基于 electron-updater）：
 * - 同时支持 GitHub Releases 与 Newrank 阿里云 OSS 国内镜像，以及 stable / beta / alpha 通道；
 * - signed 模式下支持后台差分下载 + 协调 Gateway 优雅停机后 quitAndInstall；
 * - unsigned 模式下正常检查新版本并展示更新说明，点击更新引导打开下载页手动覆盖安装（避免 Squirrel.Mac 无证书报错）。
 */
export class DesktopUpdater {
  private state: KeikoDesktopUpdateState
  private readonly listeners = new Set<(state: KeikoDesktopUpdateState) => void>()
  private installing = false

  constructor(
    private readonly currentVersion: string,
    private readonly signingMode: KeikoDesktopSigningMode,
    private readonly isPackaged: boolean,
    private readonly settings: DesktopSettingsStore,
    private readonly beforeQuitForInstall: () => Promise<void>,
  ) {
    const prefs = this.settings.getPreferences()
    this.state = {
      status: 'idle',
      currentVersion,
      signingMode,
      channel: prefs.updateChannel,
      source: prefs.updateSource,
    }
    this.configureUpdater()
  }

  getState(): KeikoDesktopUpdateState {
    return { ...this.state }
  }

  subscribe(listener: (state: KeikoDesktopUpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 更新通道或发行源切换后立即同步 feed 配置。 */
  setFeedConfig(input: { channel?: KeikoUpdateChannel; source?: KeikoDistributionSourceId }): KeikoDesktopUpdateState {
    const nextPrefs = this.settings.updatePreferences({
      ...(input.channel ? { updateChannel: input.channel } : {}),
      ...(input.source ? { updateSource: input.source } : {}),
    })
    this.applyFeedUrl(nextPrefs.updateSource, nextPrefs.updateChannel)
    this.emit({
      status: 'idle',
      channel: nextPrefs.updateChannel,
      source: nextPrefs.updateSource,
      latestVersion: undefined,
      releaseDate: undefined,
      releaseNotes: undefined,
      downloadUrl: undefined,
      progressPercent: undefined,
      error: undefined,
    })
    return this.getState()
  }

  /** 检查是否有可用新版本；开发态不访问远端直接返回当前状态。 */
  async checkForUpdates(): Promise<KeikoDesktopUpdateState> {
    if (!this.isPackaged) {
      this.emit({
        status: 'not-available',
        latestVersion: this.currentVersion,
        checkedAt: new Date().toISOString(),
        error: undefined,
      })
      return this.getState()
    }
    const prefs = this.settings.getPreferences()
    this.applyFeedUrl(prefs.updateSource, prefs.updateChannel)
    this.emit({ status: 'checking', error: undefined, progressPercent: undefined })
    try {
      await autoUpdater.checkForUpdates()
    } catch (error) {
      this.emit({
        status: 'error',
        error: error instanceof Error ? error.message : '检查桌面更新失败，请稍后重试。',
        checkedAt: new Date().toISOString(),
      })
    }
    return this.getState()
  }

  /** 仅在 signed 正式签名模式下触发后台下载；无证书模式直接打开下载页。 */
  async downloadUpdate(): Promise<void> {
    if (this.signingMode !== 'signed') {
      await this.openDownloadPage()
      return
    }
    if (!this.isPackaged) return
    this.emit({ status: 'downloading', progressPercent: 0, error: undefined })
    await autoUpdater.downloadUpdate()
  }

  /** 先等待本地 Gateway 完成优雅停机，再调用 electron-updater 替换应用并重启。 */
  async quitAndInstall(): Promise<void> {
    if (this.signingMode !== 'signed' || !this.isPackaged || this.installing) {
      if (this.signingMode !== 'signed') await this.openDownloadPage()
      return
    }
    this.installing = true
    try {
      await this.beforeQuitForInstall()
      autoUpdater.quitAndInstall(false, true)
    } catch (error) {
      this.installing = false
      this.emit({
        status: 'error',
        error: error instanceof Error ? error.message : '停机失败，已取消重启安装。',
      })
      throw error
    }
  }

  /** 在系统浏览器打开对应发行源的下载页面（无证书阶段的标准更新入口）。 */
  async openDownloadPage(): Promise<void> {
    const targetUrl = this.state.downloadUrl || this.resolveDefaultDownloadUrl(this.state.source, this.state.latestVersion)
    if (isSafeExternalUrl(targetUrl)) {
      await shell.openExternal(targetUrl)
    }
  }

  private configureUpdater(): void {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.allowDowngrade = false

    const prefs = this.settings.getPreferences()
    this.applyFeedUrl(prefs.updateSource, prefs.updateChannel)

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      const current = this.settings.getPreferences()
      this.emit({
        status: 'available',
        latestVersion: info.version,
        releaseDate: info.releaseDate,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        downloadUrl: this.resolveDefaultDownloadUrl(current.updateSource, info.version),
        checkedAt: new Date().toISOString(),
        error: undefined,
      })
    })

    autoUpdater.on('update-not-available', (info: UpdateInfo) => {
      this.emit({
        status: 'not-available',
        latestVersion: info.version || this.currentVersion,
        checkedAt: new Date().toISOString(),
        error: undefined,
      })
    })

    autoUpdater.on('download-progress', (progress) => {
      this.emit({
        status: 'downloading',
        progressPercent: Math.max(0, Math.min(100, Math.round(progress.percent))),
      })
    })

    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      this.emit({
        status: 'downloaded',
        latestVersion: info.version,
        progressPercent: 100,
        error: undefined,
      })
    })

    autoUpdater.on('error', (error) => {
      this.emit({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      })
    })
  }

  private applyFeedUrl(source: KeikoDistributionSourceId, channel: KeikoUpdateChannel): void {
    autoUpdater.channel = channel === 'stable' ? 'latest' : channel
    autoUpdater.allowPrerelease = channel !== 'stable'
    if (source === 'newrankcn') {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: `${OSS_DESKTOP_FEED_BASE}/${channel}`,
        channel: channel === 'stable' ? 'latest' : channel,
      })
      return
    }
    autoUpdater.setFeedURL({
      provider: 'github',
      owner: 'newrankcn',
      repo: 'keiko',
      releaseType: channel === 'stable' ? 'release' : 'prerelease',
    })
  }

  private resolveDefaultDownloadUrl(source: KeikoDistributionSourceId, version?: string): string {
    if (source === 'newrankcn' && version) {
      return `${OSS_DESKTOP_FEED_BASE}/${version}/`
    }
    return version ? `${GITHUB_RELEASES_PAGE}/tag/v${version}` : `${GITHUB_RELEASES_PAGE}/latest`
  }

  private emit(patch: Partial<KeikoDesktopUpdateState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) {
      try { listener(this.getState()) } catch { /* 单个订阅方异常不影响状态广播 */ }
    }
  }
}

function formatReleaseNotes(notes: UpdateInfo['releaseNotes']): string | undefined {
  if (typeof notes === 'string') return notes.trim() || undefined
  if (Array.isArray(notes)) {
    const joined = notes
      .map((entry) => (typeof entry.note === 'string' ? entry.note.trim() : ''))
      .filter(Boolean)
      .join('\n\n')
    return joined || undefined
  }
  return undefined
}
