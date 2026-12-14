import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { decodeBrowserStreamFrame } from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserStreamServerMessage } from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'
import { BrowserPageSession, type BrowserPageSessionOptions } from '../src/infrastructure/browser/page-session.js'
import type { ParsedH264AccessUnit } from '../src/infrastructure/browser/video-stream.js'

const primary = { type: 'page', targetId: 'first', url: 'https://example.com/', title: '主页' }
const second = { type: 'page', targetId: 'second', url: 'about:blank', title: '新标签' }
const keyframe = { keyFrame: true, data: Uint8Array.of(0, 0, 0, 1, 0x65, 0x88) }
const delta = { keyFrame: false, data: Uint8Array.of(0, 0, 0, 1, 0x41, 0x9a) }
const videoSource = { display: ':99', xauthPath: '/tmp/x.auth', width: 1280, height: 800, ffmpegExecutable: '/usr/bin/ffmpeg' }
const origin = 'https://keiko.example'
const actor = { userId: 'user', label: '操作员', authenticationId: 'login', permits: () => true }

type Command = { id: number; method: string; sessionId?: string; params?: Record<string, unknown> }

function browser(sessionOptions?: BrowserPageSessionOptions) {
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
  let emitVideo!: (unit: ParsedH264AccessUnit) => void
  let failVideo!: () => void
  const setActive = vi.fn()
  const closeCapture = vi.fn()
  const session = new BrowserPageSession(pipe, () => undefined, {
    videoSource,
    createVideoCapture: (_source, onFrame, onFailure) => {
      emitVideo = onFrame
      failVideo = onFailure
      return { setActive, close: closeCapture }
    },
    ...sessionOptions,
  })
  const connect = async (clientId: string, force = false) => {
    const { leaseEpoch } = await session.access.takeover(actor, { clientId, force })
    const { ticket } = session.access.issue(actor, { purpose: 'stream', clientId, mode: 'control', leaseEpoch }, origin)
    const close = vi.fn()
    const stream = session.access.connect(ticket, origin, close)
    const control = (action: BrowserControlAction, pageEpoch = session.page.epoch) => session.control(stream.id, { pageEpoch, action })
    return { streamId: stream.id, control, close }
  }
  return {
    commands, emit, emitVideo, failVideo, setActive, closeCapture, reply, connect, pipe, session,
    intercept: (fn: typeof intercept) => { intercept = fn },
  }
}

describe('BrowserPageSession', () => {
  it('attaches only to known pages and stops delivering frames and input for a replaced session', async () => {
    const { session, pipe, emitVideo, commands, connect } = browser()
    try {
      await session.start()
      expect(session.page.tabs.map(tab => tab.id)).toEqual(['first', 'second'])
      expect(session.page.activeTabId).toBe('first')
      const sent: Uint8Array[] = []
      session.frames.subscribe({ bufferedAmount: 0, send: packet => sent.push(packet), close: () => undefined })
      emitVideo(keyframe)
      const oldPage = session.page
      expect(decodeBrowserStreamFrame(sent[0]!)).toMatchObject({ pageEpoch: oldPage.epoch, width: 1280, height: 800 })

      const { control } = await connect('window-one')
      await control({ kind: 'activate-tab', tabId: 'second' })
      expect(session.page).toMatchObject({ activeTabId: 'second', viewport: { width: 1280, height: 800 } })
      emitVideo(delta)
      expect(sent).toHaveLength(1)
      expect(commands).toContainEqual(expect.objectContaining({ method: 'Target.detachFromTarget', params: { sessionId: 'session-first' } }))
      emitVideo(keyframe)
      expect(decodeBrowserStreamFrame(sent[1]!)).toMatchObject({ pageEpoch: session.page.epoch, keyFrame: true })
      const click = { kind: 'pointer' as const, phase: 'move' as const, buttons: 0, modifiers: 0, x: 12, y: 30 }
      await expect(control(click, oldPage.epoch)).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
      await control(click)
      expect(commands.at(-1)).toMatchObject({ method: 'Input.dispatchMouseEvent', sessionId: 'session-second' })
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('keeps a fixed viewport across navigation and removes targets outside the allowed page scope', async () => {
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

  it('rejects startup before discovery if no video source is available', async () => {
    const { session, pipe, commands } = browser({ videoSource: undefined })
    try {
      await expect(session.start()).rejects.toMatchObject({ code: 'BROWSER_NOT_AVAILABLE' })
      expect(session.videoAvailable).toBe(false)
      expect(commands).toHaveLength(0)
    } finally {
      await session.close()
      pipe.close()
    }
  })

  it('captures only while viewers are present and the active tab is not displaying a dialog', async () => {
    const { session, pipe, emit, setActive } = browser()
    try {
      await session.start()
      expect(setActive).not.toHaveBeenCalledWith(true)
      const unsubscribe = session.frames.subscribe({ bufferedAmount: 0, send: vi.fn(), close: vi.fn() })
      expect(setActive).toHaveBeenLastCalledWith(true)
      emit('Page.javascriptDialogOpening', { type: 'alert', message: '确认' }, 'session-first')
      expect(setActive).toHaveBeenLastCalledWith(false)
      emit('Page.javascriptDialogClosed', {}, 'session-first')
      expect(setActive).toHaveBeenLastCalledWith(true)
      unsubscribe()
      expect(setActive).toHaveBeenLastCalledWith(false)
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

  it('keeps H.264 in sequence across navigation and dialogs and closes streams on encoder exit', async () => {
    const { session, pipe, emit, emitVideo, failVideo, setActive, closeCapture } = browser()
    try {
      await session.start()
      expect(session.videoAvailable).toBe(true)
      expect(session.page.viewport).toEqual({ width: 1280, height: 800 })

      const videoPackets: Uint8Array[] = []
      const h264Close = vi.fn()
      session.frames.subscribe({ bufferedAmount: 0, send: packet => videoPackets.push(packet), close: h264Close })
      expect(setActive).toHaveBeenCalledWith(true)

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

      failVideo()
      expect(session.videoAvailable).toBe(false)
      expect(session.page.viewport).toBeNull()
      expect(h264Close).toHaveBeenCalledOnce()
      emitVideo(keyframe)
      expect(videoPackets).toHaveLength(4)
      expect(closeCapture).toHaveBeenCalled()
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
})
