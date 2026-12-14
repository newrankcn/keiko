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
import {
  createPointerMoveThrottler, createWheelCoalescer, resolveRemoteKeyboardAction, scaleWheelDelta,
} from '../src/features/managed-browser/browser-input.js'
import {
  browserPagePoint, browserPlaybackError, extractAvcCodecString,
} from '../src/features/managed-browser/useBrowserCanvas.js'
import { buildLinuxDependencyCommand } from '../src/features/managed-browser/BrowserDiagnostics.js'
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
    videoBackend: 'selkies',
    environment: {
      platform: 'linux', arch: 'x64', osVersion: null, browser: null, browsers: [],
      videoCodecs: ['h264'], issues: [], selkies: { version: '2.3.0', udpPort: 17369, publicPort: 443 },
    },
    install: {
      status: 'idle', source: 'china', customSourceConfigured: false, supported: false,
      targetVersion: null, targetBytes: null, installedVersion: null, progress: null,
      downloadedBytes: null, totalBytes: null, errorCode: null,
    },
    selection: { browserId: 'chrome' },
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

describe('托管浏览器输入合并与编解码协商', () => {
  afterEach(() => vi.useRealTimers())

  it('首帧即时发送并按 16ms 窗口累加高频滚轮，同时修正行滚动步长', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const sent: Array<{ x: number; y: number; deltaX: number; deltaY: number; modifiers: number }> = []
    const coalescer = createWheelCoalescer(item => sent.push(item))

    expect(scaleWheelDelta(3, 1, 800)).toBe(120)
    expect(scaleWheelDelta(1, 2, 800)).toBe(800)

    coalescer.push({ x: 10, y: 20, deltaX: 0, deltaY: 15, modifiers: 0, pageEpoch: 1 })
    expect(sent).toEqual([{ x: 10, y: 20, deltaX: 0, deltaY: 15, modifiers: 0, pageEpoch: 1 }])

    vi.advanceTimersByTime(4)
    coalescer.push({ x: 12, y: 22, deltaX: 2, deltaY: 10, modifiers: 0, pageEpoch: 1 })
    vi.advanceTimersByTime(4)
    coalescer.push({ x: 15, y: 25, deltaX: 3, deltaY: 20, modifiers: 0, pageEpoch: 1 })
    expect(sent).toHaveLength(1)

    vi.advanceTimersByTime(8)
    expect(sent).toEqual([
      { x: 10, y: 20, deltaX: 0, deltaY: 15, modifiers: 0, pageEpoch: 1 },
      { x: 15, y: 25, deltaX: 5, deltaY: 30, modifiers: 0, pageEpoch: 1 },
    ])

    // 修饰键变化前先刷出旧批次。
    vi.advanceTimersByTime(2)
    coalescer.push({ x: 15, y: 25, deltaX: 0, deltaY: 12, modifiers: 0, pageEpoch: 1 })
    coalescer.push({ x: 15, y: 25, deltaX: 0, deltaY: -8, modifiers: 2, pageEpoch: 1 })
    expect(sent).toHaveLength(3)
    expect(sent[2]).toMatchObject({ deltaY: 12, modifiers: 0 })
    vi.advanceTimersByTime(16)
    expect(sent[3]).toMatchObject({ deltaY: -8, modifiers: 2 })
  })

  it('按拖拽 16ms / 悬停 33ms 限频指针移动，并在松开前立即发送最后的拖拽位置', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const sent: number[] = []
    const throttler = createPointerMoveThrottler(item => sent.push(item.action.x))
    const drag = (x: number) => ({
      action: { kind: 'pointer' as const, phase: 'move' as const, x, y: 10, buttons: 1, modifiers: 0 },
      pageEpoch: 1,
    })
    const hover = (x: number) => ({
      action: { kind: 'pointer' as const, phase: 'move' as const, x, y: 10, buttons: 0, modifiers: 0 },
      pageEpoch: 1,
    })

    throttler.push(drag(10))
    vi.advanceTimersByTime(5)
    throttler.push(drag(20))
    vi.advanceTimersByTime(5)
    throttler.push(drag(30))
    expect(sent).toEqual([10])
    vi.advanceTimersByTime(6)
    expect(sent).toEqual([10, 30])

    vi.advanceTimersByTime(4)
    throttler.push(drag(40))
    throttler.flush()
    expect(sent).toEqual([10, 30, 40])
    throttler.push(hover(45))
    throttler.cancel()
    vi.advanceTimersByTime(20)
    expect(sent).toEqual([10, 30, 40])

    // 悬停移动按 33ms 节流以减半公网悬停 IPC。
    vi.advanceTimersByTime(40)
    throttler.push(hover(50))
    vi.advanceTimersByTime(16)
    throttler.push(hover(60))
    expect(sent).toEqual([10, 30, 40, 50])
    vi.advanceTimersByTime(16)
    expect(sent).toEqual([10, 30, 40, 50])
    vi.advanceTimersByTime(1)
    expect(sent).toEqual([10, 30, 40, 50, 60])
  })

  it('为纯 Enter 补齐回车字符、自动映射 Mac 到 Linux 快捷键、识别复制并屏蔽 IME 尾随回车', () => {
    const base = { key: '', code: '', keyCode: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }

    expect(resolveRemoteKeyboardAction({ ...base, key: 'Enter', code: 'Enter', keyCode: 13 }, {
      phase: 'down', composing: false, clientIsMac: true, remotePlatform: 'linux',
    })).toEqual({
      kind: 'key',
      action: { kind: 'key', phase: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0, repeat: false, text: '\r' },
    })

    // IME 刚结束后的短窗回车应被忽略，避免误提交。
    expect(resolveRemoteKeyboardAction({ ...base, key: 'Enter', code: 'Enter', keyCode: 13 }, {
      phase: 'down', composing: false, clientIsMac: true, remotePlatform: 'linux', sinceCompositionEndMs: 20,
    })).toEqual({ kind: 'ignore' })

    // Mac 访问 Linux 容器时 Cmd+A 映射为 Ctrl+A，Cmd+C 转为远端复制。
    expect(resolveRemoteKeyboardAction({ ...base, key: 'a', code: 'KeyA', keyCode: 65, metaKey: true }, {
      phase: 'down', composing: false, clientIsMac: true, remotePlatform: 'linux',
    })).toMatchObject({ kind: 'key', action: { modifiers: 2, text: undefined } })

    expect(resolveRemoteKeyboardAction({ ...base, key: 'c', code: 'KeyC', keyCode: 67, metaKey: true }, {
      phase: 'down', composing: false, clientIsMac: true, remotePlatform: 'linux',
    })).toEqual({ kind: 'copy' })
  })

  it('播放前检查安全上下文和 H.264 能力，并按关键帧 SPS 配置解码器', async () => {
    const probe = vi.fn(async () => ({ supported: true }))
    const environment = {
      isSecureContext: true,
      VideoDecoder: { isConfigSupported: probe } as unknown as typeof VideoDecoder,
      EncodedVideoChunk: function EncodedVideoChunk() {} as unknown as typeof EncodedVideoChunk,
    }
    await expect(browserPlaybackError({ ...environment, isSecureContext: false })).resolves.toContain('HTTPS')
    await expect(browserPlaybackError({ isSecureContext: true })).resolves.toContain('WebCodecs')
    expect(probe).not.toHaveBeenCalled()
    await expect(browserPlaybackError(environment)).resolves.toBeNull()
    probe.mockResolvedValueOnce({ supported: false }).mockRejectedValueOnce(new Error('unsupported'))
    await expect(browserPlaybackError(environment)).resolves.toContain('H.264')
    await expect(browserPlaybackError(environment)).resolves.toContain('H.264')

    expect(extractAvcCodecString(Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x28, 0x00))).toBe('avc1.42e028')
    expect(extractAvcCodecString(Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x65, 0x88))).toBe('avc1.42e028')
  })

  it('按 Linux 发行版与缺失诊断生成精确的系统依赖安装命令', () => {
    expect(buildLinuxDependencyCommand({
      platform: 'darwin', arch: 'arm64', osVersion: '27.2', browser: null, browsers: [], videoCodecs: [], issues: ['browser-not-found'],
    })).toBeNull()

    expect(buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.8',
      distribution: { id: 'ubuntu', versionId: '24.04' },
      browser: null, browsers: [], videoCodecs: [],
      issues: ['virtual-display-missing'],
    })).toBe('sudo apt-get update && sudo apt-get install -y xvfb fonts-noto-cjk')

    expect(buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.8',
      distribution: { id: 'ubuntu', versionId: '26.04' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [],
      videoCodecs: [],
      issues: ['video-encoder-missing'],
    })).toBe('sudo apt-get update && sudo apt-get install -y ffmpeg')

    expect(buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.8',
      distribution: { id: 'ubuntu', versionId: '26.04' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [],
      videoCodecs: ['h264'],
      issues: [],
    })).toBeNull()

    const ubuntuFull = buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.8',
      distribution: { id: 'ubuntu', versionId: '24.04' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [], videoCodecs: [],
      missingLibraries: ['libnss3.so', 'libgbm.so.1'],
      issues: ['virtual-display-missing', 'missing-shared-libraries', 'video-encoder-missing'],
    })
    expect(ubuntuFull).toContain('apt-get install -y xvfb')
    expect(ubuntuFull).toContain('libasound2t64')
    expect(ubuntuFull).toContain('libnss3')

    const debian12 = buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.1',
      distribution: { id: 'debian', versionId: '12' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [], videoCodecs: [],
      missingLibraries: ['libasound.so.2'],
      issues: ['missing-shared-libraries'],
    })
    expect(debian12).toContain('libasound2 ')
    expect(debian12).not.toContain('xvfb')

    const rocky = buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '5.14',
      distribution: { id: 'rocky', versionId: '9' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [], videoCodecs: [],
      missingLibraries: ['libnss3.so'],
      issues: ['virtual-display-missing', 'missing-shared-libraries', 'video-encoder-missing'],
    })
    expect(rocky).toContain('sudo dnf install -y xorg-x11-server-Xvfb')
    expect(rocky).toContain('mesa-libgbm')
    expect(rocky).toContain('ffmpeg')
    expect(ubuntuFull).toContain('ffmpeg')
  })
})
