import {
  BROWSER_INPUT_TEXT_MAX_BYTES, isBrowserCursorStyle,
  type BrowserControlAction, type BrowserCursorStyle,
} from '@keiko/protocol/gateway'
import type { BrowserCdpTransport } from './cdp-pipe.js'

type PageInput = Extract<BrowserControlAction, { kind: 'pointer' | 'wheel' | 'key' | 'text' | 'dialog' }>

const CURSOR_ALIASES: Readonly<Record<string, BrowserCursorStyle>> = {
  'n-resize': 'ns-resize',
  's-resize': 'ns-resize',
  'e-resize': 'ew-resize',
  'w-resize': 'ew-resize',
  'ne-resize': 'nesw-resize',
  'sw-resize': 'nesw-resize',
  'nw-resize': 'nwse-resize',
  'se-resize': 'nwse-resize',
  'all-scroll': 'move',
  'no-drop': 'not-allowed',
  'vertical-text': 'text',
  'context-menu': 'pointer',
  alias: 'pointer',
}

const SELECTION_EXPRESSION = `(() => {
  const el = document.activeElement;
  if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && typeof el.selectionStart === 'number'))) {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end > start) return String(el.value || '').slice(start, end);
  }
  const sel = window.getSelection ? window.getSelection() : null;
  return sel ? String(sel.toString() || '') : '';
})()`

/** 将原始 CSS cursor 字符串归一化为受控白名单样式，拒绝任意自定义 URL/字符串。 */
export function normalizeBrowserCursorStyle(raw: unknown): BrowserCursorStyle {
  if (typeof raw !== 'string') return 'default'
  const token = raw.trim().toLowerCase()
  if (!token || token === 'auto') return 'default'
  if (isBrowserCursorStyle(token)) return token
  return CURSOR_ALIASES[token] ?? 'default'
}

/** 按 UTF-8 字节上限截断选区文本，避免切断 UTF-16 代理对，同时剔除控制字符。 */
function boundSelectionText(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
  if (!cleaned) return ''
  if (Buffer.byteLength(cleaned) <= BROWSER_INPUT_TEXT_MAX_BYTES) return cleaned
  let bytes = 0
  let result = ''
  for (const ch of cleaned) {
    const size = Buffer.byteLength(ch)
    if (bytes + size > BROWSER_INPUT_TEXT_MAX_BYTES) break
    result += ch
    bytes += size
  }
  return result
}

/**
 * 将已校验的人工操作翻译为绑定到当前页面的 CDP 命令，移动时按 buttons 还原当前按钮。
 * 调用方须先核验租约和页面代际，CDP 命令失败时原样传播异常。
 */
export async function sendBrowserPageInput(cdp: Pick<BrowserCdpTransport, 'send'>, sessionId: string, action: PageInput): Promise<void> {
  switch (action.kind) {
    case 'pointer': {
      const type = action.phase === 'move' ? 'mouseMoved' : action.phase === 'down' ? 'mousePressed' : 'mouseReleased'
      let button = action.button ?? 'none'
      if (action.phase === 'move') {
        // DOM pointermove 的 button 表示按键变化，CDP 需要当前按钮，none 会清除 Chromium 拖拽状态。
        // 多键沿用 Puppeteer 的左、右、中优先级，完整按键集合仍由 buttons 传递。
        if (action.buttons & 1) button = 'left'
        else if (action.buttons & 2) button = 'right'
        else if (action.buttons & 4) button = 'middle'
        else button = 'none'
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type, x: action.x, y: action.y, button, buttons: action.buttons,
        // CDP 省略 force 时传入 0，不会触发 Blink 的鼠标默认压力；依赖 pressure 的画笔因此可能断笔。
        force: action.buttons ? 0.5 : 0,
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
      const isPlainEnter = action.phase === 'down' && action.key === 'Enter' && !(action.modifiers & 7)
      const text = action.phase === 'down' ? (action.text ?? (isPlainEnter ? '\r' : undefined)) : undefined
      const location = /^(?:Alt|Control|Meta|Shift)(Left|Right)$/.exec(action.code)?.[1]
      await cdp.send('Input.dispatchKeyEvent', {
        type: action.phase === 'up' ? 'keyUp' : text === undefined ? 'rawKeyDown' : 'keyDown',
        key: action.key, code: action.code, windowsVirtualKeyCode: action.keyCode, modifiers: action.modifiers,
        autoRepeat: action.repeat, text,
        ...(isPlainEnter ? { unmodifiedText: '\r' } : {}),
        location: location === 'Left' ? 1 : location === 'Right' ? 2 : undefined,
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

/**
 * 向当前页面发送对应宿主的复制快捷键并读取当前选区文本（有界只读求值）。
 * 即使页面拦截了复制事件或无选区，也返回安全截断后的字符串而不抛出异常。
 */
export async function copyBrowserSelectionText(
  cdp: Pick<BrowserCdpTransport, 'send'>,
  sessionId: string,
  hostPlatform: NodeJS.Platform = process.platform,
): Promise<string> {
  const modifiers = hostPlatform === 'darwin' ? 4 : 2
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers, isKeypad: false,
  }, sessionId)
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers, isKeypad: false,
  }, sessionId)
  try {
    const reply = await cdp.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
      expression: SELECTION_EXPRESSION,
      returnByValue: true,
      silent: true,
    }, sessionId, { timeoutMs: 1500, softTimeout: true })
    return typeof reply?.result?.value === 'string' ? boundSelectionText(reply.result.value) : ''
  } catch {
    return ''
  }
}

/**
 * 旁路读取当前指针命中元素的有效光标样式；结果经白名单归一化，探测失败静默回退 default。
 */
export async function readBrowserCursorStyle(
  cdp: Pick<BrowserCdpTransport, 'send'>,
  sessionId: string,
  x: number,
  y: number,
): Promise<BrowserCursorStyle | undefined> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  const px = Math.max(0, Math.round(x))
  const py = Math.max(0, Math.round(y))
  const expression = `(() => {
    const el = document.elementFromPoint(${px}, ${py});
    if (!el) return 'default';
    const raw = window.getComputedStyle(el).cursor || 'auto';
    if (raw !== 'auto') return raw;
    if (el.closest('a[href], button, [role="button"], select, summary, label[for]')) return 'pointer';
    if (el.matches('textarea, [contenteditable=""], [contenteditable="true"]') ||
        (el.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|range|color|file|image)$/i.test(el.type || ''))) {
      return 'text';
    }
    return 'default';
  })()`
  try {
    const reply = await cdp.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      silent: true,
    }, sessionId, { timeoutMs: 1000, softTimeout: true })
    return typeof reply?.result?.value === 'string' ? normalizeBrowserCursorStyle(reply.result.value) : undefined
  } catch {
    return undefined
  }
}
