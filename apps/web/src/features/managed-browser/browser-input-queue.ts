import type { BrowserFrameConnection } from '@keiko/gateway-client'
import type { BrowserControlInput } from '@keiko/protocol/gateway'

const RETRY_MS = 8
const MAX_WAIT_MS = 160
const MAX_PENDING = 16

/** 只合并相邻同类输入，不跨过按键、松键和修饰键变化。拖动积压时保留起始轨迹和末点。 */
function mergeTail(pending: BrowserControlInput[], next: BrowserControlInput): boolean {
  const previous = pending.at(-1)?.action
  const action = next.action
  if (previous?.kind === 'wheel' && action.kind === 'wheel' && previous.modifiers === action.modifiers) {
    const deltaX = previous.deltaX + action.deltaX
    const deltaY = previous.deltaY + action.deltaY
    if (Math.abs(deltaX) > 4096 || Math.abs(deltaY) > 4096) return false
    pending[pending.length - 1] = { ...next, action: { ...action, deltaX, deltaY } }
    return true
  }
  if (previous?.kind === 'pointer' && previous.phase === 'move' && action.kind === 'pointer' &&
      action.phase === 'move' && previous.modifiers === action.modifiers && previous.buttons === action.buttons &&
      (action.buttons === 0 || pending.length >= MAX_PENDING / 2)) {
    pending[pending.length - 1] = next
    return true
  }
  return false
}

/**
 * 每条连接一个短队列。true 表示已交给 WebSocket 或本队列；只重试尚未进入 WebSocket 的输入。
 * 超时或溢出后整批终止并断开，以便服务端释放可能已按下的键，不能跨连接补发。
 */
export function createBrowserInputQueue(
  frames: Pick<BrowserFrameConnection, 'open' | 'inputBackpressured' | 'send' | 'close'>,
  isCurrent: (pageEpoch: number) => boolean,
  onFailure: () => void,
) {
  const pending: BrowserControlInput[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let deadline = 0
  let failed = false

  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
    pending.length = 0
  }
  const fail = () => {
    failed = true
    cancel()
    onFailure()
    frames.close()
    return false
  }
  const flush = (): void => {
    timer = undefined
    while (pending.length) {
      const input = pending[0]!
      if (!frames.open || !isCurrent(input.pageEpoch)) return cancel()
      if (performance.now() >= deadline) { fail(); return }
      if (frames.inputBackpressured) {
        timer = setTimeout(flush, RETRY_MS)
        return
      }
      if (!frames.send(input)) { fail(); return }
      pending.shift()
    }
  }
  return {
    cancel,
    send(input: BrowserControlInput): boolean {
      if (failed || !frames.open || !isCurrent(input.pageEpoch)) return false
      if (pending.length && pending[0]!.pageEpoch !== input.pageEpoch) cancel()
      if (!pending.length) {
        if (!frames.inputBackpressured) return frames.send(input) || fail()
        deadline = performance.now() + MAX_WAIT_MS
        timer = setTimeout(flush, RETRY_MS)
      } else {
        if (performance.now() >= deadline) return fail()
        if (mergeTail(pending, input)) return true
        if (pending.length >= MAX_PENDING) return fail()
      }
      pending.push(input)
      return true
    },
  }
}
