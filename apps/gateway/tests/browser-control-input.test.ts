import { describe, expect, it, vi } from 'vitest'
import { BROWSER_CONTROL_MAX_BYTES, BROWSER_INPUT_MAX_DELETE_BEFORE, BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import type { BrowserPageView } from '@keiko/protocol/gateway'
import { BrowserAccess } from '../src/infrastructure/browser/access.js'
import { assertBrowserControlPage, parseBrowserControlInput, parseBrowserStreamMessage } from '../src/infrastructure/browser/control-input.js'

const page: BrowserPageView = {
  epoch: 5,
  viewport: { width: 1280, height: 800 },
}
const click = { kind: 'pointer', phase: 'down', x: 40.25, y: 100, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }
const parse = (action: unknown, pageEpoch = page.epoch) => parseBrowserControlInput(JSON.stringify({ pageEpoch, action }))
const accept = (action: unknown, currentPage = page) => assertBrowserControlPage(parse(action), currentPage)

describe('BrowserControlInput', () => {
  it('accepts bounded Wayland mouse, wheel, keyboard, Unicode text, plain clipboard and resize actions', () => {
    for (const action of [
      click,
      { kind: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: -115.5, modifiers: 8 },
      { kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0, text: 'a' },
      { kind: 'text', text: '中文输入法🍵\n测试\t换行' },
      { kind: 'clipboard-write', text: '纯文本剪贴板\n第二行' },
      { kind: 'copy' },
      { kind: 'resize', width: 960, height: 720 },
    ]) {
      expect(parse(action)).toMatchObject({ pageEpoch: page.epoch, action })
      expect(() => accept(action)).not.toThrow()
    }
    expect(() => parse({ ...click, method: 'Page.enable' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'Page.enable' })).toThrow('INVALID_ARGUMENTS')
    // 原生浏览器模式下不再接受 CDP 外壳控制动作。
    for (const removed of [
      { kind: 'navigate', url: 'https://example.com/' },
      { kind: 'new-tab' },
      { kind: 'activate-tab', tabId: 'tab-id' },
      { kind: 'close-tab', tabId: 'tab-id' },
      { kind: 'go-back' },
      { kind: 'go-forward' },
      { kind: 'reload' },
      { kind: 'stop-loading' },
      { kind: 'dialog', accept: true },
    ]) {
      expect(() => parse(removed)).toThrow('INVALID_ARGUMENTS')
    }
  })

  it('只允许 text 带正整数回删次数，取消组字时可只回删，替换文本仍须整条通过校验', () => {
    for (const action of [
      { kind: 'text', text: '我是' },
      { kind: 'text', text: '我', deleteBefore: 1 },
      { kind: 'text', text: '', deleteBefore: BROWSER_INPUT_MAX_DELETE_BEFORE },
    ]) expect(parse(action).action).toStrictEqual(action)

    for (const deleteBefore of [0, -1, 1.5, BROWSER_INPUT_MAX_DELETE_BEFORE + 1, '1', null, true]) {
      expect(() => parse({ kind: 'text', text: '我', deleteBefore })).toThrow('INVALID_ARGUMENTS')
    }
    for (const action of [
      { kind: 'text', text: '' },
      { kind: 'text', deleteBefore: 1 },
      { kind: 'text', text: null, deleteBefore: 1 },
      { kind: 'text', text: '前\0后', deleteBefore: 1 },
      { kind: 'text', text: 'a'.repeat(BROWSER_INPUT_TEXT_MAX_BYTES + 1), deleteBefore: 1 },
      { kind: 'text', text: '我', deleteBefore: 1, modifiers: 2 },
      { kind: 'clipboard-write', text: '我', deleteBefore: 1 },
    ]) expect(() => parse(action)).toThrow('INVALID_ARGUMENTS')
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
    expect(() => parse({ kind: 'copy' }, 0)).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'copy', extra: 1 })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'text', text: '中'.repeat(Math.floor(BROWSER_INPUT_TEXT_MAX_BYTES / 3) + 1) })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'text', text: '前\0后' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'clipboard-write', text: '' })).toThrow('INVALID_ARGUMENTS')
    expect(() => parse({ kind: 'clipboard-write', text: 'a\x07b' })).toThrow('INVALID_ARGUMENTS')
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

  it('rejects stale page epochs and out-of-viewport clicks', () => {
    expect(() => assertBrowserControlPage(parse(click, page.epoch - 1), page)).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ ...click, x: page.viewport!.width })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ ...click, y: page.viewport!.height })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept(click, { ...page, viewport: null })).toThrow('BROWSER_PAGE_CHANGED')
    expect(() => accept({ kind: 'copy' }, { ...page, viewport: null })).not.toThrow()
    expect(() => accept({ kind: 'resize', width: 960, height: 720 }, { ...page, viewport: null })).not.toThrow()
  })

  it('revalidates the current viewport after queued work; a new viewport cannot receive a stale click', async () => {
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
    current = { epoch: page.epoch + 1, viewport: { width: 800, height: 600 } }
    complete()
    await Promise.all([first, result])
    expect(send).not.toHaveBeenCalled()
    await access.deactivate()
  })
})
