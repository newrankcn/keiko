import { app, Notification } from 'electron'
import type { KeikoDesktopNotificationInput } from '@keiko/protocol/gateway'
import type { MainWindowManager } from './window-manager.js'

/**
 * 原生系统通知与角标管理：
 * - 仅接受受限长度的非敏感短文案；
 * - 用户点击通知后自动唤起/聚焦主窗口，并向前端广播目标 sessionId 以便直达对应会话。
 */
export class DesktopNotificationManager {
  constructor(private readonly windowManager: MainWindowManager) {}

  notify(input: KeikoDesktopNotificationInput): void {
    if (!Notification.isSupported()) return
    const title = String(input.title ?? '').trim().slice(0, 120)
    const body = String(input.body ?? '').trim().slice(0, 300)
    if (!title && !body) return

    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim().slice(0, 200)
      : undefined

    const notification = new Notification({ title: title || 'Keiko', body })
    notification.on('click', () => {
      void this.windowManager.showOrCreate().then(() => {
        this.windowManager.sendToRenderer('keiko:notification-click', { sessionId })
      })
    })
    notification.show()
  }

  setBadgeCount(count: number): void {
    const safe = Number.isFinite(count) ? Math.max(0, Math.min(999, Math.floor(count))) : 0
    if (process.platform === 'darwin' && app.dock) {
      app.dock.setBadge(safe > 0 ? String(safe) : '')
      return
    }
    try {
      app.setBadgeCount(safe)
    } catch {
      // 部分桌面环境不支持任务栏角标时安全忽略。
    }
  }
}
