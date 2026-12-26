import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  normalizeNotificationPreferences,
  type NotificationPreferences,
  type NotificationPreferencesPatch,
} from '@keiko/protocol/gateway'
import { getDesktopBridge } from '../desktop/bridge.js'
import { getGatewayInstanceId } from '../gateway/api.js'

/** Web 端按 Gateway 实例隔离持久化消息通知偏好的键名。 */
export const NOTIFICATION_PREFERENCES_STORAGE_KEY = 'keiko.notifications.preferences.v1'

export interface NotificationPreferenceStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function resolveBrowserStorage(): NotificationPreferenceStorage | undefined {
  try {
    return typeof globalThis.localStorage === 'undefined' ? undefined : globalThis.localStorage
  } catch {
    return undefined
  }
}

function readPreferencesMap(storage: NotificationPreferenceStorage): Record<string, unknown> {
  try {
    const raw = storage.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** 读取当前 Gateway 实例保存在浏览器的本地通知偏好；无记录或损坏时返回安全默认值。 */
export function loadWebNotificationPreferences(
  storage: NotificationPreferenceStorage | undefined = resolveBrowserStorage(),
  instanceId: string | undefined = getGatewayInstanceId(),
): NotificationPreferences {
  if (!storage || !instanceId) {
    return normalizeNotificationPreferences(undefined, DEFAULT_NOTIFICATION_PREFERENCES)
  }
  const map = readPreferencesMap(storage)
  const raw = Object.hasOwn(map, instanceId) ? map[instanceId] : undefined
  return normalizeNotificationPreferences(raw as NotificationPreferencesPatch | undefined, DEFAULT_NOTIFICATION_PREFERENCES)
}

/** 将通知偏好按 Gateway 实例写入浏览器本地存储，忽略配额或隐私模式写入异常。 */
export function saveWebNotificationPreferences(
  preferences: NotificationPreferences,
  storage: NotificationPreferenceStorage | undefined = resolveBrowserStorage(),
  instanceId: string | undefined = getGatewayInstanceId(),
): boolean {
  if (!storage || !instanceId) return false
  try {
    const nextMap: Record<string, unknown> = {
      ...readPreferencesMap(storage),
      [instanceId]: preferences,
    }
    storage.setItem(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify(nextMap))
    return true
  } catch {
    return false
  }
}

/**
 * 加载当前端的通知偏好：
 * - Electron 桌面端以主进程 `desktop-settings.json` 为真相源，确保窗口关闭进托盘后保持一致；
 * - 普通浏览器从按实例隔离的 localStorage 读取。
 */
export async function loadActiveNotificationPreferences(): Promise<NotificationPreferences> {
  const bridge = getDesktopBridge()
  if (bridge) {
    try {
      const desktopPrefs = await bridge.window.getPreferences()
      return normalizeNotificationPreferences(desktopPrefs.notifications, DEFAULT_NOTIFICATION_PREFERENCES)
    } catch {
      return loadWebNotificationPreferences()
    }
  }
  return loadWebNotificationPreferences()
}

/** 合并并持久化通知偏好补丁，返回规范化后的最新完整偏好。 */
export async function persistNotificationPreferences(
  current: NotificationPreferences,
  patch: NotificationPreferencesPatch,
): Promise<NotificationPreferences> {
  const next = normalizeNotificationPreferences(patch, current)
  const bridge = getDesktopBridge()
  if (bridge) {
    const updated = await bridge.window.updatePreferences({ notifications: next })
    return normalizeNotificationPreferences(updated.notifications, next)
  }
  saveWebNotificationPreferences(next)
  return next
}
