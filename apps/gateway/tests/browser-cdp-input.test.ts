import { describe, expect, it, vi } from 'vitest'
import {
  copyBrowserSelectionText, normalizeBrowserCursorStyle, readBrowserCursorStyle, sendBrowserPageInput,
} from '../src/infrastructure/browser/cdp-input.js'

const sessionId = 'active-page'
const point = { x: 10, y: 20.5, modifiers: 8 }

function pipe() {
  return { send: vi.fn(async <T>() => ({}) as T) }
}

describe('Browser CDP page input', () => {
  it('maps pointer movement, press, release and scrolling to the current page', async () => {
    const cdp = pipe()
    await sendBrowserPageInput(cdp, sessionId, { kind: 'pointer', phase: 'move', buttons: 1, ...point })
    await sendBrowserPageInput(cdp, sessionId, { kind: 'pointer', phase: 'down', button: 'right', buttons: 2, ...point })
    await sendBrowserPageInput(cdp, sessionId, { kind: 'pointer', phase: 'up', button: 'right', buttons: 0, ...point })
    await sendBrowserPageInput(cdp, sessionId, { kind: 'wheel', deltaX: 2, deltaY: -60, ...point })
    expect(cdp.send.mock.calls).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, force: 0.5, ...point }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', button: 'right', buttons: 2, force: 0.5, clickCount: 1, ...point }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'right', buttons: 0, force: 0, clickCount: 1, ...point }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseWheel', deltaX: 2, deltaY: -60, ...point }, sessionId],
    ])
  })

  it.each([
    { buttons: 0, button: 'none' },
    { buttons: 1, button: 'left' },
    { buttons: 2, button: 'right' },
    { buttons: 3, button: 'left' },
    { buttons: 4, button: 'middle' },
    { buttons: 5, button: 'left' },
    { buttons: 6, button: 'right' },
    { buttons: 7, button: 'left' },
  ])('maps movement buttons=$buttons to button=$button without changing the bitmask', async ({ buttons, button }) => {
    const cdp = pipe()
    await sendBrowserPageInput(cdp, sessionId, { kind: 'pointer', phase: 'move', buttons, ...point })
    expect(cdp.send.mock.calls).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', button, buttons, force: buttons ? 0.5 : 0, ...point }, sessionId],
    ])
  })

  it.each([
    { button: 'left', buttons: 1 },
    { button: 'right', buttons: 2 },
    { button: 'middle', buttons: 4 },
  ] as const)('preserves the $button button throughout a drag and clears it for subsequent hovering', async ({ button, buttons }) => {
    const cdp = pipe()
    const press = { kind: 'pointer' as const, button, clickCount: 2, ...point }
    const move = { kind: 'pointer' as const, phase: 'move' as const, buttons, ...point }
    await sendBrowserPageInput(cdp, sessionId, { ...press, phase: 'down', buttons })
    await sendBrowserPageInput(cdp, sessionId, { ...move, x: 30 })
    await sendBrowserPageInput(cdp, sessionId, { ...move, x: 50 })
    await sendBrowserPageInput(cdp, sessionId, { ...press, phase: 'up', buttons: 0, x: 50 })
    await sendBrowserPageInput(cdp, sessionId, { ...move, buttons: 0, x: 70 })
    expect(cdp.send.mock.calls).toEqual([
      ['Input.dispatchMouseEvent', { type: 'mousePressed', button, buttons, force: 0.5, clickCount: 2, ...point }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', button, buttons, force: 0.5, ...point, x: 30 }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', button, buttons, force: 0.5, ...point, x: 50 }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', button, buttons: 0, force: 0, clickCount: 2, ...point, x: 50 }, sessionId],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'none', buttons: 0, force: 0, ...point, x: 70 }, sessionId],
    ])
  })

  it('distinguishes printable input, modifier shortcuts and key release', async () => {
    const cdp = pipe()
    const key = { kind: 'key' as const, key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 }
    await sendBrowserPageInput(cdp, sessionId, { ...key, phase: 'down', text: 'a' })
    await sendBrowserPageInput(cdp, sessionId, { ...key, phase: 'down', modifiers: 2, repeat: true })
    await sendBrowserPageInput(cdp, sessionId, { ...key, phase: 'up', modifiers: 2 })
    expect(cdp.send.mock.calls).toEqual([
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a', modifiers: 0, isKeypad: false }, sessionId],
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, autoRepeat: true, modifiers: 2, isKeypad: false }, sessionId],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, isKeypad: false }, sessionId],
    ])
  })

  it('sends Unicode text and an empty prompt response using the dedicated CDP methods', async () => {
    const cdp = pipe()
    await sendBrowserPageInput(cdp, sessionId, { kind: 'text', text: '中文🍵' })
    await sendBrowserPageInput(cdp, sessionId, { kind: 'dialog', accept: true, promptText: '' })
    expect(cdp.send.mock.calls).toEqual([
      ['Input.insertText', { text: '中文🍵' }, sessionId],
      ['Page.handleJavaScriptDialog', { accept: true, promptText: '' }, sessionId],
    ])
  })

  it('fills carriage return text for plain Enter keys so forms and textareas work consistently', async () => {
    const cdp = pipe()
    await sendBrowserPageInput(cdp, sessionId, {
      kind: 'key', phase: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0,
    })
    expect(cdp.send.mock.calls[0]).toEqual([
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        modifiers: 0, autoRepeat: undefined, text: '\r', unmodifiedText: '\r',
        location: undefined, isKeypad: false,
      },
      sessionId,
    ])
  })

  it('dispatches host-appropriate copy shortcut, bounds selected text and normalizes cursor styles', async () => {
    const send = vi.fn(async (method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: '已选文本\u0000测试' } }
      return {}
    })
    const copied = await copyBrowserSelectionText({ send }, sessionId, 'linux')
    expect(copied).toBe('已选文本测试')
    expect(send.mock.calls[0]?.[1]).toMatchObject({ type: 'rawKeyDown', code: 'KeyC', modifiers: 2 })

    const cursorSend = vi.fn(async () => ({ result: { value: 'e-resize' } }))
    await expect(readBrowserCursorStyle({ send: cursorSend }, sessionId, 42.6, 18.2)).resolves.toBe('ew-resize')
    expect(normalizeBrowserCursorStyle('grabbing')).toBe('grabbing')
    expect(normalizeBrowserCursorStyle('url(evil), auto')).toBe('default')
  })
})
