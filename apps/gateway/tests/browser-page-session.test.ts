import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserControlAction, BrowserStreamServerMessage, BrowserViewport } from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'
import { BrowserPageSession } from '../src/infrastructure/browser/page-session.js'
import type { BrowserMedia, MediaViewerCallbacks } from '../src/infrastructure/browser/selkies-stream.js'

const primary = { type: 'page', targetId: 'first', url: 'https://example.com/', title: '主页' }
const second = { type: 'page', targetId: 'second', url: 'about:blank', title: '新标签' }
const defaultViewport: BrowserViewport = { width: 1280, height: 800 }
const origin = 'https://keiko.example'
const actor = { userId: 'user', label: '操作员', authenticationId: 'login', permits: () => true }

type Command = { id: number; method: string; sessionId?: string; params?: Record<string, unknown> }

function browser(options?: {
  readonly viewport?: BrowserViewport
  readonly bindMedia?: boolean
  readonly hostPlatform?: NodeJS.Platform
  readonly resize?: (viewport: BrowserViewport) => Promise<BrowserViewport>
}) {
  const commands: Command[] = []
  const outgoing = new PassThrough()
  const incoming = new PassThrough()
  const write = (value: object) => incoming.write(Buffer.from(JSON.stringify(value) + '\0'))
  const reply = ({ id, sessionId }: Command, result = {}) => write({ id, sessionId, result })
  const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => write({ method, params, sessionId })
  let intercept: ((command: Command) => boolean) | undefined
  outgoing.on('data', (chunk: Buffer) => {
    const command = JSON.parse(chunk.subarray(0, -1).toString('utf8')) as Command
    commands.push(command)
    // 模拟 Chrome 异步返回，避免在 Node 流写入过程中回发事件造成假同步状态。
    queueMicrotask(() => {
      if (intercept?.(command)) return
      if (command.method === 'Target.getTargets') {
        reply(command, { targetInfos: [primary, second, { type: 'page', targetId: 'settings', url: 'chrome://settings/' }] })
      } else if (command.method === 'Target.attachToTarget') {
        reply(command, { sessionId: `session-${command.params!.targetId}` })
      } else if (command.method === 'Target.createTarget') {
        reply(command, { targetId: 'new' })
      } else {
        reply(command)
      }
    })
  })
  const pipe = new BrowserCdpPipe(outgoing, incoming)
  const initialViewport = options?.viewport ?? defaultViewport
  const resize = vi.fn(options?.resize ?? (async (viewport: BrowserViewport) => viewport))
  const viewerCallbacks: MediaViewerCallbacks[] = []
  const media: BrowserMedia = {
    start: vi.fn(async () => ({ runtimeDir: '/tmp/keiko-ws-test', waylandDisplay: 'wayland-0', ...initialViewport })),
    attachViewer: vi.fn(callbacks => {
      viewerCallbacks.push(callbacks)
      return { ackFrame: vi.fn(), close: vi.fn() }
    }),
    resize,
    close: vi.fn(async () => undefined),
  }
  const onChange = vi.fn()
  const log = vi.fn()
  const session = new BrowserPageSession(pipe, onChange, {
    logger: { log },
    viewport: initialViewport,
    hostPlatform: options?.hostPlatform,
  })
  if (options?.bindMedia !== false) session.bindMedia(media)
  const connect = async (clientId: string, force = false) => {
    const { leaseEpoch } = await session.access.takeover(actor, { clientId, force })
    const { ticket } = session.access.issue(actor, { purpose: 'stream', clientId, mode: 'control', leaseEpoch }, origin)
    const close = vi.fn()
    const stream = session.access.connect(ticket, origin, close)
    const control = (action: BrowserControlAction, pageEpoch = session.page.epoch) => session.control(stream.id, { pageEpoch, action })
    return { streamId: stream.id, control, close }
  }
  return {
    commands, emit, reply, connect, pipe, session, media, viewerCallbacks, resize, onChange, log,
    intercept: (fn: typeof intercept) => { intercept = fn },
  }
}

describe('BrowserPageSession', () => {
  it('attaches only to known pages and rejects stale page inputs after tab switching', async () => {
    const { session, pipe, commands, connect } = browser()
    try {
      await session.start()
      expect(session.page.tabs.map(tab => tab.id)).toEqual(['first', 'second'])
      expect(session.page.activeTabId).toBe('first')
      const oldPage = session.page
      expect(oldPage.viewport).toEqual({ width: 1280, height: 800 })

      const { control } = await connect('window-one')
      await control({ kind: 'activate-tab', tabId: 'second' })
      expect(session.page).toMatchObject({ activeTabId: 'second', viewport: { width: 1280, height: 800 } })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Target.detachFromTarget', params: { sessionId: 'session-first' } }))
      const click = { kind: 'pointer' as const, phase: 'move' as const, buttons: 0, modifiers: 0, x: 12, y: 30 }
      await expect(control(click, oldPage.epoch)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control(click)
      expect(commands.at(-1)).toMatchObject({ method: 'Input.dispatchMouseEvent', sessionId: 'session-second' })
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('同批拖动始终只有一个在途移动，收到末点应答后才松键', async () => {
    const { session, pipe, commands, connect, intercept, reply } = browser()
    const waiting: Command[] = []
    try {
      await session.start()
      const { control } = await connect('drag-client')
      vi.useFakeTimers({ toFake: ['performance'] })
      intercept(command => {
        if (command.params?.type !== 'mouseMoved') return false
        waiting.push(command)
        return true
      })
      const pointer = { kind: 'pointer' as const, x: 10, y: 10, buttons: 1, modifiers: 0 }
      const done = Promise.all([
        control({ ...pointer, phase: 'down', button: 'left' }),
        control({ ...pointer, phase: 'move', x: 20 }),
        control({ ...pointer, phase: 'move', x: 25, y: 35 }),
        control({ ...pointer, phase: 'move', x: 30 }),
        control({ ...pointer, phase: 'up', x: 30, button: 'left', buttons: 0 }),
      ])
      for (const [x, y] of [[20, 10], [25, 35], [30, 10]]) {
        await new Promise(resolve => setImmediate(resolve))
        expect(waiting).toHaveLength(1)
        expect(commands.at(-1)).toBe(waiting[0])
        expect(waiting[0]?.params).toMatchObject({ x, y, button: 'left', buttons: 1, force: 0.5 })
        reply(waiting.pop()!)
      }
      await done
      expect(commands.at(-1)?.params).toMatchObject({ type: 'mouseReleased', x: 30, button: 'left', buttons: 0, force: 0 })
    } finally {
      vi.useRealTimers()
      intercept(undefined)
      for (const command of waiting) reply(command)
      await session.close()
      pipe.close()
    }
  })

  it.each([8, 60])('首点应答耗时 %i ms 时按一帧预算只补末点，不抢先松键', async delay => {
    const { session, pipe, commands, connect, intercept, log } = browser()
    try {
      await session.start()
      const { control } = await connect('slow-drag')
      vi.useFakeTimers({ toFake: ['performance'] })
      intercept(command => {
        if (command.params?.type === 'mouseMoved' && command.params.x === 10) vi.advanceTimersByTime(delay)
        return false
      })
      const pointer = { kind: 'pointer' as const, y: 10, buttons: 1, modifiers: 0 }
      await control({ ...pointer, phase: 'down', button: 'left', x: 5 })
      await Promise.all([
        ...[10, 20, 30, 40].map(x => control({ ...pointer, phase: 'move', x })),
        control({ ...pointer, phase: 'up', x: 40, button: 'left', buttons: 0 }),
      ])
      expect(commands.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params)).toMatchObject([
        { type: 'mousePressed', x: 5 }, { type: 'mouseMoved', x: 10 },
        { type: 'mouseMoved', x: 40 }, { type: 'mouseReleased', x: 40 },
      ])
      expect(log).toHaveBeenCalledWith('debug', 'ManagedBrowser', expect.any(String), {
        received: 4, reduced: 2, maxQueueMs: 0, maxDispatchMs: delay,
      })
    } finally {
      vi.useRealTimers()
      await session.close()
      pipe.close()
    }
  })

  it('按下应答阻塞一帧后，排队拖动直接追到末点，再按序松键', async () => {
    const { session, pipe, commands, connect, intercept, log } = browser()
    try {
      await session.start()
      const { control } = await connect('queued-drag')
      vi.useFakeTimers({ toFake: ['performance'] })
      intercept(command => {
        if (command.params?.type === 'mousePressed') vi.advanceTimersByTime(16)
        return false
      })
      const pointer = { kind: 'pointer' as const, y: 10, buttons: 1, modifiers: 0 }
      await Promise.all([
        control({ ...pointer, phase: 'down', button: 'left', x: 5 }),
        ...[10, 20, 30, 40].map(x => control({ ...pointer, phase: 'move', x })),
        control({ ...pointer, phase: 'up', button: 'left', buttons: 0, x: 40 }),
      ])
      expect(commands.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params)).toMatchObject([
        { type: 'mousePressed', x: 5 }, { type: 'mouseMoved', x: 40 }, { type: 'mouseReleased', x: 40 },
      ])
      expect(log).toHaveBeenCalledWith('debug', 'ManagedBrowser', expect.any(String), {
        received: 4, reduced: 3, maxQueueMs: 16, maxDispatchMs: 0,
      })
    } finally {
      vi.useRealTimers()
      await session.close()
      pipe.close()
    }
  })

  it.each(['BROWSER_PAGE_CHANGED', 'BROWSER_TAKEOVER_REQUIRED'])('拖动首点在途时发生 %s，未发点全部停止', async code => {
    const { session, pipe, commands, connect, intercept, emit } = browser()
    try {
      await session.start()
      const { control, streamId } = await connect('drag-interrupted')
      intercept(command => {
        if (command.params?.type !== 'mouseMoved' || command.params.x !== 10) return false
        if (code === 'BROWSER_PAGE_CHANGED') {
          emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://example.com/next' } }, command.sessionId)
        } else session.access.disconnect(streamId)
        return false
      })
      const results = await Promise.allSettled([10, 20, 30].map(x => control({
        kind: 'pointer', phase: 'move', x, y: 10, buttons: 1, modifiers: 0,
      })))
      for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code } })
      expect(commands.filter(c => c.params?.type === 'mouseMoved').map(c => c.params?.x)).toEqual([10])
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('大量拖动点积压时保留首尾和急转弯，松开后悬停只取末点', async () => {
    const { session, pipe, commands, connect, log } = browser()
    try {
      await session.start()
      const { control } = await connect('drag-client')
      vi.useFakeTimers({ toFake: ['performance'] })
      const pointer = { kind: 'pointer' as const, x: 0, y: 10, buttons: 1, modifiers: 0 }
      await control({ ...pointer, phase: 'down', button: 'left' })
      await Promise.all([
        ...Array.from({ length: 40 }, (_, i) => control({ ...pointer, phase: 'move', x: i + 1, y: i === 19 ? 90 : 10 })),
        control({ ...pointer, phase: 'up', button: 'left', x: 40, buttons: 0 }),
        control({ ...pointer, phase: 'move', x: 50, buttons: 0 }),
        control({ ...pointer, phase: 'move', x: 60, buttons: 0 }),
      ])
      const moves = commands.filter(c => c.params?.type === 'mouseMoved').map(c => c.params!)
      expect(moves.pop()).toMatchObject({ x: 60, buttons: 0 })
      expect(moves[0]).toMatchObject({ x: 1, buttons: 1 })
      expect(moves).toContainEqual(expect.objectContaining({ x: 20, y: 90, buttons: 1 }))
      expect(moves.at(-1)).toMatchObject({ x: 40, buttons: 1 })
      expect(moves.length).toBeLessThanOrEqual(8)
      expect(log).toHaveBeenCalledWith('debug', 'ManagedBrowser', expect.any(String), {
        received: 40, reduced: 40 - moves.length, maxQueueMs: expect.any(Number), maxDispatchMs: expect.any(Number),
      })
    } finally {
      vi.useRealTimers()
      await session.close()
      pipe.close()
    }
  })

  it('切页后丢弃已排队的整批旧轨迹，不向新标签发送鼠标移动', async () => {
    const { session, pipe, commands, connect } = browser()
    try {
      await session.start()
      const { control } = await connect('drag-client')
      const next = control({ kind: 'activate-tab', tabId: 'second' })
      const moves = [10, 20, 30].map(x => control({ kind: 'pointer', phase: 'move', x, y: 10, buttons: 1, modifiers: 0 }))
      const results = await Promise.allSettled(moves)
      await next
      for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'BROWSER_PAGE_CHANGED' } })
      expect(commands.some(c => c.method === 'Input.dispatchMouseEvent')).toBe(false)
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('keeps viewport across navigation and removes targets outside the allowed page scope', async () => {
    const { session, pipe, emit, connect } = browser()
    try {
      await session.start()
      const original = session.page
      const { control } = await connect('window-one')
      emit('Page.frameNavigated', { frame: { url: 'https://example.com/next' } }, 'session-first')
      expect(session.page.viewport).toEqual(original.viewport)
      await expect(control({ kind: 'text', text: '旧页面' }, original.epoch)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      emit('Page.frameNavigated', { frame: { url: 'chrome://settings/' } }, 'session-first')
      expect(session.page).toMatchObject({ activeTabId: null, viewport: null, tabs: [{ id: 'second' }] })
      await expect(control({ kind: 'activate-tab', tabId: 'first' })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control({ kind: 'new-tab' })
      expect(session.page.activeTabId).toBe('new')
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('rejects startup before discovery if no Selkies media service is bound', async () => {
    const { session, pipe, commands } = browser({ bindMedia: false })
    try {
      await expect(session.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
      expect(session.videoAvailable).toBe(false)
      expect(commands).toHaveLength(0)
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('suppresses video frames during a JS dialog and resumes forwarding after closing it', async () => {
    const { session, pipe, emit, media, viewerCallbacks } = browser()
    try {
      await session.start()
      expect(session.media).toBe(media)
      const received: Buffer[] = []
      const onClose = vi.fn()
      const viewer = session.attachVideoStream({
        onVideoFrame: packet => received.push(packet),
        onClose,
      })
      const sampleFrame = { keyFrame: true, frameId: 1, width: 1280, height: 800, stripeY: 0, payload: Buffer.from([0, 0, 0, 1, 0x67]) }
      viewerCallbacks[0]?.onFrame(sampleFrame)
      expect(received).toHaveLength(1)

      emit('Page.javascriptDialogOpening', { type: 'alert', message: '确认' }, 'session-first')
      expect(session.media).toBeUndefined()
      viewerCallbacks[0]?.onFrame({ ...sampleFrame, frameId: 2 })
      expect(received).toHaveLength(1)
      expect(onClose).not.toHaveBeenCalled()

      emit('Page.javascriptDialogClosed', {}, 'session-first')
      expect(session.media).toBe(media)
      viewerCallbacks[0]?.onFrame({ ...sampleFrame, frameId: 3 })
      expect(received).toHaveLength(2)
      viewer.close()
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('resizes viewport dynamically via Selkies, coalesces queued resizes and advances pageEpoch without dropping video stream', async () => {
    let releaseFirstResize: (() => void) | undefined
    let callCount = 0
    const { session, pipe, connect, resize } = browser({
      resize: async (viewport) => {
        callCount++
        if (callCount === 1) {
          await new Promise<void>(resolve => { releaseFirstResize = resolve })
        }
        return viewport
      },
    })
    try {
      await session.start()
      const { control } = await connect('resize-client')
      const onClose = vi.fn()
      const viewer = session.attachVideoStream({
        onVideoFrame: vi.fn(),
        onClose,
      })

      const initialEpoch = session.page.epoch
      // 奇数像素会自动对齐为偶数；队尾连续 resize 会合并覆盖。
      const firstResize = control({ kind: 'resize', width: 961, height: 721 }, initialEpoch)
      await vi.waitFor(() => expect(releaseFirstResize).toBeDefined())
      const secondResize = control({ kind: 'resize', width: 800, height: 600 }, initialEpoch)
      const thirdResize = control({ kind: 'resize', width: 700, height: 500 }, initialEpoch)
      releaseFirstResize?.()
      await firstResize
      // 首次 resize 已推进 pageEpoch，排在队尾合并后的旧 epoch resize 会因页面代际变化被拒绝，避免覆盖新状态。
      await expect(secondResize).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await expect(thirdResize).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })

      expect(resize).toHaveBeenCalledTimes(1)
      expect(resize).toHaveBeenCalledWith({ width: 960, height: 720 })
      expect(session.page.viewport).toEqual({ width: 960, height: 720 })
      expect(session.page.epoch).toBe(initialEpoch + 1)
      expect(onClose).not.toHaveBeenCalled()
      viewer.close()

      // 旧视口坐标与旧 epoch 被拒绝，新 epoch 内合法坐标放行。
      const outOfBounds = { kind: 'pointer' as const, phase: 'move' as const, buttons: 0, modifiers: 0, x: 1000, y: 100 }
      await expect(control(outOfBounds, initialEpoch)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await expect(control(outOfBounds)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control({ ...outOfBounds, x: 900 })

      // 目标尺寸与当前视口一致时静默跳过，不重复调用底层 resize。
      await control({ kind: 'resize', width: 960, height: 720 })
      expect(resize).toHaveBeenCalledTimes(1)
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('keeps the last confirmed viewport when media resize fails or returns invalid dimensions', async () => {
    let attempt = 0
    const { session, pipe, connect } = browser({
      resize: async viewport => {
        attempt++
        if (attempt === 1) throw new Error('resize confirmation timed out')
        if (attempt === 2) return { width: 0, height: 720 }
        return viewport
      },
    })
    try {
      await session.start()
      const { control } = await connect('resize-client')
      const initial = session.page
      const action = { kind: 'resize' as const, width: 960, height: 720 }
      await expect(control(action)).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
      expect(session.page.viewport).toEqual(initial.viewport)
      expect(session.page.epoch).toBe(initial.epoch)
      await expect(control(action)).rejects.toMatchObject({ code: 'BROWSER_PROCESS_FAILED' })
      expect(session.page.viewport).toEqual(initial.viewport)
      expect(session.page.epoch).toBe(initial.epoch)
      await control(action)
      expect(session.page.viewport).toEqual({ width: 960, height: 720 })
      expect(session.page.epoch).toBe(initial.epoch + 1)
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('settles a dialog-blocked click on forced takeover without dispatching queued input from the previous controller', async () => {
    const { session, pipe, emit, commands, reply, connect, intercept } = browser()
    try {
      await session.start()
      const previous = await connect('window-one')
      let pending: Command | undefined
      intercept(command => {
        if (command.method === 'Input.dispatchMouseEvent') {
          pending = command
          emit('Page.javascriptDialogOpening', { type: 'confirm', message: '继续？' }, command.sessionId)
          return true
        }
        if (command.method === 'Page.handleJavaScriptDialog' && pending) {
          emit('Page.javascriptDialogClosed', {}, command.sessionId)
          reply(command)
          reply(pending)
          pending = undefined
          return true
        }
        return false
      })
      const click = previous.control({ kind: 'pointer', phase: 'up', button: 'left', buttons: 0, modifiers: 0, x: 6, y: 10 })
      const oldText = expect(previous.control({ kind: 'text', text: '旧输入' })).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
      await vi.waitFor(() => expect(session.page.dialog?.type).toBe('confirm'))
      const next = await connect('window-two', true)
      await Promise.all([click, oldText])
      expect(previous.close).toHaveBeenCalledOnce()
      expect(session.page.dialog).toBeNull()
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.handleJavaScriptDialog', params: { accept: false } }))
      await next.control({ kind: 'text', text: '新输入' })
      expect(commands.filter(command => command.method === 'Input.insertText').map(command => command.params)).toEqual([{ text: '新输入' }])
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('tracks loading state, navigation history, reload and stop-loading including SPA transitions', async () => {
    const { session, pipe, emit, commands, reply, connect, intercept } = browser()
    let history = {
      currentIndex: 1,
      entries: [
        { id: 10, url: 'https://example.com/start' },
        { id: 11, url: 'https://example.com/' },
        { id: 12, url: 'https://example.com/next' },
      ],
    }
    intercept(command => {
      if (command.method === 'Page.getFrameTree') {
        reply(command, { frameTree: { frame: { id: 'main-frame' } } })
        return true
      }
      if (command.method === 'Page.getNavigationHistory') {
        reply(command, history)
        return true
      }
      if (command.method === 'Page.navigateToHistoryEntry') {
        const entryId = command.params?.entryId
        const nextIndex = history.entries.findIndex(item => item.id === entryId)
        if (nextIndex >= 0) history = { ...history, currentIndex: nextIndex }
        reply(command)
        return true
      }
      return false
    })
    try {
      await session.start()
      expect(session.page).toMatchObject({ loading: false, canGoBack: true, canGoForward: true })
      const { control } = await connect('nav-client')

      emit('Page.frameStartedLoading', { frameId: 'sub-frame' }, 'session-first')
      expect(session.page.loading).toBe(false)
      emit('Page.frameStartedLoading', { frameId: 'main-frame' }, 'session-first')
      expect(session.page.loading).toBe(true)
      await control({ kind: 'stop-loading' })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.stopLoading', sessionId: 'session-first' }))
      expect(session.page.loading).toBe(false)

      await control({ kind: 'reload' })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.reload', sessionId: 'session-first' }))
      expect(session.page.loading).toBe(true)
      emit('Page.frameStoppedLoading', { frameId: 'main-frame' }, 'session-first')
      expect(session.page.loading).toBe(false)

      await control({ kind: 'go-back' })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.navigateToHistoryEntry', params: { entryId: 10 }, sessionId: 'session-first' }))
      await vi.waitFor(() => expect(session.page).toMatchObject({ canGoBack: false, canGoForward: true }))

      await control({ kind: 'go-forward' })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.navigateToHistoryEntry', params: { entryId: 11 }, sessionId: 'session-first' }))
      await vi.waitFor(() => expect(session.page).toMatchObject({ canGoBack: true, canGoForward: true }))

      emit('Page.navigatedWithinDocument', { frameId: 'main-frame', url: 'https://example.com/spa' }, 'session-first')
      expect(session.page.tabs.find(tab => tab.id === 'first')?.url).toBe('https://example.com/spa')
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('closes inactive, active and last remaining tabs safely without losing an active page', async () => {
    const { session, pipe, commands, reply, connect, intercept } = browser()
    let created = 0
    intercept(command => {
      if (command.method === 'Target.createTarget') {
        reply(command, { targetId: `blank-${++created}` })
        return true
      }
      if (command.method === 'Target.closeTarget') {
        reply(command, { success: true })
        return true
      }
      return false
    })
    try {
      await session.start()
      const { control } = await connect('tabs-client')

      // 关闭非活跃标签时保持当前页不变。
      await control({ kind: 'close-tab', tabId: 'second' })
      expect(session.page.activeTabId).toBe('first')
      expect(session.page.tabs.map(tab => tab.id)).toEqual(['first'])

      // 关闭唯一剩余标签时先补空白页，再关闭旧标签。
      await control({ kind: 'close-tab', tabId: 'first' })
      expect(session.page.activeTabId).toBe('blank-1')
      expect(session.page.tabs).toEqual([{ id: 'blank-1', title: '', url: 'about:blank' }])
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Target.closeTarget', params: { targetId: 'first' } }))

      // 关闭当前活跃标签时自动切至相邻标签。
      await control({ kind: 'new-tab' })
      expect(session.page.activeTabId).toBe('blank-2')
      await control({ kind: 'close-tab', tabId: 'blank-2' })
      expect(session.page.activeTabId).toBe('blank-1')
      expect(session.page.tabs.map(tab => tab.id)).toEqual(['blank-1'])
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('auto-follows a new popup tab opened from the active tab once its URL becomes valid', async () => {
    const { session, pipe, emit } = browser()
    try {
      await session.start()
      expect(session.page.activeTabId).toBe('first')
      emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: 'popup', openerId: 'first', url: '', title: '' } })
      expect(session.page.activeTabId).toBe('first')
      emit('Target.targetInfoChanged', { targetInfo: { type: 'page', targetId: 'popup', url: 'https://example.com/popup', title: '新窗口' } })
      await vi.waitFor(() => expect(session.page.activeTabId).toBe('popup'))
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('detaches cleanly from the active page on close', async () => {
    const { session, pipe, commands } = browser()
    try {
      await session.start()
      expect(session.page.activeTabId).toBe('first')
      await session.close()
      expect(commands).toContainEqual(expect.objectContaining({
        method: 'Target.detachFromTarget',
        params: { sessionId: 'session-first' },
      }))
    } finally {
      pipe.close()
    }
  })

  it('coalesces queued wheel deltas, emits clipboard text on copy and probes cursor styles out-of-band', async () => {
    const { session, pipe, commands, reply, connect, intercept } = browser({ hostPlatform: 'linux' })
    let releaseFirstWheel: (() => void) | undefined
    let wheelCalls = 0
    intercept(command => {
      if (command.method === 'Input.dispatchMouseEvent' && command.params?.type === 'mouseWheel') {
        wheelCalls++
        if (wheelCalls === 1) {
          releaseFirstWheel = () => reply(command)
          return true
        }
      }
      if (command.method === 'Runtime.evaluate') {
        const expr = String(command.params?.expression ?? '')
        if (expr.includes('getSelection')) {
          reply(command, { result: { value: '云端复制文本' } })
          return true
        }
        if (expr.includes('elementFromPoint')) {
          reply(command, { result: { value: 'pointer' } })
          return true
        }
      }
      return false
    })
    try {
      await session.start()
      const { streamId, control } = await connect('ergonomics-client')
      const events: BrowserStreamServerMessage[] = []
      const unregister = session.registerControlEvents(streamId, message => events.push(message))
      try {
        const firstWheel = control({ kind: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: 30, modifiers: 0 })
        await vi.waitFor(() => expect(releaseFirstWheel).toBeDefined())
        const secondWheel = control({ kind: 'wheel', x: 110, y: 120, deltaX: 5, deltaY: 40, modifiers: 0 })
        const thirdWheel = control({ kind: 'wheel', x: 115, y: 130, deltaX: 10, deltaY: 60, modifiers: 0 })
        releaseFirstWheel?.()
        await Promise.all([firstWheel, secondWheel, thirdWheel])

        const wheels = commands
          .filter(command => command.method === 'Input.dispatchMouseEvent' && command.params?.type === 'mouseWheel')
          .map(command => command.params)
        expect(wheels).toEqual([
          expect.objectContaining({ deltaX: 0, deltaY: 30 }),
          expect.objectContaining({ x: 115, y: 130, deltaX: 15, deltaY: 100 }),
        ])

        await control({ kind: 'copy' })
        expect(events).toContainEqual({ type: 'clipboard', text: '云端复制文本' })

        await control({ kind: 'pointer', phase: 'move', x: 200, y: 200, buttons: 0, modifiers: 0 })
        await vi.waitFor(() => expect(events).toContainEqual({ type: 'cursor', cursor: 'pointer' }))
      } finally {
        unregister()
      }
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('does not disconnect the CDP pipe when an out-of-band cursor probe times out on a busy page', async () => {
    const { session, pipe, commands, reply, connect, intercept } = browser({ hostPlatform: 'linux' })
    let stalledCursorEval: Command | undefined
    intercept(command => {
      if (command.method === 'Runtime.evaluate' && String(command.params?.expression ?? '').includes('elementFromPoint')) {
        stalledCursorEval = command
        return true
      }
      return false
    })
    let unregister: (() => void) | undefined
    try {
      await session.start()
      const { streamId, control } = await connect('busy-page-client')
      unregister = session.registerControlEvents(streamId, () => undefined)
      vi.useFakeTimers()
      await control({ kind: 'pointer', phase: 'move', x: 100, y: 120, buttons: 0, modifiers: 0 })
      await vi.advanceTimersByTimeAsync(150)
      expect(stalledCursorEval).toBeDefined()

      await vi.advanceTimersByTimeAsync(1_100)
      expect(pipe.signal.aborted).toBe(false)

      // 主线程恢复后返回迟到的光标探测结果，不触发协议错误，后续输入保持正常。
      reply(stalledCursorEval!, { result: { value: 'pointer' } })
      expect(pipe.signal.aborted).toBe(false)

      await control({ kind: 'text', text: '继续操作' })
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Input.insertText', params: { text: '继续操作' } }))
    } finally {
      vi.useRealTimers()
      unregister?.()
      await session.close()
      pipe.close()
    }
  })

  it('keeps the pipe alive and rolls back to the previous tab when Page.enable times out on a heavy tab', async () => {
    const { session, pipe, commands, reply, connect, intercept, media } = browser({ hostPlatform: 'linux' })
    let stalledEnable: Command | undefined
    let resolveStalledEnable: (() => void) | undefined
    const stalledEnableReady = new Promise<void>(resolve => { resolveStalledEnable = resolve })
    intercept(command => {
      if (command.method === 'Page.enable' && command.sessionId === 'session-second') {
        stalledEnable = command
        resolveStalledEnable?.()
        return true
      }
      if (command.method === 'Browser.getVersion') {
        reply(command, { product: 'Chrome/159.0.8154.59' })
        return true
      }
      return false
    })
    try {
      await session.start()
      const { control } = await connect('heavy-tab-client')
      vi.useFakeTimers()

      const switchTab = expect(control({ kind: 'activate-tab', tabId: 'second' })).rejects.toThrow('页面调试命令超时')
      await stalledEnableReady
      await vi.advanceTimersByTimeAsync(15_000)
      await switchTab

      expect(stalledEnable).toBeDefined()
      expect(pipe.signal.aborted).toBe(false)
      expect(session.page.activeTabId).toBe('first')
      expect(session.media).toBe(media)

      // 迟到的 Page.enable 响应被静默吸收，原标签页仍可继续正常输入。
      reply(stalledEnable!, {})
      expect(pipe.signal.aborted).toBe(false)

      await control({ kind: 'text', text: '回退后继续输入' })
      expect(commands).toContainEqual(expect.objectContaining({
        method: 'Input.insertText',
        sessionId: 'session-first',
        params: { text: '回退后继续输入' },
      }))
    } finally {
      vi.useRealTimers()
      await session.close()
      pipe.close()
    }
  })

  it('rolls back cleanly when auto-following a newly opened heavy popup tab times out in Page.enable', async () => {
    const { session, pipe, emit, reply, intercept, media } = browser({ hostPlatform: 'linux' })
    let resolvePopupEnable: (() => void) | undefined
    const popupEnableReady = new Promise<void>(resolve => { resolvePopupEnable = resolve })
    intercept(command => {
      if (command.method === 'Page.enable' && command.sessionId === 'session-popup') {
        resolvePopupEnable?.()
        return true
      }
      if (command.method === 'Browser.getVersion') {
        reply(command, { product: 'Chrome/159.0.8154.59' })
        return true
      }
      return false
    })
    try {
      await session.start()
      expect(session.page.activeTabId).toBe('first')
      vi.useFakeTimers()

      emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: 'popup', openerId: 'first', url: 'https://video.example/watch', title: '视频' } })
      await popupEnableReady
      await vi.advanceTimersByTimeAsync(15_000)
      vi.useRealTimers()

      await vi.waitFor(() => expect(session.page.activeTabId).toBe('first'))
      expect(pipe.signal.aborted).toBe(false)
      expect(session.media).toBe(media)
    } finally {
      vi.useRealTimers()
      await session.close()
      pipe.close()
    }
  })
})
