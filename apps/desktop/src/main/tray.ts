import path from 'node:path'
import { Menu, nativeImage, nativeTheme, shell, Tray } from 'electron'
import { resolveTrayIconSpec } from './desktop-icons.js'
import type { DesktopRuntimeEnvironment } from './env.js'
import type { GatewaySupervisor, GatewaySupervisorSnapshot } from './gateway-supervisor.js'
import type { DesktopNotificationSummary } from './notifications.js'
import type { DesktopSettingsStore } from './settings.js'
import type { DesktopUpdater } from './updater.js'
import type { MainWindowManager } from './window-manager.js'

/**
 * 跨平台系统托盘 / macOS 菜单栏管理器：
 * - 正式态：macOS 使用模板图自动适配深浅色菜单栏，Windows 监听系统主题切换黑白托盘图标；
 * - 开发态（`pnpm dev:desktop`）：使用琥珀橙专属托盘图标与正式版区分，避免并行运行时难以辨识；
 * - 提供打开主窗口、在系统浏览器打开控制台、未读/待处理提醒入口、检查更新、打开数据/日志目录与安全退出。
 */
export class DesktopTrayManager {
  private tray: Tray | null = null
  private notificationSummary: DesktopNotificationSummary = { totalCount: 0, attentionCount: 0 }

  constructor(
    private readonly runtimeEnv: DesktopRuntimeEnvironment,
    private readonly settings: DesktopSettingsStore,
    private readonly supervisor: GatewaySupervisor,
    private readonly updater: DesktopUpdater,
    private readonly windowManager: MainWindowManager,
    private readonly actions: {
      onToggleLaunchAtLogin: (enabled: boolean) => void
      onQuitRequested: () => void
    },
  ) {}

  init(): void {
    if (this.tray) return
    this.tray = new Tray(this.createTrayIcon())
    this.tray.setToolTip(this.runtimeEnv.appDisplayName)

    if (process.platform === 'win32') {
      this.tray.on('click', () => {
        void this.windowManager.showOrCreate()
      })
    }

    nativeTheme.on('updated', () => {
      if (this.tray && !this.tray.isDestroyed() && process.platform === 'win32') {
        this.tray.setImage(this.createTrayIcon())
      }
    })

    this.supervisor.subscribe(() => this.refreshMenu())
    this.updater.subscribe(() => this.refreshMenu())
    this.refreshMenu()
  }

  /** 同步最新提醒计数至托盘悬浮提示与快捷菜单入口。 */
  setNotificationSummary(summary: DesktopNotificationSummary): void {
    this.notificationSummary = summary
    if (!this.tray || this.tray.isDestroyed()) return
    const countLabel = summary.totalCount > 99 ? '99+' : String(summary.totalCount)
    this.tray.setToolTip(
      summary.totalCount > 0
        ? `${this.runtimeEnv.appDisplayName}（${countLabel} 项提醒）`
        : this.runtimeEnv.appDisplayName,
    )
    this.refreshMenu()
  }

  refreshMenu(): void {
    if (!this.tray || this.tray.isDestroyed()) return
    const snapshot = this.supervisor.getSnapshot()
    const updateState = this.updater.getState()
    const prefs = this.settings.getPreferences()
    const isReady = snapshot.phase === 'ready'

    const updateBusy = updateState.status === 'checking' || updateState.status === 'downloading' || updateState.status === 'installing'
    const updateLabel = updateState.status === 'installing' ? '正在准备安装…'
      : updateState.status === 'downloaded' ? `重启安装 v${updateState.latestVersion ?? ''}`
        : updateState.status === 'downloading' ? `正在下载更新（${updateState.progressPercent ?? 0}%）`
          : updateState.status === 'available' ? `${updateState.installMode === 'manual' ? '前往下载' : '下载更新'} v${updateState.latestVersion ?? ''}`
            : updateState.status === 'checking' ? '正在检查更新…' : '检查更新'

    const notificationCount = this.notificationSummary.totalCount
    const notificationLabel = this.notificationSummary.attentionCount > 0
      ? `查看待处理提醒（${this.notificationSummary.attentionCount > 99 ? '99+' : this.notificationSummary.attentionCount} 项）`
      : `查看未读通知（${notificationCount > 99 ? '99+' : notificationCount} 项）`

    const template: Electron.MenuItemConstructorOptions[] = [
      { label: statusSummary(snapshot), enabled: false },
      ...(notificationCount > 0 && isReady
        ? [{
            label: notificationLabel,
            click: () => {
              const targetSessionId = this.notificationSummary.firstSessionId
              if (targetSessionId && this.windowManager.getWindow() && this.windowManager.isShowingGatewayConsole()) {
                void this.windowManager.showOrCreate().then(() => {
                  this.windowManager.sendToRenderer('keiko:notification-click', { sessionId: targetSessionId })
                })
              } else {
                void this.windowManager.showOrCreate(targetSessionId ? { initialSessionId: targetSessionId } : undefined)
              }
            },
          }]
        : []),
      { type: 'separator' },
      {
        label: `打开 ${this.runtimeEnv.appDisplayName}`,
        click: () => { void this.windowManager.showOrCreate() },
      },
      {
        label: '在系统浏览器中打开',
        enabled: isReady,
        click: () => {
          if (snapshot.phase === 'ready') {
            void shell.openExternal(snapshot.url)
          }
        },
      },
      { type: 'separator' },
      {
        label: updateLabel,
        enabled: !updateBusy && this.runtimeEnv.isPackaged,
        click: () => {
          if (updateState.status === 'downloaded') {
            void this.updater.quitAndInstall()
          } else if (updateState.status === 'available') {
            void this.updater.downloadUpdate()
          } else {
            void this.updater.checkForUpdates()
          }
        },
      },
      ...(updateState.error && !updateBusy ? [
        { label: updateState.error.split('\n')[0]?.slice(0, 90) ?? '桌面更新失败', enabled: false },
        ...(updateState.status === 'available' && updateState.installMode === 'manual' ? [] : [{
          label: '手动下载安装包', click: () => { void this.updater.openDownloadPage() },
        }]),
      ] : []),
      {
        label: '开机自动启动',
        type: 'checkbox',
        checked: prefs.launchAtLogin,
        click: (menuItem) => {
          this.actions.onToggleLaunchAtLogin(menuItem.checked)
          this.refreshMenu()
        },
      },
      { type: 'separator' },
      {
        label: '打开数据目录',
        click: () => { void shell.openPath(this.runtimeEnv.dataRoot) },
      },
      {
        label: '打开日志目录',
        click: () => { void shell.openPath(path.join(this.runtimeEnv.dataRoot, 'logs')) },
      },
      { type: 'separator' },
      {
        label: `退出 ${this.runtimeEnv.appDisplayName}`,
        click: () => this.actions.onQuitRequested(),
      },
    ]

    this.tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  destroy(): void {
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null
  }

  private createTrayIcon(): Electron.NativeImage {
    const spec = resolveTrayIconSpec(this.runtimeEnv, {
      platform: process.platform,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    })
    const icon = nativeImage.createFromPath(spec.path)
    if (!icon.isEmpty()) {
      if (process.platform === 'darwin') {
        icon.setTemplateImage(spec.templateImage)
      }
      return icon
    }
    if (spec.fallbackPath) {
      const fallback = nativeImage.createFromPath(spec.fallbackPath)
      if (process.platform === 'darwin') {
        fallback.setTemplateImage(spec.fallbackTemplateImage ?? true)
      }
      return fallback
    }
    return icon
  }
}

function statusSummary(snapshot: GatewaySupervisorSnapshot): string {
  switch (snapshot.phase) {
    case 'ready':
      return snapshot.mode === 'external'
        ? `已连接外部服务（端口 ${snapshot.gateway.port}）`
        : `本地服务运行中（端口 ${snapshot.gateway.port}）`
    case 'starting':
      return '正在启动本地服务…'
    case 'external-detected':
      return '发现已有本地服务（待确认）'
    case 'stopping':
      return '正在安全停机…'
    case 'error':
      return '本地服务异常（点击打开查看详情）'
    default:
      return '服务未启动'
  }
}
