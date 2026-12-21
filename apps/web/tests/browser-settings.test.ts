import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { SettingsShell, resolveSettingsTab } from '../src/app/settings/SettingsShell.js'
import { isManagedBrowserAvailable } from '../src/models/gateway/api.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  isManagedBrowserAvailable: vi.fn(),
}))

describe('设置导航访问边界', () => {
  it('Gateway 提供浏览器能力时，只有观看权限也能访问浏览器设置', () => {
    vi.mocked(isManagedBrowserAvailable).mockReturnValue(true)
    const viewer = (code: PermissionCode) => code === 'browser:view'
    const operatorOnly = (code: PermissionCode) => code === 'browser:operate'
    expect(resolveSettingsTab('browser', viewer)).toBe('browser')
    expect(resolveSettingsTab('browser', operatorOnly)).toBe('appearance')
  })

  it('按能力隐藏浏览器设置，角色管理权限保留原默认页', () => {
    vi.mocked(isManagedBrowserAvailable).mockReturnValue(false)
    const viewer = (code: PermissionCode) => code === 'browser:view'
    const roleManager = (code: PermissionCode) => code === 'role:manage'
    expect(resolveSettingsTab('browser', viewer)).toBe('appearance')
    expect(resolveSettingsTab(undefined, roleManager)).toBe('roles')
  })

  it('没有管理权限仍可使用本地外观，不能直接打开系统设置', () => {
    const noPermissions = () => false
    expect(resolveSettingsTab(undefined, noPermissions)).toBe('appearance')
    expect(resolveSettingsTab('appearance', noPermissions)).toBe('appearance')
    expect(resolveSettingsTab('system', noPermissions)).toBe('appearance')
    expect(resolveSettingsTab('system', (code) => code === 'system:manage')).toBe('system')
    expect(resolveSettingsTab(undefined, () => true)).toBe('agents')

    const noop = () => undefined
    const shell = createElement(SettingsShell, {
      activeTab: 'appearance', onTabChange: noop, agents: [], defaultAgentId: '', agentsLoading: false,
      agentsError: '', onRefreshAgents: noop, onAgentUpdated: noop, onAgentDeleted: noop, onClose: noop,
      onAuthenticationRequired: noop, onAgentBindingsChanged: noop,
    })
    const html = renderToStaticMarkup(createElement(TooltipProvider, {}, shell))
    expect(html).toContain('settings-nav-group-app')
    expect(html).toContain('aria-label="外观主题模式"')
    for (const theme of ['浅色', '深色', '跟随系统']) expect(html).toContain(theme)
    expect(html).not.toContain('系统设置')
  })
})
