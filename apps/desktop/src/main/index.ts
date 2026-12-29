import path from 'node:path'
import { app, nativeImage, safeStorage } from 'electron'
import type { KeikoDesktopPreferences } from '@keiko/protocol/gateway'
import { resolveMacDockIconPath } from './desktop-icons.js'
import { resolveDesktopEnvironment } from './env.js'
import { GatewaySupervisor } from './gateway-supervisor.js'
import { registerDesktopIpc } from './ipc.js'
import { installApplicationMenu } from './menu.js'
import { DesktopNotificationMonitor } from './notification-monitor.js'
import { DesktopNotificationManager } from './notifications.js'
import { DesktopSettingsStore } from './settings.js'
import { GlobalShortcutManager } from './shortcuts.js'
import { DesktopTrayManager } from './tray.js'
import { DesktopUpdater } from './updater.js'
import { MainWindowManager } from './window-manager.js'

const runtimeEnv = resolveDesktopEnvironment({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appVersion: app.getVersion(),
})

// 将正式版（Keiko）与开发版（Keiko-Dev）的 userData、单实例锁和 AppUserModelID 彻底隔离，支持并行运行。
app.setName(runtimeEnv.userDataFolderName)
app.setPath('userData', path.join(app.getPath('appData'), runtimeEnv.userDataFolderName))
if (process.platform === 'win32') {
  app.setAppUserModelId(runtimeEnv.appUserModelId)
}
// 将应用版本透传给 preload 的 additionalArguments 读取。
process.env.npm_package_version = app.getVersion()

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  bootstrapDesktopApp()
}

function bootstrapDesktopApp(): void {
  let windowManager: MainWindowManager | undefined
  let trayManager: DesktopTrayManager | undefined
  let shortcutManager: GlobalShortcutManager | undefined
  let notificationMonitor: DesktopNotificationMonitor | undefined
  let supervisor: GatewaySupervisor | undefined
  let isGracefullyQuitting = false
  let allowExitNow = false

  app.on('second-instance', () => {
    void windowManager?.showOrCreate()
  })

  // 关闭所有窗口时默认保持常驻（托盘保活 Gateway）；仅显式退出才结束应用。
  app.on('window-all-closed', () => {
    // 不调用 app.quit()，由托盘/菜单栏或系统退出事件统一驱动优雅停机。
  })

  app.on('activate', () => {
    if (allowExitNow) return
    void windowManager?.showOrCreate()
  })

  const initiateGracefulQuit = () => {
    if (allowExitNow) return
    if (isGracefullyQuitting) return
    isGracefullyQuitting = true
    windowManager?.setQuitting(true)
    void (async () => {
      try {
        notificationMonitor?.stop()
        await supervisor?.stop()
        shortcutManager?.dispose()
        trayManager?.destroy()
        windowManager?.destroy()
        allowExitNow = true
        app.quit()
      } catch {
        // 停机失败保留进程与窗口，切到壳层诊断页供用户重试或查看日志。
        isGracefullyQuitting = false
        windowManager?.setQuitting(false)
        await windowManager?.showShellPage(true)
      }
    })()
  }

  app.on('before-quit', (event) => {
    if (allowExitNow) return
    event.preventDefault()
    initiateGracefulQuit()
  })

  void app.whenReady().then(async () => {
    // 非打包开发态主动设置 macOS Dock 图标，使用开发态专属图标与正式版区分，避免显示 Electron 默认占位图或与正式版混淆。
    if (process.platform === 'darwin' && !runtimeEnv.isPackaged && app.dock) {
      let dockIcon = nativeImage.createFromPath(resolveMacDockIconPath(runtimeEnv))
      if (dockIcon.isEmpty()) {
        dockIcon = nativeImage.createFromPath(
          resolveMacDockIconPath({ assetsDirectory: runtimeEnv.assetsDirectory, environment: 'production' }),
        )
      }
      if (!dockIcon.isEmpty()) {
        app.dock.setIcon(dockIcon)
      }
    }

    const settings = new DesktopSettingsStore(
      app.getPath('userData'),
      {
        updateChannel: runtimeEnv.defaultUpdateChannel,
        updateSource: runtimeEnv.defaultUpdateSource,
      },
      safeStorage,
    )

    supervisor = new GatewaySupervisor(runtimeEnv, () => settings.getPreferences().proxyUrl)
    windowManager = new MainWindowManager(runtimeEnv, settings, supervisor, initiateGracefulQuit)
    const notifications = new DesktopNotificationManager(windowManager, {
      onSummaryChange: (summary) => {
        trayManager?.setNotificationSummary(summary)
      },
    })

    notificationMonitor = new DesktopNotificationMonitor({
      resolveTarget: () => {
        if (windowManager?.getWindow()) return null
        if (!notifications.isRendererAuthenticated()) return null
        const snapshot = supervisor?.getSnapshot()
        if (!snapshot || snapshot.phase !== 'ready') return null
        return { baseUrl: snapshot.url, dataRoot: runtimeEnv.dataRoot }
      },
      getPreferences: () => settings.getPreferences().notifications,
      notifications,
    })

    windowManager.onLifecycle((event, win) => {
      if (event === 'created') {
        notifications.handleWindowCreated(win)
      } else if (event === 'focused') {
        notifications.handleWindowFocused(win)
      } else if (event === 'closed') {
        notificationMonitor?.reconcile()
      }
    })
    notifications.onRendererStateChange(() => {
      notificationMonitor?.reconcile()
    })

    const updater = new DesktopUpdater(
      app.getVersion(),
      runtimeEnv.signingMode,
      app.isPackaged,
      settings,
      async () => {
        windowManager?.setQuitting(true)
        notificationMonitor?.stop()
        await supervisor?.stop()
        shortcutManager?.dispose()
        trayManager?.destroy()
        windowManager?.destroy()
        allowExitNow = true
      },
    )

    shortcutManager = new GlobalShortcutManager(() => {
      const win = windowManager?.getWindow()
      if (win && win.isVisible() && win.isFocused()) {
        win.hide()
      } else {
        void windowManager?.showOrCreate()
      }
    })

    const applyPreferencesSideEffects = (prefs: KeikoDesktopPreferences) => {
      if (app.isPackaged) {
        try {
          app.setLoginItemSettings({ openAtLogin: prefs.launchAtLogin })
        } catch {
          // 忽略平台受限场景下的自启设置异常。
        }
      }
      shortcutManager?.apply(prefs.globalShortcut)
      trayManager?.refreshMenu()
      notificationMonitor?.reconcile()
    }

    trayManager = new DesktopTrayManager(runtimeEnv, settings, supervisor, updater, windowManager, {
      onToggleLaunchAtLogin: (enabled) => {
        const updated = settings.updatePreferences({ launchAtLogin: enabled })
        applyPreferencesSideEffects(updated)
      },
      onQuitRequested: initiateGracefulQuit,
    })

    registerDesktopIpc({
      runtimeEnv,
      settings,
      supervisor,
      updater,
      windowManager,
      notifications,
      onPreferencesUpdated: applyPreferencesSideEffects,
      onRetryStart: async () => {
        await windowManager?.showShellPage(true)
        await supervisor?.start()
      },
      onAttachExternal: async () => {
        supervisor?.attachExternal()
        await windowManager?.loadGatewayConsole()
      },
      onRetryStopAndQuit: initiateGracefulQuit,
      onForceQuit: () => {
        notificationMonitor?.stop()
        supervisor?.forceTerminateManaged()
        shortcutManager?.dispose()
        trayManager?.destroy()
        windowManager?.destroy()
        allowExitNow = true
        app.exit(0)
      },
    })

    installApplicationMenu(runtimeEnv, updater, windowManager, initiateGracefulQuit)
    trayManager.init()
    applyPreferencesSideEffects(settings.getPreferences())

    supervisor.subscribe((snapshot) => {
      if (snapshot.phase === 'ready') {
        void windowManager?.loadGatewayConsole()
      } else if (snapshot.phase === 'error' || snapshot.phase === 'external-detected') {
        void windowManager?.showShellPage(true)
      }
      notificationMonitor?.reconcile()
    })

    // 启动即打开窗口展示轻量启动页，同时异步拉起或探测本地 Gateway。
    await windowManager.showOrCreate()
    await supervisor.start()

    // 正式安装包在启动后静默检查一次更新（无证书模式仅检查与提示，绝不触发自动覆盖）。
    if (app.isPackaged) {
      setTimeout(() => { void updater.checkForUpdates() }, 8_000).unref()
    }
  })
}
