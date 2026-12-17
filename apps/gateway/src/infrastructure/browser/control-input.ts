import {
  BROWSER_CONTROL_MAX_BYTES, BROWSER_INPUT_MAX_DELETE_BEFORE, BROWSER_INPUT_TEXT_MAX_BYTES,
  BROWSER_VIEWPORT_MAX_HEIGHT, BROWSER_VIEWPORT_MAX_WIDTH,
  BROWSER_VIEWPORT_MIN_HEIGHT, BROWSER_VIEWPORT_MIN_WIDTH,
} from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserControlInput, BrowserPageView, BrowserStreamFrameAck } from '@keiko/protocol/gateway'
import { BrowserAccessError } from './access.js'

type Fields = Readonly<Record<string, unknown>>

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function only(value: Fields, ...keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function text(value: unknown, maxBytes: number): value is string {
  // 粘贴可含换行和制表符，但不接受 NUL、转义等控制字符。
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxBytes &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)
}

function invalid(): never {
  throw new BrowserAccessError('INVALID_ARGUMENTS')
}

/** 上行消息只解析一次；确认和人工操作使用互斥的字段白名单，控制权限及目标由调用方另行校验。 */
export function parseBrowserStreamMessage(message: string): BrowserControlInput | BrowserStreamFrameAck {
  if (Buffer.byteLength(message) > BROWSER_CONTROL_MAX_BYTES) throw new BrowserAccessError('REQUEST_TOO_LARGE')
  let body: unknown
  try { body = JSON.parse(message) } catch { return invalid() }
  if (!isObject(body)) return invalid()
  if (body.type === 'ack') {
    const { frameId, heldMs } = body
    if (!only(body, 'type', 'frameId', 'heldMs') || !integer(frameId, 0, 0xffff) ||
        (heldMs !== undefined && !finite(heldMs, 0, 60_000))) return invalid()
    return heldMs === undefined ? { type: 'ack', frameId } : { type: 'ack', frameId, heldMs }
  }
  if (!only(body, 'pageEpoch', 'action') || !integer(body.pageEpoch, 1, 0xffffffff) || !isObject(body.action)) {
    return invalid()
  }
  return { pageEpoch: body.pageEpoch, action: parseAction(body.action) }
}

/** 只接受类型化人工操作，帧确认不能作为页面输入投递。 */
export function parseBrowserControlInput(message: string): BrowserControlInput {
  const input = parseBrowserStreamMessage(message)
  return 'action' in input ? input : invalid()
}

function parseAction(action: Fields): BrowserControlAction {
  const { kind, x, y, modifiers, phase, button, buttons, clickCount, key, code, keyCode, repeat } = action
  switch (kind) {
    case 'pointer': {
      if (!only(action, 'kind', 'phase', 'x', 'y', 'button', 'buttons', 'clickCount', 'modifiers') ||
          !finite(x, 0, 0xffff) || !finite(y, 0, 0xffff) || !integer(buttons, 0, 7) || !integer(modifiers, 0, 15)) break
      if (phase === 'move' && button === undefined && clickCount === undefined) return { kind, phase, x, y, buttons, modifiers }
      if ((phase === 'down' || phase === 'up') && (button === 'left' || button === 'middle' || button === 'right') &&
          (clickCount === undefined || integer(clickCount, 1, 3))) {
        const mask = button === 'left' ? 1 : button === 'right' ? 2 : 4
        if (Boolean(buttons & mask) === (phase === 'down')) return { kind, phase, x, y, button, buttons, clickCount, modifiers }
      }
      break
    }
    case 'wheel': {
      const { deltaX, deltaY } = action
      if (only(action, 'kind', 'x', 'y', 'deltaX', 'deltaY', 'modifiers') && finite(x, 0, 0xffff) && finite(y, 0, 0xffff) &&
          finite(deltaX, -10_000, 10_000) && finite(deltaY, -10_000, 10_000) && integer(modifiers, 0, 15)) {
        return { kind, x, y, deltaX, deltaY, modifiers }
      }
      break
    }
    case 'key': {
      const typed = action.text
      if (only(action, 'kind', 'phase', 'key', 'code', 'keyCode', 'modifiers', 'repeat', 'text') &&
          (phase === 'down' || phase === 'up') && typeof key === 'string' && key.length > 0 && key.length <= 64 &&
          !/[\x00-\x1f\x7f]/u.test(key) && typeof code === 'string' && /^[A-Za-z0-9]{0,64}$/.test(code) &&
          integer(keyCode, 0, 255) && integer(modifiers, 0, 15) &&
          (repeat === undefined || (phase === 'down' && typeof repeat === 'boolean')) &&
          (typed === undefined || (phase === 'down' && text(typed, 64)))) {
        return { kind, phase, key, code, keyCode, modifiers, repeat, text: typed }
      }
      break
    }
    case 'text': {
      const { deleteBefore, text: value } = action
      if (!only(action, 'kind', 'text', 'deleteBefore')) break
      if (deleteBefore !== undefined && !integer(deleteBefore, 1, BROWSER_INPUT_MAX_DELETE_BEFORE)) break
      // 取消组字可以只退格，普通文本和剪贴板仍需非空。
      if (!text(value, BROWSER_INPUT_TEXT_MAX_BYTES) && !(value === '' && deleteBefore !== undefined)) break
      return deleteBefore === undefined ? { kind, text: value } : { kind, text: value, deleteBefore }
    }
    case 'clipboard-write':
      if (only(action, 'kind', 'text') && text(action.text, BROWSER_INPUT_TEXT_MAX_BYTES)) return { kind, text: action.text }
      break
    case 'copy':
      if (only(action, 'kind')) return { kind }
      break
    case 'resize': {
      const { width, height } = action
      if (only(action, 'kind', 'width', 'height') &&
          integer(width, BROWSER_VIEWPORT_MIN_WIDTH, BROWSER_VIEWPORT_MAX_WIDTH) &&
          integer(height, BROWSER_VIEWPORT_MIN_HEIGHT, BROWSER_VIEWPORT_MAX_HEIGHT)) {
        return { kind, width, height }
      }
      break
    }
  }
  return invalid()
}

/** 在租约队列出队后、发往 Selkies 前检查最新视口代际；不得按过去画面的尺寸对新视口重新映射。 */
export function assertBrowserControlPage(input: BrowserControlInput, page: BrowserPageView): void {
  if (input.pageEpoch !== page.epoch) throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
  const { action } = input
  if (action.kind === 'pointer' || action.kind === 'wheel') {
    const viewport = page.viewport
    if (!viewport || action.x >= viewport.width || action.y >= viewport.height) {
      throw new BrowserAccessError('BROWSER_PAGE_CHANGED')
    }
  }
}
