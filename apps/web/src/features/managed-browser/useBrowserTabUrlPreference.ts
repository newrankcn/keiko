import { useSyncExternalStore } from 'react'
import {
  DESKTOP_PREFERENCES_STORAGE_KEY,
  loadDesktopPreferences,
  rememberBrowserTabShowFullUrl,
} from '../../models/gateway/desktop-preferences.js'

const listeners = new Set<() => void>()

function subscribe(notify: () => void) {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === DESKTOP_PREFERENCES_STORAGE_KEY || event.key === null) notify()
  }
  listeners.add(notify)
  window.addEventListener('storage', handleStorage)
  return () => {
    listeners.delete(notify)
    window.removeEventListener('storage', handleStorage)
  }
}

/** 读取当前实例的标签提示偏好，响应本页面和同源其他标签页的保存。 */
export function useBrowserTabShowFullUrl(): boolean {
  return useSyncExternalStore(subscribe, () => loadDesktopPreferences().browserTabShowFullUrl, () => false)
}

/** 偏好写入成功后通知当前页面，其他页面由 storage 事件同步。 */
export function setBrowserTabShowFullUrl(show: boolean): boolean {
  if (!rememberBrowserTabShowFullUrl(show)) return false
  for (const notify of listeners) notify()
  return true
}
