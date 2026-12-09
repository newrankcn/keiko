import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { decodeBrowserFrame } from '@keiko/protocol/gateway'
import type { BrowserControlAction } from '@keiko/protocol/gateway'
import { BrowserCdpPipe } from '../src/infrastructure/browser/cdp-pipe.js'
import { BrowserPageSession } from '../src/infrastructure/browser/page-session.js'

const primary = { type: 'page', targetId: 'first', url: 'https://example.com/', title: '主页' }
const second = { type: 'page', targetId: 'second', url: 'about:blank', title: '新标签' }
const jpeg = Buffer.from([0xff, 0xd8, 0x65, 0x00, 0xff, 0xd9]).toString('base64')
const origin = 'https://keiko.example'
const actor = { userId: 'user', label: '操作员', authenticationId: 'login', permits: () => true }

type Command = { id: number; method: string; sessionId?: string; params?: Record<string, unknown> }

function browser() {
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
  const session = new BrowserPageSession(pipe, () => undefined, fail)
  const frame = (sessionId: string, timestamp: number, deviceWidth = 1280) => emit('Page.screencastFrame', {
    data: jpeg, sessionId: 1, metadata: { timestamp, deviceWidth, deviceHeight: 800 },
  }, sessionId)
  const connect = async (clientId: string, force = false) => {
    const { leaseEpoch } = await session.access.takeover(actor, { clientId, force })
    const { ticket } = session.access.issue(actor, { clientId, mode: 'control', leaseEpoch }, origin)
    const close = vi.fn()
    const stream = session.access.connect(ticket, origin, close)
    const control = (action: BrowserControlAction, pageEpoch = session.page.epoch) => session.control(stream.id, { pageEpoch, action })
    return { control, close }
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
})
