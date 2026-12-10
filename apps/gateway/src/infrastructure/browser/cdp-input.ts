import type { BrowserControlAction } from '@keiko/protocol/gateway'
import type { BrowserCdpTransport } from './cdp-pipe.js'

type PageInput = Extract<BrowserControlAction, { kind: 'pointer' | 'wheel' | 'key' | 'text' | 'dialog' }>

/** 将已校验的人工操作翻译为绑定到当前页面的 CDP 命令。调用方在分发前核验租约和页面代际。 */
export async function sendBrowserPageInput(cdp: Pick<BrowserCdpTransport, 'send'>, sessionId: string, action: PageInput): Promise<void> {
  switch (action.kind) {
    case 'pointer': {
      const type = action.phase === 'move' ? 'mouseMoved' : action.phase === 'down' ? 'mousePressed' : 'mouseReleased'
      await cdp.send('Input.dispatchMouseEvent', {
        type, x: action.x, y: action.y, button: action.button ?? 'none', buttons: action.buttons,
        clickCount: action.phase === 'move' ? undefined : action.clickCount ?? 1, modifiers: action.modifiers,
      }, sessionId)
      return
    }
    case 'wheel':
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: action.x, y: action.y, deltaX: action.deltaX, deltaY: action.deltaY, modifiers: action.modifiers,
      }, sessionId)
      return
    case 'key': {
      const text = action.phase === 'down' ? action.text : undefined
      const location = /^(?:Alt|Control|Meta|Shift)(Left|Right)$/.exec(action.code)?.[1]
      await cdp.send('Input.dispatchKeyEvent', {
        type: action.phase === 'up' ? 'keyUp' : text === undefined ? 'rawKeyDown' : 'keyDown',
        key: action.key, code: action.code, windowsVirtualKeyCode: action.keyCode, modifiers: action.modifiers,
        autoRepeat: action.repeat, text, location: location === 'Left' ? 1 : location === 'Right' ? 2 : undefined,
        isKeypad: action.code.startsWith('Numpad'),
      }, sessionId)
      return
    }
    case 'text':
      await cdp.send('Input.insertText', { text: action.text }, sessionId)
      return
    case 'dialog':
      await cdp.send('Page.handleJavaScriptDialog', { accept: action.accept, promptText: action.promptText }, sessionId)
  }
}
