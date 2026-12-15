import { describe, expect, it, vi } from 'vitest'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { isManagedBrowserAvailable } from '../src/models/gateway/api.js'
import { canAccessBrowserSettings, canAccessSettings } from '../src/models/gateway/settings-access.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  isManagedBrowserAvailable: vi.fn(),
}))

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
