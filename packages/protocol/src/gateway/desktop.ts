import type { GatewayStatusResponse } from './index.js'
import type { KeikoDistributionSourceId } from './distribution.js'
import type { KeikoUpdateChannel } from './update.js'

/** 桌面运行环境：正式安装包固定走 production（~/.keiko），本地开发固定走 development（~/.keiko-dev）。 */
export type KeikoDesktopEnvironment = 'production' | 'development'

/** 桌面发行签名状态；构建期固化，决定应用内更新器采用自动安装还是引导下载覆盖。 */
export type KeikoDesktopSigningMode = 'signed' | 'unsigned'

/** 桌面主窗口关闭按钮行为：销毁窗口释放渲染内存并托盘保活，或直接退出整个应用。 */
export type KeikoDesktopCloseBehavior = 'tray' | 'quit'

/** Electron Main 向受管 Gateway 子进程发送的私有 stdio 控制命令（JSON 行协议 v1）。 */
export type KeikoDesktopCommand =
  | { version: 1; type: 'start'; env: KeikoDesktopEnvironment; dataRoot?: string }
  | { version: 1; type: 'stop'; requestId: string }

/** 受管 Gateway 子进程通过私有 stdout 管道上报的生命周期事件；所有业务日志统一输出至 stderr。 */
export type KeikoDesktopEvent =
  | { version: 1; type: 'ready'; gateway: GatewayStatusResponse; url: string }
  | { version: 1; type: 'stopped'; requestId?: string; exitCode: number }
  | {
    version: 1
    type: 'failure'
    requestId?: string
    stage: 'handshake' | 'starting' | 'stopping'
    code: string
    message: string
  }

/** 桌面端原生更新器状态快照。 */
export type KeikoDesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

/** 桌面原生更新器向界面广播的只读状态视图。 */
export interface KeikoDesktopUpdateState {
  status: KeikoDesktopUpdateStatus
  currentVersion: string
  signingMode: KeikoDesktopSigningMode
  channel: KeikoUpdateChannel
  source: KeikoDistributionSourceId
  latestVersion?: string
  releaseDate?: string
  releaseNotes?: string
  downloadUrl?: string
  progressPercent?: number
  error?: string
  checkedAt?: string
}

/** 桌面应用自身的可视化偏好（保存在 Electron userData，与业务数据目录 ~/.keiko 分离）。 */
export interface KeikoDesktopPreferences {
  closeBehavior: KeikoDesktopCloseBehavior
  launchAtLogin: boolean
  globalShortcut: string
  updateChannel: KeikoUpdateChannel
  updateSource: KeikoDistributionSourceId
  proxyUrl: string
}

/** 桌面原生通知载荷；仅允许非敏感短文案与可选目标会话 ID。 */
export interface KeikoDesktopNotificationInput {
  title: string
  body: string
  sessionId?: string
}

/**
 * Electron Preload 通过 contextBridge 向同源 Keiko Web 暴露的受控能力契约。
 * 绝不透传 Node API、任意命令行执行或长期 Gateway Token。
 */
export interface KeikoDesktopBridge {
  readonly platform: 'darwin' | 'win32'
  readonly appVersion: string
  readonly environment: KeikoDesktopEnvironment
  readonly signingMode: KeikoDesktopSigningMode
  readonly updater: {
    getState(): Promise<KeikoDesktopUpdateState>
    checkForUpdates(): Promise<KeikoDesktopUpdateState>
    downloadUpdate(): Promise<void>
    quitAndInstall(): Promise<void>
    openDownloadPage(): Promise<void>
    setFeedConfig(input: { channel?: KeikoUpdateChannel; source?: KeikoDistributionSourceId }): Promise<KeikoDesktopUpdateState>
    onStateChange(listener: (state: KeikoDesktopUpdateState) => void): () => void
  }
  readonly notifications: {
    notify(input: KeikoDesktopNotificationInput): Promise<void>
    setBadgeCount(count: number): Promise<void>
    onNotificationClick(listener: (payload: { sessionId?: string }) => void): () => void
  }
  readonly dialog: {
    selectDirectory(defaultPath?: string): Promise<string | null>
    revealInFileManager(targetPath: string): Promise<void>
  }
  readonly window: {
    focus(): Promise<void>
    getPreferences(): Promise<KeikoDesktopPreferences>
    updatePreferences(patch: Partial<KeikoDesktopPreferences>): Promise<KeikoDesktopPreferences>
  }
}
