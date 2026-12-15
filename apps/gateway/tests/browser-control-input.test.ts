import { describe, expect, it, vi } from 'vitest'
import { BROWSER_CONTROL_MAX_BYTES, BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import type { BrowserPageView } from '@keiko/protocol/gateway'
import { BrowserAccess } from '../src/infrastructure/browser/access.js'
import { assertBrowserControlPage, parseBrowserControlInput, parseBrowserStreamMessage } from '../src/infrastructure/browser/control-input.js'

const page: BrowserPageView = {
  epoch: 5, activeTabId: 'tab-id', tabs: [{ id: 'tab-id', title: '测试', url: 'https://example.com/' }],
  viewport: { width: 1280, height: 800 }, dialog: null, loading: false, canGoBack: true, canGoForward: false,
}
const click = { kind: 'pointer', phase: 'down', x: 40.25, y: 100, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }
const parse = (action: unknown, pageEpoch = page.epoch) => parseBrowserControlInput(JSON.stringify({ pageEpoch, action }))
const accept = (action: unknown, currentPage = page) => assertBrowserControlPage(parse(action), currentPage)

describe('BrowserControlInput', () => {
  it('accepts bounded mouse, wheel, keyboard and Unicode text without accepting CDP commands', () => {
    for (const action of [
      click,
      { kind: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: -115.5, modifiers: 8 },
      { kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' },
      { kind: 'text', text: '中文粘贴🍵\n测试\t换行' },
      { kind: 'resize', width: 960, height: 720 },
    ]) {
      expect(parse(action)).toMatchObject({ pageEpoch: page.epoch, action })
      expect(() => accept(action)).not.toThrow()
    }
    expect(() => parse({ ...click, method: 'Page.enable' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'Page.enable' })).toThrow('INVALID_ARGUMENTS')
  })

  it('上行消息严格区分帧确认和页面操作，不接受混合字段或越界确认', () => {
    const ack = { type: 'ack', frameId: 0xffff, heldMs: 0 }
    expect(parseBrowserStreamMessage(JSON.stringify(ack))).toEqual(ack)
    expect(parseBrowserStreamMessage('{"type":"ack","frameId":0}')).toEqual({ type: 'ack', frameId: 0 })
    expect(() => parseBrowserControlInput(JSON.stringify(ack))).toThrow('INVALID_ARGUMENTS')
    for (const body of [
      { ...ack, pageEpoch: page.epoch, action: click }, { ...ack, frameId: 65536 }, { ...ack, frameId: 1.5 },
      { ...ack, heldMs: -1 }, { ...ack, heldMs: 60_001 }, { ...ack, heldMs: null },
    ]) expect(() => parseBrowserStreamMessage(JSON.stringify(body))).toThrow('INVALID_ARGUMENTS')
  })

  it('validates browser message and text byte limits before forwarding input', () => {
    expect(() => parseBrowserControlInput(' '.repeat(BROWSER_CONTROL_MAX_BYTES + 1))).toThrow('REQUEST_TOO_LARGE')
    expect(() => parseBrowserControlInput('{')).toThrow('INVALID_ARGUMENTS')
    expect(() => parseBrowserControlInput('null')).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'new-tab' }, 0)).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'text', text: '中'.repeat(Math.floor(BROWSER_INPUT_TEXT_MAX_BYTES / 3) + 1) })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'text', text: '前\0后' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ ...click, x: -1 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ ...click, buttons: 0 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ ...click, phase: 'up' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ ...click, modifiers: 16 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ ...click, phase: 'move' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 319, height: 720 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 1921, height: 720 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 960, height: 239 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 960, height: 1201 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 960.5, height: 720 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'resize', width: 960, height: 720, extra: 1 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parseBrowserControlInput('{"pageEpoch":5,"action":{"kind":"wheel","x":0,"y":0,"deltaX":1e309,"deltaY":0,"modifiers":0}}'))
      .toThrow('INVALID_ARGUMENTS')
  })

  it('allows only ordinary manually entered HTTP(S) URLs and known page targets', () => {
    expect(parse({ kind: 'navigate', url: 'https://example.com' }).action).toEqual({ kind: 'navigate', url: 'https://example.com/' })
    for (const url of ['file:///tmp/example', 'chrome://settings', 'data:text/plain,hello', 'https://name:secret@example.com/', 'https://example.com/\npath']) {
      expect(() => parse({ kind: 'navigate', url })).toThrow('INVALID_ARGUMENTS')
    }
    expect(() => accept({ kind: 'activate-tab', tabId: 'tab-id' })).not.toThrow()
    expect(() => accept({ kind: 'activate-tab', tabId: 'missing' })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ kind: 'close-tab', tabId: 'tab-id' })).not.toThrow()
    expect(() => accept({ kind: 'close-tab', tabId: 'missing' })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => parse({ kind: 'close-tab', tabId: 'bad id' })).toThrow('INVALID_ARGUMENTS')
    for (const action of [{ kind: 'copy' }, { kind: 'go-back' }, { kind: 'go-forward' }, { kind: 'reload' }, { kind: 'stop-loading' }]) {
      expect(() => accept(action)).not.toThrow()
      expect(() => accept(action, { ...page, viewport: null })).not.toThrow()
      expect(() => parse({ ...action, extra: 1 })).toThrow('INVALID_ARGUMENTS')
    }
    const empty = { ...page, activeTabId: null, tabs: [], viewport: null }
    expect(() => accept({ kind: 'new-tab' }, empty)).not.toThrow()
    expect(() => accept({ kind: 'navigate', url: 'https://example.com/' }, empty)).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ kind: 'go-back' }, empty)).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ kind: 'reload' }, empty)).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ kind: 'resize', width: 960, height: 720 }, empty)).toThrow('BROWSER_PAGE_CHANGED')
  })

  it('rejects stale page epochs, out-of-viewport clicks and actions blocked by a page dialog', () => {
    expect(() => assertBrowserControlPage(parse(click, page.epoch - 1), page)).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ ...click, x: page.viewport!.width })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept(click, { ...page, viewport: null })).toThrow('BROWSER_PAGE_CHANGED')
    const alert = { ...page, dialog: { type: 'alert' as const, message: '您好' } }
    expect(() => accept(click, alert)).toThrow('BROWSER_BUSY')
    expect(() => accept({ kind: 'resize', width: 960, height: 720 }, alert)).toThrow('BROWSER_BUSY')
    expect(() => accept({ kind: 'dialog', accept: true }, alert)).not.toThrow()
    expect(() => accept({ kind: 'dialog', accept: true, promptText: '测试' }, alert)).toThrow('INVALID_ARGUMENTS')
    expect(() => accept({ kind: 'dialog', accept: true }, page)).toThrow('BROWSER_PAGE_CHANGED')
  })

  it('revalidates the current page after queued work; a new viewport cannot receive a stale click', async () => {
    const access = new BrowserAccess(() => undefined)
    access.activate()
    const actor = { userId: 'operator', label: '操作员', authenticationId: 'session', permits: () => true }
    const { leaseEpoch } = await access.takeover(actor, { clientId: 'workbench' })
    const origin = 'https://keiko.example'
    const ticket = access.issue(actor, { purpose: 'stream', mode: 'control', clientId: 'workbench', leaseEpoch }, origin)
    const stream = access.connect(ticket.ticket, origin, () => undefined)
    let current = page
    let complete!: () => void
    const first = access.dispatch(stream.id, () => new Promise<void>(resolve => { complete = resolve }))
    const clickInput = parse(click)
    const send = vi.fn()
    const result = expect(access.dispatch(stream.id, async () => {
      assertBrowserControlPage(clickInput, current)
      send(clickInput)
    })).rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' })
    await Promise.resolve()
    current = { ...page, epoch: page.epoch + 1, viewport: { width: 800, height: 600 } }
    complete()
    await Promise.all([first, result])
    expect(send).not.toHaveBeenCalled()
    await access.deactivate()
  })
})
