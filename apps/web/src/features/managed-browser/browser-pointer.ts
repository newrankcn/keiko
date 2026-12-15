import type { BrowserControlAction } from '@keiko/protocol/gateway'
import { browserKeyModifiers } from './browser-input.js'
import { browserPagePoint } from './useBrowserCanvas.js'
import type { PaintedBrowserViewport } from './useBrowserVideo.js'

const HOVER_INTERVAL_MS = 33
const DRAG_INTERVAL_MS = 4
const MAX_PENDING_MOVES = 8
const MAX_STRAIGHT_SPAN_PX = 4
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
  rawPending?: boolean
  detach?: () => void
  release?: { action: PointerAction; deadline: number }
}

/** 同批密集直线只传真实端点；跨按键变化、转弯、折返或较长距离仍逐点保留。 */
function appendMove(pending: PointerAction[], move: PointerAction) {
  const a = pending.at(-2)
  const b = pending.at(-1)
  if (a && b && a.buttons === b.buttons && b.buttons === move.buttons &&
      a.modifiers === b.modifiers && b.modifiers === move.modifiers) {
    const dx = move.x - a.x
    const dy = move.y - a.y
    const bx = b.x - a.x
    const by = b.y - a.y
    // 共线且中间点在两端之间，避免压掉沿同一轴折返的笔迹。
    if (dx * dx + dy * dy <= MAX_STRAIGHT_SPAN_PX ** 2 && dx * by === dy * bx &&
        bx * (dx - bx) + by * (dy - by) > 0) {
      pending[pending.length - 1] = move
      return
    }
  }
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
    press?.detach?.()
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
  // cancel、失焦或离开窗口时事件坐标可能是 (0, 0)，只在最后一个有效位置松键。
  const finish = (pointerId?: number, point?: Point, buttons = 0) => {
    if (!press || press.release || (pointerId !== undefined && press.pointerId !== pointerId)) return
    press.detach?.()
    press.detach = undefined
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
    /** 只在本笔期间跟踪同一指针。原生捕获失败或被收回时，窗口捕获阶段仍能收到移动和松键。 */
    capture(node: HTMLCanvasElement, readRect: () => Rect, viewport: PaintedBrowserViewport) {
      if (!press || press.release || press.detach || press.pageEpoch !== viewport.pageEpoch) return
      const { pointerId } = press
      const listeners = new AbortController()
      const options = { capture: true, signal: listeners.signal }
      const move = (event: PointerEvent) => {
        if (event.pointerId === pointerId) this.move(event, readRect(), viewport)
      }
      // 支持 raw 的浏览器会先发原始更新，再发同一段轨迹的 pointermove。
      window.addEventListener('pointerrawupdate', move as EventListener, options)
      window.addEventListener('pointermove', move, options)
      window.addEventListener('pointerup', event => {
        if (event.pointerId !== pointerId) return
        const point = browserPagePoint(readRect(), viewport, event.clientX, event.clientY)
        finish(pointerId, point && { ...point, modifiers: browserKeyModifiers(event) }, event.buttons)
      }, options)
      window.addEventListener('pointercancel', event => finish(event.pointerId), options)
      window.addEventListener('pointerout', event => {
        if (event.pointerId === pointerId && !event.relatedTarget && !node.hasPointerCapture?.(pointerId)) finish(pointerId)
      }, options)
      press.detach = () => {
        listeners.abort()
        try {
          if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId)
        } catch { /* 本地指针可能已失效，不阻断远端松键。 */ }
      }
      try { node.setPointerCapture(pointerId) } catch { /* 保留窗口监听，不能把捕获失败误判为松键。 */ }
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
      if (event.type === 'pointerrawupdate') {
        if (!(buttons & press.mask)) return
        press.rawPending = true
      } else {
        if (!(buttons & press.mask)) return finish(pointerId, undefined, buttons)
        if (press.rawPending) {
          press.rawPending = false
          return
        }
      }
      // 原始更新和普通移动均可能合并多点；合并列表与父事件只消费一份，避免回描。
      const samples = event.getCoalescedEvents?.()
      if (samples?.length) {
        for (const sample of samples) {
          if (sample.pointerId !== pointerId) continue
          const xy = browserPagePoint(rect, viewport, sample.clientX, sample.clientY)
          if (xy) append({ ...xy, modifiers: browserKeyModifiers(sample) }, buttons)
        }
      } else append(current, buttons)
      if (timer !== undefined || !pending.length) return
      const delay = nextSendAt - performance.now()
      if (delay > 0) timer = setTimeout(flush, Math.ceil(delay))
      else flush()
    },
  }
}
