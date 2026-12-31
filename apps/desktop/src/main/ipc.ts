import fs from 'node:fs'
import path from 'node:path'
import { app, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type {
  KeikoDesktopNotificationInput,
  KeikoDesktopPreferences,
  KeikoDesktopPreferencesPatch,
  KeikoDesktopRendererNotificationState,
  KeikoDistributionSourceId,
  KeikoUpdateChannel,
} from '@keiko/protocol/gateway'
import type { DesktopRuntimeEnvironment } from './env.js'
import type { GatewaySupervisor, GatewaySupervisorSnapshot } from './gateway-supervisor.js'
import { isAuthorizedIpcSender } from './navigation-guard.js'
import type { DesktopNotificationManager } from './notifications.js'
import type { DesktopSettingsStore } from './settings.js'
import type { DesktopUpdater } from './updater.js'
import type { MainWindowManager } from './window-manager.js'

/** 向内置壳层页暴露的非敏感状态视图（隐藏外部实例 Token）。 */
export interface ShellStatusView {
  appDisplayName: string
  appVersion: string
  environment: 'production' | 'development'
  dataRoot: string
  signingMode: 'signed' | 'unsigned'
  phase: GatewaySupervisorSnapshot['phase']
  message?: string
  title?: string
  canRetryStop?: boolean
  recentLogs?: string[]
  external?: {
    url: string
    port: number
    version: string
    pid: number
  }
  preferences: KeikoDesktopPreferences
}

export interface DesktopIpcDependencies {
  runtimeEnv: DesktopRuntimeEnvironment
  settings: DesktopSettingsStore
  supervisor: GatewaySupervisor
  updater: DesktopUpdater
  windowManager: MainWindowManager
  notifications: DesktopNotificationManager
  onPreferencesUpdated: (next: KeikoDesktopPreferences) => void
  onRetryStart: () => Promise<void>
  onAttachExternal: () => Promise<void>
  onRetryStopAndQuit: () => void
  onForceQuit: () => void
}

/**
 * 注册受控 IPC 通道；每个处理器均校验 senderFrame Origin，杜绝任意网页越权调用桌面 API。
 */
export function registerDesktopIpc(deps: DesktopIpcDependencies): void {
  const assertSender = (event: IpcMainInvokeEvent, options: { allowGateway: boolean; allowShell: boolean }) => {
    const senderUrl = event.senderFrame?.url
    if (!isAuthorizedIpcSender(senderUrl, deps.supervisor.getAllowedOrigin(), deps.windowManager.shellPageUrl, options)) {
      throw new Error('拒绝来自未授权页面的桌面 IPC 调用。')
    }
  }

  const handle = <TArgs extends unknown[], TResult>(
    channel: string,
    options: { allowGateway: boolean; allowShell: boolean },
    fn: (...args: TArgs) => TResult | Promise<TResult>,
  ) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, ...args) => {
      assertSender(event, options)
      return await fn(...(args as TArgs))
    })
  }

  // ---- 更新器 API（Gateway 页面与壳层页均可读取） ----
  handle('keiko:updater:get-state', { allowGateway: true, allowShell: true }, () => deps.updater.getState())
  handle('keiko:updater:check', { allowGateway: true, allowShell: true }, () => deps.updater.checkForUpdates())
  handle('keiko:updater:download', { allowGateway: true, allowShell: true }, () => deps.updater.downloadUpdate())
  handle('keiko:updater:quit-and-install', { allowGateway: true, allowShell: true }, () => deps.updater.quitAndInstall())
  handle('keiko:updater:open-download', { allowGateway: true, allowShell: true }, () => deps.updater.openDownloadPage())
  handle(
    'keiko:updater:set-feed',
    { allowGateway: true, allowShell: true },
    (input: { channel?: KeikoUpdateChannel; source?: KeikoDistributionSourceId }) => deps.updater.setFeedConfig(input ?? {}),
  )

  // ---- 通知与角标（仅限本机已核验 Gateway 页面） ----
  handle('keiko:notifications:notify', { allowGateway: true, allowShell: false }, (input: KeikoDesktopNotificationInput) => {
    deps.notifications.notify(input)
  })
  handle('keiko:notifications:badge', { allowGateway: true, allowShell: false }, (count: number) => {
    deps.notifications.setBadgeCount(count)
  })
  handle(
    'keiko:notifications:sync-renderer-state',
    { allowGateway: true, allowShell: false },
    (state: KeikoDesktopRendererNotificationState) => {
      deps.notifications.syncRendererState(state)
    },
  )
  handle('keiko:notifications:consume-handoff', { allowGateway: true, allowShell: false }, () => (
    deps.notifications.consumeHandoff()
  ))

  // ---- 原生文件/目录对话框 ----
  handle('keiko:dialog:select-directory', { allowGateway: true, allowShell: false }, async (defaultPath?: string) => {
    const win = deps.windowManager.getWindow()
    const validDefault = typeof defaultPath === 'string' && path.isAbsolute(defaultPath) && fs.existsSync(defaultPath)
      ? defaultPath
      : undefined
    const dialogOptions: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      ...(validDefault ? { defaultPath: validDefault } : {}),
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('keiko:dialog:reveal', { allowGateway: true, allowShell: true }, (targetPath: string) => {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || /[\u0000-\u001f\u007f]/.test(targetPath)) {
      throw new Error('路径必须为合法绝对路径。')
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error('目标路径不存在。')
    }
    shell.showItemInFolder(targetPath)
  })

  // ---- 窗口与桌面偏好 ----
  handle('keiko:window:focus', { allowGateway: true, allowShell: true }, async () => {
    await deps.windowManager.showOrCreate()
  })
  handle('keiko:window:get-preferences', { allowGateway: true, allowShell: true }, () => deps.settings.getPreferences())
  handle(
    'keiko:window:update-preferences',
    { allowGateway: true, allowShell: true },
    (patch: KeikoDesktopPreferencesPatch) => {
      // 更新源和通道只经更新器变更，避免绕过它的候选废弃与互斥规则。
      const { updateChannel, updateSource, ...windowPreferences } = patch ?? {}
      if (updateChannel !== undefined || updateSource !== undefined) {
        deps.updater.setFeedConfig({ channel: updateChannel, source: updateSource })
      }
      const updated = Object.keys(windowPreferences).length
        ? deps.settings.updatePreferences(windowPreferences) : deps.settings.getPreferences()
      deps.onPreferencesUpdated(updated)
      return updated
    },
  )

  // ---- 壳层状态页专属控制 API（绝不对业务页面开放） ----
  handle('keiko:shell:get-status', { allowGateway: false, allowShell: true }, () => buildShellStatusView(deps))
  handle('keiko:shell:retry-start', { allowGateway: false, allowShell: true }, () => deps.onRetryStart())
  handle('keiko:shell:attach-external', { allowGateway: false, allowShell: true }, () => deps.onAttachExternal())
  handle('keiko:shell:retry-stop', { allowGateway: false, allowShell: true }, () => deps.onRetryStopAndQuit())
  handle('keiko:shell:force-quit', { allowGateway: false, allowShell: true }, () => deps.onForceQuit())
  handle('keiko:shell:open-logs', { allowGateway: false, allowShell: true }, async () => {
    const logsDir = path.join(deps.runtimeEnv.dataRoot, 'logs')
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })
    await shell.openPath(logsDir)
  })
  handle('keiko:shell:open-data-root', { allowGateway: false, allowShell: true }, async () => {
    fs.mkdirSync(deps.runtimeEnv.dataRoot, { recursive: true, mode: 0o700 })
    await shell.openPath(deps.runtimeEnv.dataRoot)
  })

  // 订阅状态变更并广播给当前打开的渲染窗口
  deps.updater.subscribe((state) => {
    deps.windowManager.sendToRenderer('keiko:updater:state', state)
  })
  deps.supervisor.subscribe(() => {
    deps.windowManager.sendToRenderer('keiko:shell:status', buildShellStatusView(deps))
  })
}

export function buildShellStatusView(deps: Pick<DesktopIpcDependencies, 'runtimeEnv' | 'settings' | 'supervisor'>): ShellStatusView {
  const snapshot = deps.supervisor.getSnapshot()
  const base: ShellStatusView = {
    appDisplayName: deps.runtimeEnv.appDisplayName,
    appVersion: app.getVersion(),
    environment: deps.runtimeEnv.environment,
    dataRoot: deps.runtimeEnv.dataRoot,
    signingMode: deps.runtimeEnv.signingMode,
    phase: snapshot.phase,
    preferences: deps.settings.getPreferences(),
  }
  if (snapshot.phase === 'starting' || snapshot.phase === 'stopping') {
    return { ...base, message: snapshot.message }
  }
  if (snapshot.phase === 'external-detected') {
    return {
      ...base,
      external: {
        url: snapshot.external.url,
        port: snapshot.external.gateway.port,
        version: snapshot.external.gateway.version,
        pid: snapshot.external.gateway.pid,
      },
    }
  }
  if (snapshot.phase === 'error') {
    return {
      ...base,
      title: snapshot.title,
      message: snapshot.message,
      canRetryStop: snapshot.canRetryStop,
      recentLogs: snapshot.recentLogs,
    }
  }
  return base
}
