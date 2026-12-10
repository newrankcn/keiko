import { describe, expect, it, vi } from 'vitest'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { isManagedBrowserAvailable } from '../src/models/gateway/api.js'
import {
  DESKTOP_PREFERENCES_STORAGE_KEY,
  loadDesktopPreferences,
  rememberBrowserTabShowFullUrl,
  rememberSetupSkipped,
} from '../src/models/gateway/desktop-preferences.js'
import { canAccessBrowserSettings, canAccessSettings } from '../src/models/gateway/settings-access.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  isManagedBrowserAvailable: vi.fn(),
}))

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
}

describe('浏览器设置入口', () => {
  it('Gateway 提供浏览器能力时，仅观看权限即可进入设置', () => {
    vi.mocked(isManagedBrowserAvailable).mockReturnValue(true)
    const viewer = (code: PermissionCode) => code === 'browser:view'
    const operatorOnly = (code: PermissionCode) => code === 'browser:operate'
    expect(canAccessBrowserSettings(viewer)).toBe(true)
    expect(canAccessSettings(viewer)).toBe(true)
    expect(canAccessBrowserSettings(operatorOnly)).toBe(false)
    expect(canAccessSettings(operatorOnly)).toBe(false)
  })

  it('按能力隐藏浏览器设置，角色管理权限仍可进入设置中心', () => {
    vi.mocked(isManagedBrowserAvailable).mockReturnValue(false)
    const viewer = (code: PermissionCode) => code === 'browser:view'
    const roleManager = (code: PermissionCode) => code === 'role:manage'
    expect(canAccessBrowserSettings(viewer)).toBe(false)
    expect(canAccessSettings(viewer)).toBe(false)
    expect(canAccessSettings(roleManager)).toBe(true)
  })
})

describe('标签提示网址偏好', () => {
  it('默认关闭，按 Gateway 实例保存并保留其他设置', () => {
    const storage = memoryStorage()
    rememberSetupSkipped(true, storage, 'gateway-a')
    expect(loadDesktopPreferences(storage, 'gateway-a').browserTabShowFullUrl).toBe(false)
    expect(rememberBrowserTabShowFullUrl(true, storage, 'gateway-a')).toBe(true)
    expect(loadDesktopPreferences(storage, 'gateway-a')).toMatchObject({ browserTabShowFullUrl: true, setupSkipped: true })
    expect(loadDesktopPreferences(storage, 'gateway-b').browserTabShowFullUrl).toBe(false)
    rememberBrowserTabShowFullUrl(true, storage, 'gateway-b')
    expect(rememberBrowserTabShowFullUrl(false, storage, 'gateway-a')).toBe(true)
    expect(loadDesktopPreferences(storage, 'gateway-a').browserTabShowFullUrl).toBe(false)
    expect(loadDesktopPreferences(storage, 'gateway-b').browserTabShowFullUrl).toBe(true)
  })

  it('旧版缺字段和损坏的偏好都回退到关闭，写入异常可反馈', () => {
    const storage = memoryStorage()
    storage.setItem(DESKTOP_PREFERENCES_STORAGE_KEY, JSON.stringify({
      'gateway-a': { version: 1 }, 'gateway-b': { version: 1, browserTabShowFullUrl: 'true' },
    }))
    expect(loadDesktopPreferences(storage, 'gateway-a').browserTabShowFullUrl).toBe(false)
    expect(loadDesktopPreferences(storage, 'gateway-b').browserTabShowFullUrl).toBe(false)
    const readOnly = { ...storage, setItem: () => { throw new Error('Storage unavailable') } }
    expect(rememberBrowserTabShowFullUrl(true, readOnly, 'gateway-a')).toBe(false)
  })
})
