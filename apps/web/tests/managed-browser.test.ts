import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserStateView } from '@keiko/protocol/gateway'
import {
  formatBrowserZoomLabel,
  resolveBrowserShortcut,
  stepBrowserZoom,
} from '../src/features/managed-browser/browser-address.js'
import { startAndTakeOverBrowser } from '../src/features/managed-browser/browser-takeover.js'
import {
  createWheelCoalescer, resolveRemoteKeyboardAction, scaleWheelDelta,
} from '../src/features/managed-browser/browser-input.js'
import { createBrowserPointerInput } from '../src/features/managed-browser/browser-pointer.js'
import {
  browserPagePoint, formatBrowserCursorCss, measureInitialBrowserViewport, resolveAdaptiveBrowserViewport,
} from '../src/features/managed-browser/useBrowserCanvas.js'
import { BrowserEnvironmentDetails, BrowserNotices, buildLinuxDependencyCommand } from '../src/features/managed-browser/BrowserDiagnostics.js'
import { BrowserInstallCard } from '../src/features/managed-browser/BrowserInstallCard.js'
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
    restrictions: 'verified',
    videoBackend: 'selkies',
    environment: {
      platform: 'linux', arch: 'x64', osVersion: null, browser: null, browsers: [],
      videoCodecs: ['h264'], issues: [], selkies: { version: '2.3.0', maxBitrateKbps: 5000 },
    },
    install: {
      status: 'idle', source: 'china', customSourceConfigured: false, supported: false,
      targetVersion: null, targetBytes: null, installedVersion: null, progress: null,
      downloadedBytes: null, totalBytes: null, errorCode: null,
    },
    selection: { browserId: 'chrome' },
    owner,
    page: { epoch: 1, viewport: null },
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

describe('前端画布缩放、视图快捷键与原生光标', () => {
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

  it('仅保留面板视图快捷键，将地址栏/标签/刷新快捷键交由原生 Chrome 处理', () => {
    const base = { key: '', code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'f', code: 'KeyF' })).toBe('toggle-expand')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '=', code: 'Equal' })).toBe('zoom-in')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '-', code: 'Minus' })).toBe('zoom-out')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: '0', code: 'Digit0' })).toBe('zoom-reset')
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 'l', code: 'KeyL' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, metaKey: true, key: 'l', code: 'KeyL' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, altKey: true, key: 't', code: 'KeyT' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, key: 'F5', code: 'F5' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, metaKey: true, key: 'c', code: 'KeyC' })).toBeNull()
    expect(resolveBrowserShortcut({ ...base, ctrlKey: true, key: 'v', code: 'KeyV' })).toBeNull()
  })

  it('将 Selkies 原生 PNG 光标转换为 CSS cursor 值，并将缩放后的坐标映射到远端视口', () => {
    expect(formatBrowserCursorCss(null)).toBe('default')
    expect(formatBrowserCursorCss({ pngBase64: '', width: 0, height: 0, hotX: 0, hotY: 0, handle: 0 })).toBe('none')
    expect(formatBrowserCursorCss({ pngBase64: 'iVBORw0KGgo=', width: 24, height: 24, hotX: 4, hotY: 2, handle: 9 }))
      .toBe('url("data:image/png;base64,iVBORw0KGgo=") 4 2, auto')

    const rect = { left: 400, top: 80, width: 320, height: 200 }
    const viewport = { width: 1280, height: 800 }
    expect(browserPagePoint(rect, viewport, 560, 180)).toEqual({ x: 640, y: 400 })
    expect(browserPagePoint(rect, viewport, 721, 281)).toEqual({ x: 1279, y: 799 })
  })
})

describe('共享浏览器诊断', () => {
  it('分开呈现安装、候选与实测，不将服务器出帧与页面合成混为一谈', () => {
    const current = runningBrowser()
    const state: BrowserStateView = {
      ...current, install: { ...current.install, installedVersion: '159.0.8154.58' },
      environment: {
        ...current.environment!, browser: { product: 'chrome', version: '156.0.0.1' },
        browsers: [{ id: 'chrome', product: 'chrome', name: 'Chrome', isSystemDefault: true, version: '156.0.0.1', libraries: 'unknown' }],
        host: { sampledAt: '2026-01-01T00:00:00Z', language: 'zh-CN', timeZone: 'Asia/Shanghai', trustStore: 'readable', chineseFonts: 'unknown', rejected: [] },
      },
      runtime: {
        source: 'system', product: 'chrome', version: '157.0.1.2', language: 'C.UTF-8', profile: 'reused',
        sandbox: 'disabled', compositing: 'software', wayland: 'ready', video: 'first-frame',
      },
    }
    const html = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, { state }))
    for (const label of ['159.0.8154.58', '156.0.0.1', '157.0.1.2', '与检测版本不同', '共享库检查：未知', '页面合成：软件', '已收到首帧', 'Asia/Shanghai']) {
      expect(html).toContain(label)
    }
    const notice = renderToStaticMarkup(createElement(BrowserNotices, { state }))
    expect(notice).toContain('已禁用浏览器沙箱')
    expect(notice).not.toContain('157.0.1.2')
  })

  it('在安装前和补齐显示组件后都说明 Gateway 的启动限制，避免误报已装内置 Chrome', () => {
    const initial = runningBrowser()
    for (const installed of [false, true]) {
      const state: BrowserStateView = {
        ...initial, status: 'unavailable', restrictions: 'unconfirmed',
        environment: { ...initial.environment!, issues: ['browser-restriction-verifier-unavailable'] },
        install: { ...initial.install, supported: true, managed: installed, pending: installed ? [] : ['selkies'] },
      }
      const notices = renderToStaticMarkup(createElement(BrowserNotices, { state }))
      expect(notices).toContain('无法验证扩展和管理页限制')
      const card = renderToStaticMarkup(createElement(BrowserInstallCard, {
        state, canOperate: true, busy: false, onInstall: vi.fn(), onCancelInstall: vi.fn(), onUninstall: vi.fn(),
      }))
      expect(card).toContain(installed ? '显示组件已安装' : '将复用已有浏览器')
      expect(card).not.toContain('内置 Chrome 已安装')
    }
  })

  it.each([
    ['browser-policy-isolation-unavailable', '非特权 bubblewrap'],
    ['browser-policy-conflict', '现有 Chrome 管理配置'],
    ['browser-policy-verification-failed', '未通过扩展或管理页限制检查'],
  ] as const)('显示 %s 的具体原因，不建议反复安装', (issue, message) => {
    const initial = runningBrowser()
    const state: BrowserStateView = {
      ...initial, status: 'unavailable', restrictions: 'unconfirmed',
      environment: { ...initial.environment!, browser: { product: 'chrome', version: '159.0.8154.58' }, issues: [issue] },
    }
    const html = renderToStaticMarkup(createElement(BrowserNotices, { state }))
    expect(html).toContain(message)
    expect(html).not.toContain('未确认扩展与管理页限制')
    expect(html).not.toContain('请在设置中安装')
  })

  it('回收失败和策略缺失分别给出操作建议，停止后不展示实际版本', () => {
    const state: BrowserStateView = {
      ...runningBrowser(), status: 'error', restrictions: 'unconfirmed',
      lifecycle: { reason: 'policy-lost', cleanup: 'failed', profile: 'retained', canRestart: false },
    }
    const html = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, { state }))
    expect(html).toContain('重试回收')
    expect(html).toContain('生效证明已失效')
    expect(html).not.toContain('当前运行')
  })

  it('空闲自动关闭在工作台直接给出原因与数据保留说明，设置页只读展示固定 10 分钟策略', () => {
    const state: BrowserStateView = {
      ...runningBrowser(), status: 'stopped', restrictions: 'unconfirmed',
      lifecycle: { reason: 'idle', cleanup: 'complete', profile: 'retained', canRestart: true },
    }
    const notices = renderToStaticMarkup(createElement(BrowserNotices, { state }))
    expect(notices).toContain('已因 10 分钟未操作自动关闭')
    expect(notices).toContain('共享 Profile 已保留')
    const details = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, { state }))
    expect(details).toContain('自动关闭：10 分钟未操作自动关闭')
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

  it('旧快照可查看，缺少本次限制证明不请求租约', async () => {
    const takeOver = vi.fn(async () => undefined)
    for (const restrictions of [undefined, 'unconfirmed', 'unsupported'] as const) {
      await startAndTakeOverBrowser(async () => ({ ...runningBrowser(), restrictions }), () => true, takeOver)
    }
    expect(takeOver).not.toHaveBeenCalled()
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

function pointerEvent(clientX: number, overrides: Partial<PointerEvent> = {}) {
  return { pointerId: 1, button: 0, buttons: 1, clientX, clientY: 10, timeStamp: performance.now(), ...overrides } as PointerEvent
}

function pointerFixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const rect = { left: 0, top: 0, width: 100, height: 100 }
  const viewport = { width: 100, height: 100, pageEpoch: 7 }
  const sent: [string, number, number, number][] = []
  const send = vi.fn<Parameters<typeof createBrowserPointerInput>[0]>(action => {
    sent.push([action.phase, action.x, action.y, action.buttons])
    return true
  })
  const active = vi.fn()
  const error = vi.fn()
  const input = createBrowserPointerInput(send, active, error)
  const down = () => input.down(pointerEvent(5), { x: 5, y: 10, modifiers: 0 }, viewport.pageEpoch)
  const move = (x: number, props?: Partial<PointerEvent>) => input.move(pointerEvent(x, props), rect, viewport)
  return { input, sent, send, active, error, down, move, rect, viewport }
}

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

  it('悬停按 16ms 发送最新位置，按下后取消尚未发送的悬停', () => {
    const { down, move, sent } = pointerFixture()
    move(10, { buttons: 0 })
    move(20, { buttons: 0 })
    move(30, { buttons: 0 })
    vi.advanceTimersByTime(15)
    expect(sent).toEqual([['move', 10, 10, 0]])
    vi.advanceTimersByTime(1)
    move(40, { buttons: 0 })
    down()
    vi.advanceTimersByTime(20)
    expect(sent.slice(1)).toEqual([['move', 30, 10, 0], ['down', 5, 10, 1]])
  })

  it('首点立即发送，4 ms 内只压缩短直线，不跨越折返、修饰键变化和长段', () => {
    const { down, move, sent, input } = pointerFixture()
    down()
    move(9)
    for (const x of [10, 11, 12, 13, 14, 13]) move(x)
    move(12, { shiftKey: true })
    move(11)
    move(6)
    vi.advanceTimersByTime(3)
    expect(sent.map(item => item[1])).toEqual([5, 9])
    vi.advanceTimersByTime(1)
    expect(sent.map(item => item[1])).toEqual([5, 9, 10, 14, 13, 12, 11, 6])
    input.finish(1)
    expect(sent.at(-1)).toEqual(['up', 6, 10, 0])
  })

  it('快速转弯保留合并采样和松开前末点，其他指针及重复收笔不会打断当前拖动', () => {
    const { input, down, move, sent, active } = pointerFixture()
    down()
    move(10)
    move(30, { getCoalescedEvents: () => [pointerEvent(20, { clientY: 30 }), pointerEvent(30)] })
    move(45, { pointerId: 2 })
    input.finish(2)
    expect(sent).toHaveLength(2)
    input.finish(1, { x: 40, y: 15, modifiers: 0 })
    input.finish(1)
    vi.advanceTimersByTime(40)
    expect(sent).toEqual([
      ['down', 5, 10, 1], ['move', 10, 10, 1], ['move', 20, 30, 1],
      ['move', 30, 10, 1], ['move', 40, 15, 1], ['up', 40, 15, 0],
    ])
    expect(active.mock.calls).toEqual([[true], [false]])
  })

  it('原始移动和随后合并的 pointermove 不重复回描，普通移动仍能独立采样', () => {
    const { input, down, move, sent } = pointerFixture()
    down()
    const samples = [pointerEvent(10), pointerEvent(15, { clientY: 30 }), pointerEvent(20)]
    move(20, { type: 'pointerrawupdate', getCoalescedEvents: () => samples })
    move(25, { type: 'pointerrawupdate' })
    move(25, { type: 'pointermove', getCoalescedEvents: () => [...samples, pointerEvent(25)] })
    move(30, { type: 'pointermove', getCoalescedEvents: () => [] })
    vi.advanceTimersByTime(4)
    input.finish(1)
    expect(sent).toEqual([
      ['down', 5, 10, 1], ['move', 10, 10, 1], ['move', 15, 30, 1],
      ['move', 20, 10, 1], ['move', 25, 10, 1], ['move', 30, 10, 1], ['up', 30, 10, 0],
    ])
  })

  it('捕获失败仍由窗口跟踪同一指针，画布外松键保留末点并撤销监听', () => {
    const { input, down, rect, viewport, sent } = pointerFixture()
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    const emit = (type: string, x: number, buttons: number, pointerId = 1) => {
      target.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX: x, clientY: 10, buttons }))
    }
    const node = {
      setPointerCapture: () => { throw new Error('capture failed') },
    } as unknown as HTMLCanvasElement
    try {
      down()
      input.capture(node, () => rect, viewport)
      emit('pointermove', 20, 1)
      emit('pointerup', 30, 0, 2)
      emit('pointermove', 60, 1)
      emit('pointerup', 130, 0)
      emit('pointermove', 80, 0)
      vi.advanceTimersByTime(50)
      expect(sent).toEqual([
        ['down', 5, 10, 1], ['move', 20, 10, 1], ['move', 60, 10, 1],
        ['move', 99, 10, 1], ['up', 99, 10, 0],
      ])
      down()
      input.capture(node, () => rect, viewport)
      input.reset()
      emit('pointerup', 50, 0)
      emit('pointermove', 40, 0)
      vi.advanceTimersByTime(50)
      expect(sent).toHaveLength(6)
    } finally {
      input.reset()
      vi.unstubAllGlobals()
    }
  })

  it('失去按键状态时只在最后有效点收笔，不把悬停坐标当成拖动末点', () => {
    const { input, down, move, sent } = pointerFixture()
    down()
    move(20, { type: 'pointerrawupdate' })
    move(0, { type: 'pointermove', clientY: 0, buttons: 0 })
    input.finish(1)
    expect(sent).toEqual([['down', 5, 10, 1], ['move', 20, 10, 1], ['up', 20, 10, 0]])
  })

  it('高频采样保留拐角，失焦只在最后有效坐标松开', () => {
    const { input, down, move, sent } = pointerFixture()
    down()
    move(10)
    for (let x = 11; x <= 30; x++) move(x, { clientY: x === 20 ? 50 : 10 })
    vi.advanceTimersByTime(8)
    expect(sent).toContainEqual(['move', 20, 50, 1])
    expect(sent.at(-1)).toEqual(['move', 30, 10, 1])
    input.finish()
    move(40)
    expect(sent.at(-1)).toEqual(['up', 30, 10, 0])
  })

  it('短暂背压时仅补发未成功的点和松键，期间不允许下一笔抢先按下', () => {
    const { input, down, move, sent, send, error } = pointerFixture()
    down()
    move(10)
    move(20)
    send.mockReturnValueOnce(false)
    input.finish(1)
    expect(down()).toBe(false)
    expect(sent).toHaveLength(2)
    send.mockImplementationOnce(send.getMockImplementation()!).mockReturnValueOnce(false)
    vi.advanceTimersByTime(16)
    expect(sent.at(-1)).toEqual(['move', 20, 10, 1])
    vi.advanceTimersByTime(16)
    expect(sent.slice(2)).toEqual([['move', 20, 10, 1], ['up', 20, 10, 0]])
    expect(error).not.toHaveBeenCalled()
  })

  it('按下失败不凭移动重建拖动，切页后取消旧页面重试', () => {
    const { input, down, move, sent, send, error } = pointerFixture()
    send.mockReturnValueOnce(false)
    expect(down()).toBe(false)
    move(10)
    expect(sent).toEqual([])
    expect(error).toHaveBeenCalledOnce()
    down()
    send.mockReturnValueOnce(false)
    input.finish(1)
    input.reset()
    vi.advanceTimersByTime(600)
    expect(sent).toEqual([['down', 5, 10, 1]])
    expect(error).toHaveBeenCalledOnce()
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

  it('按舞台与面板尺寸计算自适应远端视口，过滤微小抖动并按比例约束上限', () => {
    expect(measureInitialBrowserViewport(null)).toBeNull()
    expect(measureInitialBrowserViewport({ width: 560, height: 36 })).toBeNull()
    expect(measureInitialBrowserViewport({ width: 560, height: 900 })).toEqual({ width: 560, height: 864 })
    expect(measureInitialBrowserViewport({ width: 2560, height: 1440 })).toEqual({ width: 1920, height: 1052 })

    expect(resolveAdaptiveBrowserViewport({ width: 0, height: 0 }, { width: 1280, height: 800 })).toBeNull()
    expect(resolveAdaptiveBrowserViewport({ width: 1282, height: 801 }, { width: 1280, height: 800 })).toBeNull()
    expect(resolveAdaptiveBrowserViewport({ width: 961, height: 721 }, { width: 1280, height: 800 })).toEqual({
      width: 960, height: 720,
    })
    expect(resolveAdaptiveBrowserViewport({ width: 2500, height: 1320 }, { width: 1280, height: 800 })).toEqual({
      width: 1920, height: 1014,
    })
  })

  it('依据 Gateway 而非访问设备显示安装入口，旧 macOS 安装仍可卸载', () => {
    const card = (platform: 'darwin' | 'linux' | 'win32', arch: string, installedVersion: string | null = null) => {
      // 模拟旧版服务在不支持的平台仍声明可安装且返回下载大小。
      const state = {
        status: 'unavailable',
        environment: { platform, arch, issues: platform === 'linux' ? ['browser-not-found'] : ['platform-unverified'] },
        install: { status: 'idle', supported: true, source: 'china', installedVersion, targetVersion: '159.0.8154.59', targetBytes: 201375010 },
      } as BrowserStateView
      return renderToStaticMarkup(createElement(BrowserInstallCard, {
        state, canOperate: true, busy: false, onInstall: vi.fn(), onCancelInstall: vi.fn(), onUninstall: vi.fn(),
      }))
    }
    expect(card('darwin', 'arm64')).toBe('')
    expect(card('win32', 'x64')).toBe('')
    expect(card('linux', 'arm64')).toBe('')
    expect(card('linux', 'x64')).toContain('安装浏览器')
    const legacy = card('darwin', 'arm64', '158.0.0.1')
    expect(legacy).toContain('卸载浏览器组件')
    expect(legacy).not.toContain('切换至')
    expect(legacy).not.toContain('使用国内镜像源')
  })

  it('按 Linux 发行版与缺失诊断生成精确的系统依赖安装命令', () => {
    expect(buildLinuxDependencyCommand({
      platform: 'darwin', arch: 'arm64', osVersion: '27.2', browser: null, browsers: [], videoCodecs: [], issues: ['browser-not-found'],
    })).toBeNull()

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
      issues: ['missing-shared-libraries'],
    })
    expect(ubuntuFull).toContain('libasound2t64')
    expect(ubuntuFull).toContain('libatk1.0-0t64')
    expect(ubuntuFull).toContain('libatk-bridge2.0-0t64')
    expect(ubuntuFull).toContain('libatspi2.0-0t64')
    expect(ubuntuFull).toContain('libcups2t64')
    expect(ubuntuFull).toContain('bubblewrap')
    expect(ubuntuFull).toContain('libnss3')
    expect(ubuntuFull).toContain('fonts-noto-cjk')
    expect(ubuntuFull).not.toContain('xvfb')
    expect(ubuntuFull).not.toContain('ffmpeg')

    const debian12 = buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '6.1',
      distribution: { id: 'debian', versionId: '12' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [], videoCodecs: [],
      missingLibraries: ['libasound.so.2'],
      issues: ['missing-shared-libraries'],
    })
    expect(debian12).toContain('libasound2 ')
    expect(debian12).toContain('fonts-noto-cjk')
    expect(debian12).not.toContain('xvfb')

    const rocky = buildLinuxDependencyCommand({
      platform: 'linux', arch: 'x64', osVersion: '5.14',
      distribution: { id: 'rocky', versionId: '9' },
      browser: { product: 'chrome', version: '159.0.8154.59' }, browsers: [], videoCodecs: [],
      missingLibraries: ['libnss3.so'],
      issues: ['missing-shared-libraries'],
    })
    expect(rocky).toContain('sudo dnf install -y ')
    expect(rocky).toContain('mesa-libgbm')
    expect(rocky).toContain('google-noto-sans-cjk-ttc-fonts')
    expect(rocky).not.toContain('Xvfb')
    expect(rocky).not.toContain('ffmpeg')
  })

  it('支持自动安装系统依赖时统一显示安装浏览器，失败直接提示浏览器安装失败且不暴露终端命令', () => {
    const baseState = {
      status: 'unavailable',
      videoBackend: 'selkies',
      selection: { browserId: null },
      owner: { kind: 'idle', epoch: 0 },
      page: { epoch: 0, viewport: null },
      viewerCount: 0,
      environment: {
        platform: 'linux', arch: 'x64', osVersion: '6.8',
        distribution: { id: 'ubuntu', versionId: '24.04' },
        browser: null, browsers: [], videoCodecs: ['h264'],
        missingLibraries: ['libgbm.so.1', 'libasound.so.2'],
        issues: ['missing-shared-libraries', 'browser-policy-isolation-unavailable'],
      },
      install: {
        status: 'idle',
        pending: ['dependencies'],
        managed: true,
        source: 'china',
        customSourceConfigured: false,
        supported: true,
        targetVersion: '159.0.8154.58',
        targetBytes: null,
        installedVersion: '159.0.8154.58',
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        errorCode: null,
      },
    } as BrowserStateView

    const autoDetails = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, { state: baseState }))
    expect(autoDetails).toContain('安装浏览器')
    expect(autoDetails).not.toContain('sudo apt-get update')

    const autoCard = renderToStaticMarkup(createElement(BrowserInstallCard, {
      state: baseState, canOperate: true, busy: false, onInstall: vi.fn(), onCancelInstall: vi.fn(), onUninstall: vi.fn(),
    }))
    expect(autoCard).toContain('安装浏览器')
    expect(autoCard).not.toContain('补齐浏览器组件')
    expect(autoCard).not.toContain('待补齐')
    expect(autoCard).not.toContain('内置 Chrome 已安装')
    expect(autoCard).not.toContain('使用国内镜像源')

    const installingCard = renderToStaticMarkup(createElement(BrowserInstallCard, {
      state: {
        ...baseState,
        install: { ...baseState.install, status: 'installing', component: 'dependencies' },
      },
      canOperate: true, busy: false, onInstall: vi.fn(), onCancelInstall: vi.fn(), onUninstall: vi.fn(),
    }))
    expect(installingCard).toContain('正在安装浏览器…')

    const failedState: BrowserStateView = {
      ...baseState,
      install: { ...baseState.install, status: 'failed', component: 'dependencies', errorCode: 'BROWSER_INSTALL_FAILED' },
    }
    const failedCard = renderToStaticMarkup(createElement(BrowserInstallCard, {
      state: failedState, canOperate: true, busy: false, onInstall: vi.fn(), onCancelInstall: vi.fn(), onUninstall: vi.fn(),
    }))
    expect(failedCard).toContain('浏览器安装失败（BROWSER_INSTALL_FAILED）')
    expect(failedCard).toContain('重试安装')
    expect(failedCard).not.toContain('系统依赖安装失败')

    const failedDetails = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, { state: failedState }))
    expect(failedDetails).not.toContain('sudo apt-get update')

    // 首次标准安装（pending 含 chrome）同样隐藏终端命令，直接由安装浏览器一键完成。
    const freshDetails = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, {
      state: { ...baseState, install: { ...baseState.install, pending: ['chrome', 'selkies'], installedVersion: null } },
    }))
    expect(freshDetails).toContain('安装浏览器')
    expect(freshDetails).not.toContain('sudo apt-get update')

    // 无自动安装能力（例如无免密 sudo）时仍保留手动命令兜底。
    const manualDetails = renderToStaticMarkup(createElement(BrowserEnvironmentDetails, {
      state: { ...baseState, install: { ...baseState.install, supported: false, pending: [] } },
    }))
    expect(manualDetails).toContain('sudo apt-get update')
  })
})
