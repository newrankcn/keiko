import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BrowserWindow, nativeTheme, screen, shell } from 'electron'
import { resolveWindowsAppIconPath } from './desktop-icons.js'
import type { DesktopRuntimeEnvironment } from './env.js'
import type { GatewaySupervisor } from './gateway-supervisor.js'
import { isAllowedGatewayNavigation, isAllowedShellNavigation, isSafeExternalUrl } from './navigation-guard.js'
import type { DesktopSettingsStore } from './settings.js'
import { clampWindowBounds, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from './window-bounds.js'

/**
 * 桌面主窗口管理器：
 * - 强制开启 contextIsolation + sandbox + webSecurity，锁定本机 Gateway 同源导航；
 * - 关闭策略默认为 tray：点击关闭销毁 BrowserWindow 释放 Chromium 渲染内存，保留托盘与 Gateway 运行；
 * - 再次唤起时重建窗口并直接加载本机控制台地址，复用同源 localStorage 中持久化的用户 JWT 会话。
 */
export class MainWindowManager {
  private window: BrowserWindow | null = null
  private quitting = false
  private boundsTimer: ReturnType<typeof setTimeout> | undefined
  private readonly lifecycleListeners = new Set<(event: 'created' | 'focused' | 'closed', win: BrowserWindow) => void>()
  readonly shellPageUrl: string
  private readonly preloadPath: string

  constructor(
    private readonly runtimeEnv: DesktopRuntimeEnvironment,
    private readonly settings: DesktopSettingsStore,
    private readonly supervisor: GatewaySupervisor,
    private readonly requestAppQuit: () => void,
  ) {
    const currentDir = path.dirname(fileURLToPath(import.meta.url))
    this.preloadPath = path.resolve(currentDir, '../preload/index.cjs')
    this.shellPageUrl = pathToFileURL(path.resolve(currentDir, '../renderer/index.html')).href

    nativeTheme.on('updated', () => {
      this.syncWindowsTitleBarOverlay()
    })
  }

  getWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  /** 判断当前主窗口是否已加载并停留在可信的本机 Gateway 控制台页。 */
  isShowingGatewayConsole(): boolean {
    const win = this.getWindow()
    if (!win) return false
    return isAllowedGatewayNavigation(win.webContents.getURL(), this.supervisor.getAllowedOrigin())
  }

  /** 订阅主窗口创建、聚焦与关闭销毁事件，供通知与托盘监听协同。 */
  onLifecycle(listener: (event: 'created' | 'focused' | 'closed', win: BrowserWindow) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => { this.lifecycleListeners.delete(listener) }
  }

  setQuitting(value: boolean): void {
    this.quitting = value
  }

  /** 确保主窗口存在、可见并聚焦；若 Gateway 已就绪但当前在壳层页，则自动切入控制台并支持直达指定会话。 */
  async showOrCreate(options?: { initialSessionId?: string }): Promise<BrowserWindow> {
    const existing = this.getWindow()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      const state = this.supervisor.getSnapshot()
      if (state.phase === 'ready' && !this.isShowingGatewayConsole()) {
        await this.loadGatewayConsole(existing, options?.initialSessionId)
      }
      return existing
    }

    const displays = screen.getAllDisplays().map((display) => display.workArea)
    const primary = screen.getPrimaryDisplay().workArea
    const bounds = clampWindowBounds(this.settings.getWindowBounds(), displays, primary)
    const isMac = process.platform === 'darwin'
    const isWin = process.platform === 'win32'

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      title: this.runtimeEnv.appDisplayName,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1115' : '#ffffff',
      ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 } } : {}),
      ...(isWin
        ? {
            icon: resolveWindowsAppIconPath(this.runtimeEnv),
            titleBarStyle: 'hidden',
            titleBarOverlay: this.windowsOverlayOptions(),
          }
        : {}),
      webPreferences: {
        preload: this.preloadPath,
        additionalArguments: [
          `--keiko-app-version=${this.runtimeEnv.isPackaged ? process.env.npm_package_version ?? '' : ''}`,
          `--keiko-desktop-env=${this.runtimeEnv.environment}`,
          `--keiko-signing-mode=${this.runtimeEnv.signingMode}`,
        ],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    })

    this.window = win
    if (bounds.maximized) win.maximize()

    this.attachSecurityHandlers(win)
    this.attachLifecycleHandlers(win)
    this.emitLifecycle('created', win)

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.show()
        win.focus()
      }
    })

    const state = this.supervisor.getSnapshot()
    if (state.phase === 'ready') {
      await this.loadGatewayConsole(win, options?.initialSessionId)
    } else {
      await win.loadURL(this.shellPageUrl)
    }
    return win
  }

  /** 切换已打开窗口到本机 Gateway 控制台（交由控制台按账号初始化或持久化 JWT 认证）。 */
  async loadGatewayConsole(targetWindow = this.getWindow(), initialSessionId?: string): Promise<void> {
    if (!targetWindow || targetWindow.isDestroyed()) return
    const snapshot = this.supervisor.getSnapshot()
    if (snapshot.phase === 'ready' && !targetWindow.isDestroyed()) {
      const targetUrl = initialSessionId
        ? new URL(
            `./sessions/${encodeURIComponent(initialSessionId)}`,
            snapshot.url.endsWith('/') ? snapshot.url : `${snapshot.url}/`,
          ).toString()
        : snapshot.url
      await targetWindow.loadURL(targetUrl)
    }
  }

  /** 将窗口切换回内置壳层状态页（启动中 / 错误诊断 / 外部服务选择）。 */
  async showShellPage(ensureOpen = false): Promise<void> {
    const win = ensureOpen ? await this.showOrCreate() : this.getWindow()
    if (!win || win.isDestroyed()) return
    if (!isAllowedShellNavigation(win.webContents.getURL(), this.shellPageUrl)) {
      await win.loadURL(this.shellPageUrl)
    }
  }

  /** 主动关闭并销毁窗口（用于应用退出收尾）。 */
  destroy(): void {
    clearTimeout(this.boundsTimer)
    const win = this.getWindow()
    if (win) {
      win.removeAllListeners('close')
      win.destroy()
    }
    this.window = null
  }

  /** 向当前已打开渲染页广播事件（用于更新状态、通知点击会话跳转与壳层状态同步）。 */
  sendToRenderer(channel: string, payload: unknown): void {
    const win = this.getWindow()
    if (!win || win.webContents.isDestroyed()) return
    win.webContents.send(channel, payload)
  }

  private attachSecurityHandlers(win: BrowserWindow): void {
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    win.webContents.on('will-navigate', (event, targetUrl) => {
      const allowedOrigin = this.supervisor.getAllowedOrigin()
      if (isAllowedGatewayNavigation(targetUrl, allowedOrigin) || isAllowedShellNavigation(targetUrl, this.shellPageUrl)) {
        return
      }
      event.preventDefault()
      if (isSafeExternalUrl(targetUrl)) {
        void shell.openExternal(targetUrl)
      }
    })
  }

  private attachLifecycleHandlers(win: BrowserWindow): void {
    const scheduleSaveBounds = () => {
      clearTimeout(this.boundsTimer)
      this.boundsTimer = setTimeout(() => {
        if (win.isDestroyed()) return
        const rect = win.isMaximized() ? win.getNormalBounds() : win.getBounds()
        this.settings.saveWindowBounds({
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          maximized: win.isMaximized(),
        })
      }, 250)
    }

    win.on('resize', scheduleSaveBounds)
    win.on('move', scheduleSaveBounds)
    win.on('maximize', scheduleSaveBounds)
    win.on('unmaximize', scheduleSaveBounds)

    win.on('close', (event) => {
      if (this.quitting) return
      const prefs = this.settings.getPreferences()
      if (prefs.closeBehavior === 'quit') {
        event.preventDefault()
        this.requestAppQuit()
        return
      }
      // 默认 tray 模式：直接销毁窗口释放渲染内存，保持托盘与 Gateway 后台存活。
      clearTimeout(this.boundsTimer)
      if (!win.isDestroyed()) {
        const rect = win.isMaximized() ? win.getNormalBounds() : win.getBounds()
        this.settings.saveWindowBounds({
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          maximized: win.isMaximized(),
        })
      }
    })

    win.on('focus', () => {
      this.emitLifecycle('focused', win)
    })

    win.on('closed', () => {
      if (this.window === win) {
        this.window = null
      }
      this.emitLifecycle('closed', win)
    })
  }

  private emitLifecycle(event: 'created' | 'focused' | 'closed', win: BrowserWindow): void {
    for (const listener of [...this.lifecycleListeners]) {
      try { listener(event, win) } catch { /* 忽略单个订阅者异常 */ }
    }
  }

  /**
   * 生成 Windows 标题栏控制按钮覆层配置：
   * 采用透明背景与 47px 高度，与 Web 48px 顶栏融合且不遮挡 1px 底边框。
   */
  private windowsOverlayOptions(): { color: string; symbolColor: string; height: number } {
    const dark = nativeTheme.shouldUseDarkColors
    return {
      color: '#00000000',
      symbolColor: dark ? '#e5e7eb' : '#111827',
      height: 47,
    }
  }

  private syncWindowsTitleBarOverlay(): void {
    if (process.platform !== 'win32') return
    const win = this.getWindow()
    if (!win) return
    try {
      win.setTitleBarOverlay(this.windowsOverlayOptions())
    } catch {
      // 某些 Windows 版本不支持动态更新 overlay 时安全忽略。
    }
  }
}
