import { app, nativeImage, Notification, type BrowserWindow } from 'electron'
import type {
  KeikoDesktopNotificationHandoff,
  KeikoDesktopNotificationInput,
  KeikoDesktopRendererNotificationState,
} from '@keiko/protocol/gateway'
import { createWindowsBadgePngBuffer } from './badge-icon.js'

const MAX_DELIVERED_IDS = 256

/** 桌面托盘与角标联动所需的非敏感摘要。 */
export interface DesktopNotificationSummary {
  totalCount: number
  attentionCount: number
  firstSessionId?: string
}

/** 窗口与原生通知宿主适配器；默认绑定 Electron API，单测可注入纯内存替身。 */
export interface DesktopNotificationHost {
  isSupported(): boolean
  showNotification(
    options: { title: string; body: string; silent: boolean },
    onClick: () => void,
  ): void
  setDockBadge(text: string): void
  bounceDock(): void
  setBadgeCountFallback(count: number): void
  setWindowOverlayBadge(win: BrowserWindow | null, count: number): void
  flashWindowFrame(win: BrowserWindow | null, flag: boolean): void
}

/** 窗口管理器最小依赖边界，避免通知模块反向耦合完整窗口实现。 */
export interface NotificationWindowController {
  getWindow(): BrowserWindow | null
  isShowingGatewayConsole(): boolean
  showOrCreate(options?: { initialSessionId?: string }): Promise<BrowserWindow>
  sendToRenderer(channel: string, payload: unknown): void
}

function createElectronNotificationHost(): DesktopNotificationHost {
  return {
    isSupported: () => Notification.isSupported(),
    showNotification: (options, onClick) => {
      const notification = new Notification({
        title: options.title,
        body: options.body,
        silent: options.silent,
      })
      notification.on('click', onClick)
      notification.show()
    },
    setDockBadge: (text) => {
      if (process.platform === 'darwin' && app.dock) {
        app.dock.setBadge(text)
      }
    },
    bounceDock: () => {
      if (process.platform === 'darwin' && app.dock) {
        app.dock.bounce('informational')
      }
    },
    setBadgeCountFallback: (count) => {
      if (process.platform === 'darwin' || process.platform === 'win32') return
      try {
        app.setBadgeCount(count)
      } catch {
        // 部分桌面环境不支持任务栏角标时安全忽略。
      }
    },
    setWindowOverlayBadge: (win, count) => {
      if (process.platform !== 'win32' || !win || win.isDestroyed()) return
      try {
        if (count <= 0) {
          win.setOverlayIcon(null, '')
          return
        }
        const png = createWindowsBadgePngBuffer(count)
        if (!png) {
          win.setOverlayIcon(null, '')
          return
        }
        const label = count > 99 ? '99+' : String(count)
        win.setOverlayIcon(nativeImage.createFromBuffer(png), `${label} 条未读或待处理提醒`)
      } catch {
        // 个别 Windows 环境下覆盖图标受限时安全忽略。
      }
    },
    flashWindowFrame: (win, flag) => {
      if (process.platform !== 'win32' || !win || win.isDestroyed()) return
      try {
        win.flashFrame(flag)
      } catch {
        // 忽略受限环境异常。
      }
    },
  }
}

/**
 * 原生系统通知、跨平台角标与窗口切换交接管理：
 * - 维护有界 LRU 去重集，消除渲染页与托盘后台切换瞬间的重复弹窗；
 * - 兼容 macOS Dock 角标/轻跳与 Windows 任务栏覆层图标/闪烁；
 * - 托盘重建窗口时直接加载目标会话地址并保留 consumeHandoff 兜底，消除冷启动点击跳转竞态。
 */
export class DesktopNotificationManager {
  private readonly host: DesktopNotificationHost
  private readonly deliveredIds = new Set<string>()
  private readonly trayUnreadBySession = new Map<string, 'run_completed' | 'run_failed'>()
  private pendingSessionId: string | undefined
  private badgeCount = 0
  private attentionCount = 0
  private firstSessionId: string | undefined
  private rendererAuthenticated = false
  private rendererActiveSessionId: string | null = null
  private readonly rendererStateListeners = new Set<(state: KeikoDesktopRendererNotificationState) => void>()

  constructor(
    private readonly windowManager: NotificationWindowController,
    private readonly options: {
      host?: DesktopNotificationHost
      onSummaryChange?: (summary: DesktopNotificationSummary) => void
    } = {},
  ) {
    this.host = options.host ?? createElectronNotificationHost()
  }

  /** 是否已投递过指定事件 ID（供渲染页/托盘切换去重）。 */
  hasDelivered(id: string | undefined): boolean {
    if (!id) return false
    return this.deliveredIds.has(id)
  }

  isRendererAuthenticated(): boolean {
    return this.rendererAuthenticated
  }

  getRendererActiveSessionId(): string | null {
    return this.rendererActiveSessionId
  }

  getSummary(): DesktopNotificationSummary {
    return {
      totalCount: this.badgeCount,
      attentionCount: this.attentionCount,
      ...(this.firstSessionId ? { firstSessionId: this.firstSessionId } : {}),
    }
  }

  onRendererStateChange(listener: (state: KeikoDesktopRendererNotificationState) => void): () => void {
    this.rendererStateListeners.add(listener)
    return () => { this.rendererStateListeners.delete(listener) }
  }

  /** 弹出一条原生系统通知；若受限、内容为空或命中去重集则返回 false。 */
  notify(input: KeikoDesktopNotificationInput): boolean {
    if (!this.host.isSupported()) return false
    const title = String(input.title ?? '').trim().slice(0, 120)
    const body = String(input.body ?? '').trim().slice(0, 300)
    if (!title && !body) return false

    const id = typeof input.id === 'string' && input.id.trim()
      ? input.id.trim().slice(0, 200)
      : undefined
    if (id && this.deliveredIds.has(id)) return false
    if (id) this.rememberDeliveredId(id)

    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim().slice(0, 200)
      : undefined

    this.host.showNotification(
      {
        title: title || 'Keiko',
        body,
        silent: input.silent === true,
      },
      () => {
        void this.handleNotificationClick(sessionId)
      },
    )

    if (input.urgency === 'critical') {
      const win = this.windowManager.getWindow()
      const isFocused = Boolean(win && !win.isDestroyed() && win.isVisible() && win.isFocused())
      if (!isFocused) {
        this.host.bounceDock()
        if (win) this.host.flashWindowFrame(win, true)
      }
    }
    return true
  }

  /** 更新 macOS Dock、Windows 任务栏覆层与托盘提醒摘要。 */
  setBadgeCount(
    count: number,
    meta?: { attentionCount?: number; firstSessionId?: string },
  ): void {
    const safe = Number.isFinite(count) ? Math.max(0, Math.min(999, Math.floor(count))) : 0
    this.badgeCount = safe
    if (meta?.attentionCount !== undefined) {
      this.attentionCount = Math.max(0, Math.min(999, Math.floor(meta.attentionCount)))
    } else if (safe === 0) {
      this.attentionCount = 0
    }
    if (meta && 'firstSessionId' in meta) {
      this.firstSessionId = meta.firstSessionId
    } else if (safe === 0) {
      this.firstSessionId = undefined
    }

    const label = safe > 0 ? (safe > 99 ? '99+' : String(safe)) : ''
    this.host.setDockBadge(label)
    this.host.setBadgeCountFallback(safe)
    this.host.setWindowOverlayBadge(this.windowManager.getWindow(), safe)
    this.options.onSummaryChange?.(this.getSummary())
  }

  /** 窗口新建或恢复时重放当前 Windows 任务栏角标。 */
  handleWindowCreated(win: BrowserWindow): void {
    if (this.badgeCount > 0) {
      this.host.setWindowOverlayBadge(win, this.badgeCount)
    }
  }

  /** 窗口获得焦点后停止 Windows 任务栏闪烁。 */
  handleWindowFocused(win: BrowserWindow): void {
    this.host.flashWindowFrame(win, false)
  }

  /** 托盘无窗口期间记录终态未读会话，待窗口重开后交还前端恢复侧栏红点。 */
  recordTrayUnread(sessionId: string, kind: 'run_completed' | 'run_failed'): void {
    if (!sessionId.trim()) return
    // 失败优先级高于完成，避免连续更新覆盖失败红点。
    if (this.trayUnreadBySession.get(sessionId) === 'run_failed' && kind === 'run_completed') return
    this.trayUnreadBySession.set(sessionId, kind)
  }

  getTrayUnreadSessionIds(): ReadonlySet<string> {
    return new Set(this.trayUnreadBySession.keys())
  }

  /** 接收渲染页同步的认证与活跃会话状态；登出时立即清空所有角标与暂存记录。 */
  syncRendererState(state: KeikoDesktopRendererNotificationState): void {
    const authenticated = state?.authenticated === true
    const activeSessionId = typeof state?.activeSessionId === 'string' && state.activeSessionId.trim()
      ? state.activeSessionId.trim().slice(0, 200)
      : null
    this.rendererAuthenticated = authenticated
    this.rendererActiveSessionId = authenticated ? activeSessionId : null

    if (!authenticated) {
      this.pendingSessionId = undefined
      this.trayUnreadBySession.clear()
      this.setBadgeCount(0, { attentionCount: 0, firstSessionId: undefined })
    } else if (activeSessionId) {
      this.trayUnreadBySession.delete(activeSessionId)
    }

    for (const listener of [...this.rendererStateListeners]) {
      try {
        listener({
          authenticated: this.rendererAuthenticated,
          activeSessionId: this.rendererActiveSessionId,
        })
      } catch {
        // 单个监听者异常不影响其他状态同步。
      }
    }
  }

  /** 原子拉取并清空窗口冷启动待跳转会话 ID 与托盘期间累积未读会话。 */
  consumeHandoff(): KeikoDesktopNotificationHandoff {
    const pendingSessionId = this.pendingSessionId
    this.pendingSessionId = undefined
    const unreadSessions = [...this.trayUnreadBySession.entries()].map(([sessionId, kind]) => ({
      sessionId,
      kind,
    }))
    this.trayUnreadBySession.clear()
    return {
      ...(pendingSessionId ? { pendingSessionId } : {}),
      unreadSessions,
    }
  }

  private async handleNotificationClick(sessionId: string | undefined): Promise<void> {
    if (sessionId) this.trayUnreadBySession.delete(sessionId)
    const existing = this.windowManager.getWindow()
    if (existing && !existing.isDestroyed() && this.windowManager.isShowingGatewayConsole()) {
      await this.windowManager.showOrCreate()
      this.windowManager.sendToRenderer('keiko:notification-click', { sessionId })
      return
    }
    if (sessionId) {
      this.pendingSessionId = sessionId
    }
    await this.windowManager.showOrCreate(sessionId ? { initialSessionId: sessionId } : undefined)
  }

  private rememberDeliveredId(id: string): void {
    if (this.deliveredIds.has(id)) return
    this.deliveredIds.add(id)
    if (this.deliveredIds.size > MAX_DELIVERED_IDS) {
      const oldest = this.deliveredIds.values().next().value
      if (oldest !== undefined) this.deliveredIds.delete(oldest)
    }
  }
}
