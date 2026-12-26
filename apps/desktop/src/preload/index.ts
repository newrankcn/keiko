import { contextBridge, ipcRenderer } from 'electron'
import type {
  KeikoDesktopBridge,
  KeikoDesktopEnvironment,
  KeikoDesktopNotificationHandoff,
  KeikoDesktopNotificationInput,
  KeikoDesktopPreferences,
  KeikoDesktopPreferencesPatch,
  KeikoDesktopRendererNotificationState,
  KeikoDesktopSigningMode,
  KeikoDesktopUpdateState,
  KeikoDistributionSourceId,
  KeikoUpdateChannel,
} from '@keiko/protocol/gateway'

function readArg(prefix: string, fallback: string): string {
  const entry = process.argv.find((arg) => arg.startsWith(prefix))
  return entry ? entry.slice(prefix.length) : fallback
}

const appVersion = readArg('--keiko-app-version=', '0.0.0')
const environment = (readArg('--keiko-desktop-env=', 'production') === 'development'
  ? 'development'
  : 'production') as KeikoDesktopEnvironment
const signingMode = (readArg('--keiko-signing-mode=', 'unsigned') === 'signed'
  ? 'signed'
  : 'unsigned') as KeikoDesktopSigningMode
const platform: 'darwin' | 'win32' = process.platform === 'darwin' ? 'darwin' : 'win32'

/** 向本机已核验 Keiko Web 页面暴露最小白名单桌面能力，不暴露任何 Node 或原始 IPC 原语。 */
const keikoDesktop: KeikoDesktopBridge = {
  platform,
  appVersion,
  environment,
  signingMode,
  updater: {
    getState: () => ipcRenderer.invoke('keiko:updater:get-state') as Promise<KeikoDesktopUpdateState>,
    checkForUpdates: () => ipcRenderer.invoke('keiko:updater:check') as Promise<KeikoDesktopUpdateState>,
    downloadUpdate: () => ipcRenderer.invoke('keiko:updater:download') as Promise<void>,
    quitAndInstall: () => ipcRenderer.invoke('keiko:updater:quit-and-install') as Promise<void>,
    openDownloadPage: () => ipcRenderer.invoke('keiko:updater:open-download') as Promise<void>,
    setFeedConfig: (input: { channel?: KeikoUpdateChannel; source?: KeikoDistributionSourceId }) =>
      ipcRenderer.invoke('keiko:updater:set-feed', input) as Promise<KeikoDesktopUpdateState>,
    onStateChange: (listener: (state: KeikoDesktopUpdateState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: KeikoDesktopUpdateState) => { listener(state) }
      ipcRenderer.on('keiko:updater:state', handler)
      return () => { ipcRenderer.removeListener('keiko:updater:state', handler) }
    },
  },
  notifications: {
    notify: (input: KeikoDesktopNotificationInput) => ipcRenderer.invoke('keiko:notifications:notify', input) as Promise<void>,
    setBadgeCount: (count: number) => ipcRenderer.invoke('keiko:notifications:badge', count) as Promise<void>,
    syncRendererState: (state: KeikoDesktopRendererNotificationState) =>
      ipcRenderer.invoke('keiko:notifications:sync-renderer-state', state) as Promise<void>,
    consumeHandoff: () => ipcRenderer.invoke('keiko:notifications:consume-handoff') as Promise<KeikoDesktopNotificationHandoff>,
    onNotificationClick: (listener: (payload: { sessionId?: string }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { sessionId?: string }) => { listener(payload) }
      ipcRenderer.on('keiko:notification-click', handler)
      return () => { ipcRenderer.removeListener('keiko:notification-click', handler) }
    },
  },
  dialog: {
    selectDirectory: (defaultPath?: string) => ipcRenderer.invoke('keiko:dialog:select-directory', defaultPath) as Promise<string | null>,
    revealInFileManager: (targetPath: string) => ipcRenderer.invoke('keiko:dialog:reveal', targetPath) as Promise<void>,
  },
  window: {
    focus: () => ipcRenderer.invoke('keiko:window:focus') as Promise<void>,
    getPreferences: () => ipcRenderer.invoke('keiko:window:get-preferences') as Promise<KeikoDesktopPreferences>,
    updatePreferences: (patch: KeikoDesktopPreferencesPatch) =>
      ipcRenderer.invoke('keiko:window:update-preferences', patch) as Promise<KeikoDesktopPreferences>,
  },
}

/** 仅供内置壳层状态页使用的控制桥接；主进程严格校验 senderFrame 仅允许 shell/index.html 调用。 */
const keikoShell = {
  getStatus: () => ipcRenderer.invoke('keiko:shell:get-status'),
  retryStart: () => ipcRenderer.invoke('keiko:shell:retry-start'),
  attachExternal: () => ipcRenderer.invoke('keiko:shell:attach-external'),
  retryStop: () => ipcRenderer.invoke('keiko:shell:retry-stop'),
  forceQuit: () => ipcRenderer.invoke('keiko:shell:force-quit'),
  openLogs: () => ipcRenderer.invoke('keiko:shell:open-logs'),
  openDataRoot: () => ipcRenderer.invoke('keiko:shell:open-data-root'),
  onStatusChange: (listener: (view: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, view: unknown) => { listener(view) }
    ipcRenderer.on('keiko:shell:status', handler)
    return () => { ipcRenderer.removeListener('keiko:shell:status', handler) }
  },
}

contextBridge.exposeInMainWorld('keikoDesktop', keikoDesktop)
contextBridge.exposeInMainWorld('keikoShell', keikoShell)
