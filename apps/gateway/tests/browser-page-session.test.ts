import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { decodeBrowserFrame, decodeBrowserStreamFrame } from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserStreamServerMessage } from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'
import { BrowserPageSession, type BrowserPageSessionOptions } from '../src/infrastructure/browser/page-session.js'
import type { ParsedH264AccessUnit } from '../src/infrastructure/browser/video-stream.js'

const primary = { type: 'page', targetId: 'first', url: 'https://example.com/', title: '主页' }
const second = { type: 'page', targetId: 'second', url: 'about:blank', title: '新标签' }
const jpeg = Buffer.from([0xff, 0xd8, 0x65, 0x00, 0xff, 0xd9]).toString('base64')
const videoSource = { display: ':99', xauthPath: '/tmp/x.auth', width: 1280, height: 800, ffmpegExecutable: '/usr/bin/ffmpeg' }
const origin = 'https://keiko.example'
const actor = { userId: 'user', label: '操作员', authenticationId: 'login', permits: () => true }

type Command = { id: number; method: string; sessionId?: string; params?: Record<string, unknown> }

function browser(sessionOptions?: BrowserPageSessionOptions) {
  const commands: Command[] = []
  const outgoing = new PassThrough()
  const incoming = new PassThrough()
  const fail = vi.fn()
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
  const session = new BrowserPageSession(pipe, () => undefined, fail, undefined, sessionOptions)
  const frame = (sessionId: string, timestamp: number, deviceWidth = 1280) => emit('Page.screencastFrame', {
    data: jpeg, sessionId: 1, metadata: { timestamp, deviceWidth, deviceHeight: 800 },
  }, sessionId)
  const connect = async (clientId: string, force = false) => {
    const { leaseEpoch } = await session.access.takeover(actor, { clientId, force })
    const { ticket } = session.access.issue(actor, { clientId, mode: 'control', leaseEpoch }, origin)
    const close = vi.fn()
    const stream = session.access.connect(ticket, origin, close)
    const control = (action: BrowserControlAction, pageEpoch = session.page.epoch) => session.control(stream.id, { pageEpoch, action })
    return { streamId: stream.id, control, close }
  }
  return { commands, emit, frame, reply, connect, pipe, session, fail, intercept: (fn: typeof intercept) => { intercept = fn } }
}

describe('BrowserPageSession', () => {
  it('attaches only to known pages and stops delivering frames and input for a replaced session', async () => {
    const { session, pipe, frame, commands, connect, fail } = browser()
    try {
      await session.start()
      expect(session.page.tabs.map(tab => tab.id)).toEqual(['first', 'second'])
      expect(session.page.activeTabId).toBe('first')
      const sent: Uint8Array[] = []
      session.frames.subscribe({ bufferedAmount: 0, send: packet => sent.push(packet), close: () => undefined })
      frame('session-first', 100)
      const oldPage = session.page
      expect(decodeBrowserFrame(sent[0]!)).toMatchObject({ pageEpoch: oldPage.epoch, width: 1280, height: 800 })

      const { control } = await connect('window-one')
      await control({ kind: 'activate-tab', tabId: 'second' })
      expect(session.page).toMatchObject({ activeTabId: 'second', viewport: null })
      frame('session-first', 101)
      expect(commands.at(-1)).toMatchObject({ method: 'Page.screencastFrameAck', sessionId: 'session-first' })
      expect(sent).toHaveLength(1)
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Target.detachFromTarget', params: { sessionId: 'session-first' } }))
      frame('session-second', 102, 640)
      const click = { kind: 'pointer' as const, phase: 'move' as const, buttons: 0, modifiers: 0, x: 12, y: 30 }
      await expect(control(click, oldPage.epoch)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control(click)
      expect(commands.at(-1)).toMatchObject({ method: 'Input.dispatchMouseEvent', sessionId: 'session-second' })
      expect(fail).not.toHaveBeenCalled()
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('invalidates the old viewport on resize and removes a target when it leaves the allowed page scope', async () => {
    const { session, pipe, frame, emit, connect } = browser()
    try {
      await session.start()
      frame('session-first', 100)
      const wide = session.page.epoch
      frame('session-first', 101, 640)
      frame('session-first', 100)
      expect(session.page).toMatchObject({ viewport: { width: 640 } })
      const { control } = await connect('window-one')
      await expect(control({ kind: 'text', text: '旧页面' }, wide)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      emit('Page.frameNavigated', { frame: { url: 'chrome://settings/' } }, 'session-first')
      frame('session-first', 102)
      expect(session.page).toMatchObject({ activeTabId: null, viewport: null, tabs: [{ id: 'second' }] })
      await expect(control({ kind: 'activate-tab', tabId: 'first' })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control({ kind: 'new-tab' })
      expect(session.page.activeTabId).toBe('new')
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('drops a frame captured before top-level navigation even if it arrives after the navigation event', async () => {
    const { session, pipe, emit, frame } = browser()
    try {
      await session.start()
      const beforeNavigation = Date.now() / 1000 - 10
      frame('session-first', beforeNavigation)
      expect(session.page.viewport?.width).toBe(1280)
      emit('Page.frameNavigated', { frame: { url: 'https://example.com/next' } }, 'session-first')
      const navigationEpoch = session.page.epoch
      frame('session-first', beforeNavigation + 1)
      expect(session.page).toMatchObject({ epoch: navigationEpoch, viewport: null })
      frame('session-first', Date.now() / 1000 + 1, 640)
      expect(session.page).toMatchObject({ epoch: navigationEpoch + 1, viewport: { width: 640 } })
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('requests a fresh frame at a new epoch after a static page dialog closes', async () => {
    const { session, pipe, emit, frame, commands, fail } = browser()
    try {
      await session.start()
      const sent: Uint8Array[] = []
      session.frames.subscribe({ bufferedAmount: 0, send: packet => sent.push(packet), close: () => undefined })
      frame('session-first', 100)
      const beforeDialog = session.page.epoch

      emit('Page.javascriptDialogOpening', { type: 'alert', message: '确认' }, 'session-first')
      frame('session-first', 101)
      expect(sent).toHaveLength(1)
      emit('Page.javascriptDialogClosed', {}, 'session-first')

      expect(session.page).toMatchObject({ epoch: beforeDialog + 2, dialog: null })
      frame('session-first', 102)
      expect(sent).toHaveLength(1)
      const captureCommands = () => commands.filter(command =>
        command.sessionId === 'session-first' && ['Page.startScreencast', 'Page.stopScreencast'].includes(command.method),
      ).map(({ method }) => method)
      await vi.waitFor(() => expect(captureCommands()).toEqual([
        'Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast',
      ]))
      frame('session-first', Date.now() / 1000 + 1)
      await vi.waitFor(() => expect(decodeBrowserFrame(sent[1]!)).toMatchObject({ pageEpoch: beforeDialog + 2, sequence: 1 }))
      expect(fail).not.toHaveBeenCalled()
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('settles a dialog-blocked click on forced takeover without dispatching queued input from the previous controller', async () => {
    const { session, pipe, emit, frame, commands, reply, connect, intercept } = browser()
    try {
      await session.start()
      frame('session-first', 100)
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
    const { session, pipe, frame, commands, reply, connect, intercept } = browser({ hostPlatform: 'linux' })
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
      frame('session-first', 100)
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

  it('keeps H.264 in sequence across navigation and dialogs and falls back safely on encoder exit', async () => {
    let emitVideo!: (unit: ParsedH264AccessUnit) => void
    let failVideo!: () => void
    const setActive = vi.fn()
    const closeCapture = vi.fn()
    const { session, pipe, emit, commands, fail } = browser({
      videoSource,
      createVideoCapture: (_source, onFrame, onFailure) => {
        emitVideo = onFrame
        failVideo = onFailure
        return { setActive, close: closeCapture }
      },
    })
    try {
      await session.start()
      expect(session.supportsCodec('h264')).toBe(true)
      expect(session.page.viewport).toEqual({ width: 1280, height: 800 })
      // 具备 H.264 能力且无 JPEG 观众时，不主动开启 CDP Screencast。
      expect(commands.some(command => command.method === 'Page.startScreencast')).toBe(false)

      const videoPackets: Uint8Array[] = []
      const h264Close = vi.fn()
      session.frames.subscribe({ bufferedAmount: 0, send: packet => videoPackets.push(packet), close: h264Close }, 'h264')
      expect(setActive).toHaveBeenCalledWith(true)

      const keyframe = { keyFrame: true, data: Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x65, 0x88) }
      const delta = { keyFrame: false, data: Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x41, 0x9a) }
      emitVideo(keyframe)
      expect(decodeBrowserStreamFrame(videoPackets[0]!)).toMatchObject({ codec: 'h264', keyFrame: true, width: 1280, height: 800 })

      // 导航推进 pageEpoch 后，已同步的 H.264 流直接携带新 epoch 续发 P 帧，不冻结等待下一关键帧。
      const beforeNav = session.page.epoch
      emit('Page.frameNavigated', { frame: { url: 'https://example.com/next' } }, 'session-first')
      expect(session.page.epoch).toBe(beforeNav + 1)
      expect(session.page.viewport).toEqual({ width: 1280, height: 800 })
      emitVideo(delta)
      expect(decodeBrowserStreamFrame(videoPackets[1]!)).toMatchObject({
        codec: 'h264', keyFrame: false, pageEpoch: beforeNav + 1, sequence: 2, width: 1280, height: 800,
      })

      emit('Page.javascriptDialogOpening', { type: 'alert', message: '确认' }, 'session-first')
      emitVideo(delta)
      emit('Page.javascriptDialogClosed', {}, 'session-first')
      emitVideo(delta)
      expect(videoPackets).toHaveLength(2)
      emitVideo(keyframe)
      emitVideo(delta)
      expect(decodeBrowserStreamFrame(videoPackets[2]!)).toMatchObject({
        codec: 'h264', keyFrame: true, pageEpoch: beforeNav + 3, sequence: 5,
      })
      expect(decodeBrowserStreamFrame(videoPackets[3]!)).toMatchObject({ keyFrame: false, sequence: 6 })

      // 加入 JPEG 观众后才按需开启 CDP Screencast，离开后自动关闭。
      const unsubJpeg = session.frames.subscribe({ bufferedAmount: 0, send: () => undefined, close: () => undefined }, 'jpeg')
      await vi.waitFor(() => expect(commands.some(command => command.method === 'Page.startScreencast')).toBe(true))
      unsubJpeg()
      await vi.waitFor(() => expect(commands.some(command => command.method === 'Page.stopScreencast')).toBe(true))

      // 编码进程异常退出时仅断开 H.264 连接促使其回退 JPEG，不熔断浏览器本身。
      failVideo()
      expect(session.supportsCodec('h264')).toBe(false)
      expect(h264Close).toHaveBeenCalledOnce()
      expect(fail).not.toHaveBeenCalled()
      expect(closeCapture).toHaveBeenCalled()
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('restarts JPEG capture if a new connection joins before the previous stop completes', async () => {
    const { session, pipe, commands, reply, intercept } = browser({
      videoSource,
      createVideoCapture: () => ({ setActive: () => undefined, close: () => undefined }),
    })
    let stop: Command | undefined
    intercept(command => {
      if (command.method !== 'Page.stopScreencast' || stop) return false
      stop = command
      return true
    })
    const sink = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() }
    const starts = () => commands.filter(command => command.method === 'Page.startScreencast')
    try {
      await session.start()
      const disconnect = session.frames.subscribe(sink)
      await vi.waitFor(() => expect(starts()).toHaveLength(1))
      expect(starts()[0]?.params).toMatchObject({ maxWidth: 1024, maxHeight: 640 })
      disconnect()
      await vi.waitFor(() => expect(stop).toBeDefined())
      session.frames.subscribe(sink)
      reply(stop!)
      await vi.waitFor(() => expect(starts()).toHaveLength(2))
    } finally {
      await session.close()
      pipe.close()
    }
  })
})
