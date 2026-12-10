import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserStateView } from '@keiko/protocol/gateway'
import {
  formatBrowserTabAddress,
  formatBrowserZoomLabel,
  parseBrowserAddress,
  resolveBrowserShortcut,
  stepBrowserZoom,
} from '../src/features/managed-browser/browser-address.js'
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
    selection: { browserId: 'chrome', mode: 'managed' },
    activeMode: 'managed',
    owner,
    page: {
      epoch: 1, activeTabId: null, tabs: [], viewport: null, dialog: null,
      loading: false, canGoBack: false, canGoForward: false,
    },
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

  it('将完整网址提交给浏览器并保留查询参数和片段，同时智能补全域名和回环地址', () => {
    expect(parseBrowserAddress(`  ${fullUrl}  `)).toEqual({ url: fullUrl })
    expect(parseBrowserAddress('example.com')).toEqual({ url: 'https://example.com/' })
    expect(parseBrowserAddress('github.com/org/repo?tab=1#top')).toEqual({ url: 'https://github.com/org/repo?tab=1#top' })
    expect(parseBrowserAddress('localhost:16270/settings')).toEqual({ url: 'http://localhost:16270/settings' })
    expect(parseBrowserAddress('127.0.0.1:8080/health')).toEqual({ url: 'http://127.0.0.1:8080/health' })
    expect(parseBrowserAddress('[::1]:3000')).toEqual({ url: 'http://[::1]:3000/' })
  })

  it.each([
    '', '   ', 'hello', '.example.com', 'example..com', 'file:///example', 'chrome://settings',
    'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com', 'https://',
    'https://user:pass@example.com', 'https://example.com/invalid path', 'https://example.com/' + '界'.repeat(2000),
  ])('拒绝无效的手工导航地址 %s', (input) => {
    expect(parseBrowserAddress(input)).toHaveProperty('error')
  })

  it('按预设档位步进前端画布缩放并格式化标签', () => {
    expect(formatBrowserZoomLabel('fit')).toBe('适应')
    expect(formatBrowserZoomLabel(1.25)).toBe('125%')
    expect(stepBrowserZoom('fit', 'in', 0.42)).toBe(0.5)
    expect(stepBrowserZoom('fit', 'in', 0.9)).toBe(1)
    expect(stepBrowserZoom('fit', 'out', 0.9)).toBe(0.75)
    expect(stepBrowserZoom(1, 'in')).toBe(1.25)
    expect(stepBrowserZoom(2, 'in')).toBe(2)
    expect(stepBrowserZoom(0.5, 'out')).toBe(0.5)
  })

  it('映射浏览器外壳快捷键而不干扰常规网页编辑键', () => {
    const base = { key: '', code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'ArrowLeft', code: 'ArrowLeft' })).toBe('back')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'ArrowRight', code: 'ArrowRight' })).toBe('forward')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'r', code: 'KeyR' })).toBe('reload')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'l', code: 'KeyL' })).toBe('focus-address')
    expect(resolveBrowserShortcut({ ...base, metaKey: true, key: 'l', code: 'KeyL' })).toBe('focus-address')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 't', code: 'KeyT' })).toBe('new-tab')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'w', code: 'KeyW' })).toBe('close-tab')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'f', code: 'KeyF' })).toBe('toggle-expand')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '=', code: 'Equal' })).toBe('zoom-in')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '-', code: 'Minus' })).toBe('zoom-out')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '0', code: 'Digit0' })).toBe('zoom-reset')
    expect(resolveBrowserShortcut({ ...base, key: 'F5', code: 'F5' })).toBe('reload')
    expect(resolveBrowserShortcut({ ...base, metaKey: true, key: 'c', code: 'KeyC' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, ctrlKey: true, key: 'v', code: 'KeyV' })).toBeNull()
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
