import type { BrowserControlAction } from '@keiko/protocol/gateway'
import { browserKeyModifiers } from './browser-input.js'
import { browserPagePoint } from './useBrowserCanvas.js'
import type { PaintedBrowserViewport } from './useBrowserVideo.js'

const HOVER_INTERVAL_MS = 33
const DRAG_INTERVAL_MS = 8
const MAX_PENDING_MOVES = 4
const RETRY_INTERVAL_MS = 16
const RELEASE_TIMEOUT_MS = 500

type PointerAction = Extract<BrowserControlAction, { kind: 'pointer' }>
type Point = Pick<PointerAction, 'x' | 'y' | 'modifiers'>
type Rect = Parameters<typeof browserPagePoint>[0]

/** 一次已投递的按下只绑定一个指针和页面；等待松键重试时不再接受新笔画。 */
interface Press {
  readonly pointerId: number
  readonly pageEpoch: number
  readonly button: NonNullable<PointerAction['button']>
  readonly mask: number
  readonly clicks: number
  last: Point
  release?: { action: PointerAction; deadline: number }
}

/** 超出小批次容量时保留首尾，优先移除接近相邻点中点的样本，避免抹掉拐角或折返。 */
function appendMove(pending: PointerAction[], move: PointerAction) {
  pending.push(move)
  if (pending.length <= MAX_PENDING_MOVES) return
  let remove = 1
  let least = Infinity
  for (let i = 1; i < pending.length - 1; i++) {
    const a = pending[i - 1]!
    const b = pending[i]!
    const c = pending[i + 1]!
    const cost = (2 * b.x - a.x - c.x) ** 2 + (2 * b.y - a.y - c.y) ** 2
    if (cost < least) { least = cost; remove = i }
  }
  pending.splice(remove, 1)
}

/**
 * 悬停仅保留最新位置；按住时按时间顺序发送真实采样点。短时背压只重试未发送的部分，
 * 松键不得越过待发移动；失去接管或切页时由 reset 丢弃旧连接的全部状态。
 */
export function createBrowserPointerInput(
  send: (action: PointerAction, pageEpoch: number) => boolean,
  setActive: (active: boolean) => void,
  reportError: (message: string) => void,
) {
  let press: Press | undefined
  let lastClick: { time: number; x: number; y: number; button: number; clicks: number } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let nextSendAt = 0
  const pending: PointerAction[] = []

  const clearPending = () => {
    clearTimeout(timer)
    timer = undefined
    pending.length = 0
    nextSendAt = 0
  }
  const reset = () => {
    clearPending()
    lastClick = undefined
    if (press) setActive(false)
    press = undefined
  }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (!press) return
    const { pageEpoch, release } = press
    while (pending.length && send(pending[0]!, pageEpoch)) pending.shift()
    if (pending.length || (release && !send(release.action, pageEpoch))) {
      if (release && performance.now() >= release.deadline) {
        reset()
        reportError('鼠标松开未能发送，请重新接管浏览器。')
        return
      }
      timer = setTimeout(flush, RETRY_INTERVAL_MS)
      return
    }
    nextSendAt = performance.now() + DRAG_INTERVAL_MS
    if (release) {
      press = undefined
      setActive(false)
    }
  }
  const append = (point: Point, buttons: number) => {
    if (!press || (point.x === press.last.x && point.y === press.last.y && point.modifiers === press.last.modifiers)) return
    press.last = point
    appendMove(pending, { kind: 'pointer', phase: 'move', ...point, buttons: (buttons & 7) | press.mask })
  }
  // cancel、失焦、丢失捕获时事件坐标可能是 (0, 0)，只在最后一个有效位置松键。
  const finish = (pointerId?: number, point?: Point, buttons = 0) => {
    if (!press || press.release || (pointerId !== undefined && press.pointerId !== pointerId)) return
    if (point) append(point, buttons)
    press.release = {
      action: { kind: 'pointer', phase: 'up', ...press.last, button: press.button, clickCount: press.clicks, buttons: buttons & 7 & ~press.mask },
      deadline: performance.now() + RELEASE_TIMEOUT_MS,
    }
    flush()
  }

  return {
    reset,
    finish,
    down(event: PointerEvent, point: Point, pageEpoch: number) {
      if (press) return false
      const button = event.button === 0 ? 'left' : event.button === 1 ? 'middle' : event.button === 2 ? 'right' : undefined
      if (!button) return false
      clearPending()
      const mask = button === 'left' ? 1 : button === 'right' ? 2 : 4
      const clicks = lastClick && event.timeStamp - lastClick.time < 420 && lastClick.button === event.button &&
        Math.hypot(lastClick.x - event.clientX, lastClick.y - event.clientY) < 5 ? lastClick.clicks % 3 + 1 : 1
      if (!send({ kind: 'pointer', phase: 'down', ...point, button, clickCount: clicks, buttons: (event.buttons & 7) | mask }, pageEpoch)) {
        reportError('鼠标按下未能发送，请稍后重试。')
        return false
      }
      press = { pointerId: event.pointerId, button, mask, clicks, last: point, pageEpoch }
      lastClick = { time: event.timeStamp, x: event.clientX, y: event.clientY, button: event.button, clicks }
      setActive(true)
      return true
    },
    move(event: PointerEvent, rect: Rect, viewport: PaintedBrowserViewport) {
      const { pointerId, buttons } = event
      const point = browserPagePoint(rect, viewport, event.clientX, event.clientY)
      if (!point) return
      const current = { ...point, modifiers: browserKeyModifiers(event) }
      if (!press) {
        // 在画布外按下、按下投递失败或切页后，不凭一次带按钮的移动重建拖动。
        if (buttons) return
        const hover = () => {
          timer = undefined
          nextSendAt = performance.now() + HOVER_INTERVAL_MS
          send({ kind: 'pointer', phase: 'move', ...current, buttons: 0 }, viewport.pageEpoch)
        }
        clearTimeout(timer)
        const delay = nextSendAt - performance.now()
        if (delay > 0) timer = setTimeout(hover, Math.ceil(delay))
        else hover()
        return
      }
      if (press.pointerId !== pointerId || press.release || press.pageEpoch !== viewport.pageEpoch) return
      if (!(buttons & press.mask)) return finish(pointerId, current, buttons)
      for (const sample of event.getCoalescedEvents?.() ?? []) {
        if (sample.pointerId !== pointerId) continue
        const xy = browserPagePoint(rect, viewport, sample.clientX, sample.clientY)
        if (xy) append({ ...xy, modifiers: browserKeyModifiers(sample) }, buttons)
      }
      append(current, buttons)
      if (timer !== undefined || !pending.length) return
      const delay = nextSendAt - performance.now()
      if (delay > 0) timer = setTimeout(flush, Math.ceil(delay))
      else flush()
    },
  }
}
