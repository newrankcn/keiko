import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KeikoUpdateOperation, SystemSettings } from '@keiko/protocol/gateway'
import { SystemUpdateButton } from '../src/app/SystemUpdateButton.js'
import { useSystemUpdates } from '../src/app/useSystemUpdates.js'
import { usePermission } from '../src/features/auth/usePermission.js'
import { LeftSidebar } from '../src/features/sidebar-left/LeftSidebar.js'
import { getSystemUpdateActivity } from '../src/models/gateway/system-update-presentation.js'
import { shouldNotifyUpdate } from '../src/models/gateway/system-updates.js'
import type { UpdateSnapshot } from '../src/models/gateway/system-updates.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/app/useSystemUpdates.js', () => ({ useSystemUpdates: vi.fn() }))
vi.mock('../src/features/auth/usePermission.js', () => ({
  useAuth: () => ({ authMode: null, principal: null }),
  usePermission: vi.fn(),
}))
vi.mock('../src/models/gateway/api.js', () => ({
  applyUpdate: vi.fn(), changeMyPassword: vi.fn(), checkForUpdates: vi.fn(),
  getGatewayInstanceId: () => 'inst-update', getGatewayStatus: vi.fn(), getSystemSettings: vi.fn(),
  getUpdateStatus: vi.fn(), isGatewayAuthenticationError: vi.fn(), updateSystemSettings: vi.fn(),
}))

const settings: SystemSettings = {
  currentVersion: '0.3.0', product: 'service', sourceType: 'oss-distribution',
  channel: 'stable', registry: 'https://releases.example.com/',
}
const checkedAt = '2026-12-01T09:00:00.000Z'
const startedAt = '2026-12-01T09:05:00.000Z'
const available = {
  settings, result: { ...settings, status: 'update_available', latestVersion: '0.3.1', checkedAt },
  status: { supported: true, active: false, operation: null }, checking: false, saving: false,
  submitting: false, connectionLost: false, error: '',
} as const satisfies UpdateSnapshot
const operation: KeikoUpdateOperation = {
  version: 1, id: 'op-update', idempotencyKey: 'request-update', channel: settings.channel,
  registry: settings.registry, previousGatewayVersion: settings.currentVersion, targetVersion: available.result.latestVersion,
  startedAt, state: 'running', processes: [], pendingSpawns: [],
  progress: [{ stage: 'preparing', startedAt }, { stage: 'installing', startedAt: '2026-12-01T09:06:00.000Z' }],
}
const updating = { ...available, status: { ...available.status, active: true, operation } }

function mockUpdateCache(skippedVersion?: string) {
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({
    'inst-update': { ...settings, version: 1, attemptedAt: Date.parse(checkedAt), skippedVersion },
  }) })
}

function renderSidebar(state: UpdateSnapshot) {
  vi.mocked(useSystemUpdates).mockReturnValue(state)
  const sidebar = createElement(LeftSidebar, {
    narrow: false, open: true, onOpenChange: vi.fn(), searchQuery: '', setSearchQuery: vi.fn(), children: null,
    updateAction: createElement(SystemUpdateButton, { returnTo: '/sessions/session-1' }), onOpenSettings: vi.fn(),
  })
  return renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(TooltipProvider, {}, sidebar)))
}

describe('齿轮旁的更新入口', () => {
  beforeEach(() => {
    vi.mocked(usePermission).mockImplementation((permission) => permission === 'system:manage')
    mockUpdateCache()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('有可提醒的版本时紧邻齿轮左侧，仅检查中、已跳过或无权限时隐藏', () => {
    const html = renderSidebar(available)
    const update = html.indexOf('aria-label="查看更新 · 发现新版本 0.3.1"')
    expect(update).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('aria-label="设置"')).toBeGreaterThan(update)
    expect(renderSidebar({ ...available, result: null, checking: true })).not.toContain('查看更新')
    expect(renderSidebar({ ...available, result: { ...available.result, status: 'up_to_date' } })).not.toContain('查看更新')

    mockUpdateCache('0.3.1')
    expect(renderSidebar(available)).not.toContain('查看更新')
    expect(shouldNotifyUpdate({ ...available, result: { ...available.result, latestVersion: '0.3.2' } })).toBe(true)

    vi.mocked(usePermission).mockReturnValue(false)
    const restricted = renderSidebar(updating)
    expect(restricted).not.toContain('查看更新')
    expect(restricted).toContain('aria-label="设置"')
  })

  it('提交及收尾前无阶段时显示不定进度，且不把历史记录当成当前进度', () => {
    const terminal = { ...operation, state: 'failed' } as const
    expect(getSystemUpdateActivity({ ...available, submitting: true, status: { ...available.status, operation: terminal } }))
      .toEqual({ kind: 'indeterminate', label: '正在提交更新' })
    expect(getSystemUpdateActivity({ ...available, status: { ...available.status, active: true } }))
      .toEqual({ kind: 'indeterminate', label: '等待确认更新状态' })
  })

  it('圆环只标识已记录阶段，断线和收尾保留最后进度', () => {
    const stages = [
      { stage: 'preparing', state: 'completed' }, { stage: 'checking', state: 'pending' },
      { stage: 'installing', state: 'current' }, { stage: 'staging', state: 'pending' },
      { stage: 'restarting', state: 'pending' }, { stage: 'verifying', state: 'pending' },
    ]
    expect(getSystemUpdateActivity(updating)).toEqual({ kind: 'stages', label: '正在更新 · 当前步骤：下载并安装', stages })
    const disconnected = { ...updating, settings: { ...settings, product: 'desktop' } as const, connectionLost: true }
    expect(getSystemUpdateActivity(disconnected)).toEqual({ kind: 'stages', label: '等待重连 · 最后步骤：准备应用文件', stages })
    const html = renderSidebar(disconnected)
    expect(html).toContain('aria-label="查看更新 · 等待重连 · 最后步骤：准备应用文件"')
    expect(html.match(/stroke-dasharray=/g)).toHaveLength(stages.length)
    expect(html).not.toContain('aria-valuenow')

    const finishing = { ...updating, status: { ...updating.status, operation: { ...operation, state: 'succeeded' } as const } }
    expect(getSystemUpdateActivity(finishing)).toEqual({ kind: 'stages', label: '正在收尾 · 最后步骤：下载并安装', stages })
  })

  it('成功后不再提醒刚安装的版本，失败后仍沿用跳过规则', () => {
    const finished = { ...operation, finishedAt: '2026-12-01T09:07:00.000Z' }
    const success = { ...available, status: { ...available.status, operation: { ...finished, state: 'succeeded' } as const } }
    expect(getSystemUpdateActivity(success)).toBeNull()
    expect(shouldNotifyUpdate(success)).toBe(false)
    const failed = { ...available, status: { ...available.status, operation: { ...finished, state: 'failed' } as const } }
    expect(getSystemUpdateActivity(failed)).toBeNull()
    expect(shouldNotifyUpdate(failed)).toBe(true)
    mockUpdateCache('0.3.1')
    expect(shouldNotifyUpdate(failed)).toBe(false)
  })
})
