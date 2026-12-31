import type { GatewayStatusResponse } from './index.js'
import type { KeikoDistributionSourceId } from './distribution.js'
import type { NotificationPreferences, NotificationPreferencesPatch } from './notifications.js'
import type { KeikoUpdateChannel } from './update.js'

/** 桌面运行环境：正式安装包固定走 production（~/.keiko），本地开发固定走 development（~/.keiko-dev）。 */
export type KeikoDesktopEnvironment = 'production' | 'development'

/** 系统发行签名状态，与 Keiko 独立验签的安装能力分开。 */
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
  | 'installing'
  | 'error'

/** 当前候选的安装方式；正式签名路径不会回退到独立安装器。 */
export type KeikoDesktopUpdateInstallMode = 'native' | 'verified' | 'manual'

/** 桌面原生更新器向界面广播的只读状态视图。 */
export interface KeikoDesktopUpdateState {
  status: KeikoDesktopUpdateStatus
  currentVersion: string
  signingMode: KeikoDesktopSigningMode
  installMode: KeikoDesktopUpdateInstallMode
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
  /** 桌面原生通知与托盘后台通知偏好；窗口关闭销毁后仍由主进程读取生效。 */
  notifications: NotificationPreferences
}

/** 桌面偏好更新补丁；允许局部更新通知子项。 */
export type KeikoDesktopPreferencesPatch = Omit<Partial<KeikoDesktopPreferences>, 'notifications'> & {
  notifications?: NotificationPreferencesPatch
}

/** 桌面原生通知载荷；仅允许非敏感短文案与可选目标会话 ID。 */
export interface KeikoDesktopNotificationInput {
  /** 稳定去重 ID，用于主进程防止窗口切换或重连边界重复弹窗。 */
  id?: string
  title: string
  body: string
  sessionId?: string
  /** 是否静默展示系统通知（关闭系统提示音）；省略时跟随系统默认。 */
  silent?: boolean
  /** 高优先级需人工介入事件（待审批/待回答/中断），可在未聚焦时触发系统任务栏或 Dock 轻提醒。 */
  urgency?: 'normal' | 'critical'
}

/** 渲染页向桌面主进程同步的认证与当前查看会话状态，用于决定托盘无窗口态是否启用后台监听。 */
export interface KeikoDesktopRendererNotificationState {
  authenticated: boolean
  activeSessionId: string | null
}

/** 窗口重新打开后主进程向渲染页交接的待处理导航与托盘期间未读终态摘要。 */
export interface KeikoDesktopNotificationHandoff {
  /** 由通知点击触发但尚未消费的目标会话 ID（冷启动/托盘重建兜底）。 */
  pendingSessionId?: string
  /** 托盘无窗口期间新产生且尚未查看的终态通知会话，供前端恢复侧栏未读红点。 */
  unreadSessions: ReadonlyArray<{ sessionId: string; kind: 'run_completed' | 'run_failed' }>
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
    syncRendererState(state: KeikoDesktopRendererNotificationState): Promise<void>
    consumeHandoff(): Promise<KeikoDesktopNotificationHandoff>
    onNotificationClick(listener: (payload: { sessionId?: string }) => void): () => void
  }
  readonly dialog: {
    selectDirectory(defaultPath?: string): Promise<string | null>
    revealInFileManager(targetPath: string): Promise<void>
  }
  readonly window: {
    focus(): Promise<void>
    getPreferences(): Promise<KeikoDesktopPreferences>
    updatePreferences(patch: KeikoDesktopPreferencesPatch): Promise<KeikoDesktopPreferences>
  }
}
