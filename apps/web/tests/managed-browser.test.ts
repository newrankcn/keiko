import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserStateView } from '@keiko/protocol/gateway'
import { formatBrowserTabAddress, isCurrentBrowserAddressTarget, parseBrowserAddress } from '../src/features/managed-browser/browser-address.js'
import { createBrowserTabHover } from '../src/features/managed-browser/browser-tab-hover.js'
import { startAndTakeOverBrowser } from '../src/features/managed-browser/browser-takeover.js'
import { browserPagePoint } from '../src/features/managed-browser/useBrowserCanvas.js'
import {
  closeRightSidebarTab,
  createInitialRightSidebarState,
  getActiveBuiltinPage,
  getBuiltinTabId,
  openNewTab,
  selectPageFromNewTab,
  toggleBuiltinShortcutTab,
} from '../src/models/layout/right-sidebar.js'

function runningBrowser(owner: BrowserStateView['owner'] = { kind: 'idle', epoch: 1 }): BrowserStateView {
  return {
    status: 'running',
    environment: null,
    owner,
    page: { epoch: 1, activeTabId: null, tabs: [], viewport: null, dialog: null },
    viewerCount: 0,
  }
}

describe('浏览器右侧栏标签', () => {
  it('从顶栏和新建标签进入同一个标签，收起时保留，关闭时移除', () => {
    const browserTab = { kind: 'builtin', pageId: 'browser' } as const
    const browserId = getBuiltinTabId('browser')
    let state = selectPageFromNewTab(openNewTab(createInitialRightSidebarState()), browserTab)
    expect(state.activeTabId).toBe(browserId)
    expect(getActiveBuiltinPage(state)).toBe('browser')

    state = toggleBuiltinShortcutTab(state, 'browser')
    expect(state.open).toBe(false)
    expect(getActiveBuiltinPage(state)).toBeNull()
    expect(state.tabs).toHaveLength(1)

    state = toggleBuiltinShortcutTab(state, 'browser')
    state = selectPageFromNewTab(openNewTab(state), browserTab)
    expect(state.activeTabId).toBe(browserId)
    expect(state.tabs).toHaveLength(1)

    state = toggleBuiltinShortcutTab(state, 'git')
    expect(getActiveBuiltinPage(state)).toBe('git')
    state = toggleBuiltinShortcutTab(state, 'browser')
    expect(getActiveBuiltinPage(state)).toBe('browser')
    expect(state.tabs).toHaveLength(2)
    expect(getActiveBuiltinPage(closeRightSidebarTab(state, browserId))).toBe('git')
  })
})

describe('网页标签悬停', () => {
  afterEach(() => vi.useRealTimers())

  it('切换标签后重新计满两秒', () => {
    vi.useFakeTimers()
    const show = vi.fn()
    const hover = createBrowserTabHover(show)
    hover.schedule('tab-1')
    vi.advanceTimersByTime(1999)
    expect(show).not.toHaveBeenCalled()

    hover.schedule('tab-2')
    vi.advanceTimersByTime(1999)
    expect(show).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(show).toHaveBeenCalledExactlyOnceWith('tab-2')
  })

  it('离开标签或浏览器面板后可取消待显示的提示', () => {
    vi.useFakeTimers()
    const show = vi.fn()
    const hover = createBrowserTabHover(show)
    hover.schedule('tab-1')
    vi.advanceTimersByTime(1000)
    hover.cancel()
    vi.advanceTimersByTime(2000)
    expect(show).not.toHaveBeenCalled()
  })
})

describe('网页地址', () => {
  const fullUrl = 'https://example.com:8443/docs?a=1#details'

  it('默认只展示站点与非默认端口，开启偏好后保留完整网址', () => {
    expect(formatBrowserTabAddress(fullUrl, false)).toBe('example.com:8443')
    expect(formatBrowserTabAddress('https://example.com:443/docs', false)).toBe('example.com')
    expect(formatBrowserTabAddress(fullUrl, true)).toBe(fullUrl)
    expect(formatBrowserTabAddress('about:blank', true)).toBe('')
    expect(formatBrowserTabAddress('about:blank', false)).toBe('')
  })

  it('将完整网址提交给浏览器并保留查询参数和片段', () => {
    expect(parseBrowserAddress(`  ${fullUrl}  `)).toEqual({ url: fullUrl })
  })

  it.each([
    'example.com', 'file:///example', 'https://', 'https://user:pass@example.com',
    'https://example.com/invalid path', 'https://example.com/' + '界'.repeat(2000),
  ])('拒绝无效的手工导航地址 %s', (input) => {
    expect(parseBrowserAddress(input)).toHaveProperty('error')
  })

  it('拒绝旧网页或旧页面代际上的地址提交', () => {
    const target = { tabId: 'tab-1', pageEpoch: 3 }
    expect(isCurrentBrowserAddressTarget(target, { activeTabId: 'tab-1', epoch: 3 })).toBe(true)
    expect(isCurrentBrowserAddressTarget(target, { activeTabId: 'tab-2', epoch: 3 })).toBe(false)
    expect(isCurrentBrowserAddressTarget(target, { activeTabId: 'tab-1', epoch: 4 })).toBe(false)
    expect(isCurrentBrowserAddressTarget(target, undefined)).toBe(false)
  })

  it('将缩放后的右栏画面坐标映射到 Chrome 的网页视口', () => {
    const rect = { left: 400, top: 80, width: 320, height: 200 }
    const viewport = { width: 1280, height: 800 }
    expect(browserPagePoint(rect, viewport, 560, 180)).toEqual({ x: 640, y: 400 })
    expect(browserPagePoint(rect, viewport, 721, 281)).toEqual({ x: 1279, y: 799 })
  })
})

describe('启动并接管', () => {
  it('先启动，再申请普通租约', async () => {
    const open = vi.fn(async () => runningBrowser())
    const takeOver = vi.fn(async () => {
      expect(open).toHaveBeenCalledOnce()
    })
    await startAndTakeOverBrowser(open, () => true, takeOver)
    expect(takeOver).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('收到已被其他用户接管的状态时继续观看', async () => {
    const open = vi.fn(async () => runningBrowser({
      kind: 'user', epoch: 2, userId: 'other', label: '另一用户', acquiredAt: '2026-01-01T00:00:00Z',
    }))
    const takeOver = vi.fn(async () => undefined)
    await startAndTakeOverBrowser(open, () => true, takeOver)
    expect(takeOver).not.toHaveBeenCalled()
  })

  it('启动期间离开面板或丢失操作权限后跳过接管', async () => {
    let active = true
    const takeOver = vi.fn(async () => undefined)
    const open = async () => {
      await Promise.resolve()
      return runningBrowser()
    }
    const startup = startAndTakeOverBrowser(open, () => active, takeOver)
    active = false
    await startup
    expect(takeOver).not.toHaveBeenCalled()
  })
})
