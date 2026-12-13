import type { BrowserControlAction, BrowserEnvironmentDiagnostics } from '@keiko/protocol/gateway'

const WHEEL_FLUSH_INTERVAL_MS = 16
const POINTER_HOVER_INTERVAL_MS = 33
const POINTER_DRAG_INTERVAL_MS = 16
const WHEEL_LINE_PIXELS = 40
const WHEEL_DELTA_LIMIT = 10_000
const IME_ENTER_GUARD_MS = 80

const MAC_TO_CTRL_SHORTCUT_CODES = new Set(['KeyA', 'KeyC', 'KeyX', 'KeyZ', 'KeyY', 'KeyF'])

/** 合并后的单批滚轮输入，坐标取本批最新位置，位移为累加值。 */
export interface CoalescedWheelInput {
  readonly x: number
  readonly y: number
  readonly deltaX: number
  readonly deltaY: number
  readonly modifiers: number
  readonly pageEpoch: number
}

/** 限频后的指针移动输入。 */
export interface ThrottledPointerMove {
  readonly action: Extract<BrowserControlAction, { kind: 'pointer' }> & { readonly phase: 'move' }
  readonly pageEpoch: number
}

export interface RemoteKeyboardEventLike {
  readonly key: string
  readonly code: string
  readonly keyCode: number
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly repeat?: boolean
  readonly isComposing?: boolean
}

export type RemoteKeyboardResolution =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'blur' }
  | { readonly kind: 'copy' }
  | { readonly kind: 'key'; readonly action: Extract<BrowserControlAction, { kind: 'key' }> }

interface TimingHooks {
  readonly now?: () => number
  readonly schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  readonly cancel?: (handle: ReturnType<typeof setTimeout>) => void
}

function clampWheelDelta(value: number): number {
  return Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, value))
}

/** 计算符合协议位掩码的修饰键数值（Alt=1, Ctrl=2, Meta=4, Shift=8）。 */
export function browserKeyModifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}

/** 检测当前浏览器客户端是否运行在 macOS（无 DOM 环境下安全返回 false）。 */
export function isMacBrowserClient(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? navigator.userAgent
  return /mac/i.test(platform)
}

/** 将 DOM WheelEvent 的像素/行/页增量统一换算为远端 CSS 像素增量。 */
export function scaleWheelDelta(delta: number, deltaMode: number, viewportHeight: number): number {
  const factor = deltaMode === 1 ? WHEEL_LINE_PIXELS : deltaMode === 2 ? viewportHeight : 1
  return clampWheelDelta(delta * factor)
}

/**
 * 前端滚轮累加合并器：
 * - 首帧立即发送（零起手延迟），16ms 窗口内的高频触控板事件自动累加后统一刷出；
 * - 修饰键或 pageEpoch 变化时先立即刷出上一批，保证缩放/切页边界严格隔离。
 */
export function createWheelCoalescer(
  onFlush: (input: CoalescedWheelInput) => void,
  hooks: TimingHooks = {},
) {
  const now = hooks.now ?? (() => performance.now())
  const schedule = hooks.schedule ?? ((cb, delay) => setTimeout(cb, delay))
  const cancel = hooks.cancel ?? (handle => clearTimeout(handle))
  let pending: CoalescedWheelInput | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastSentAt = -Infinity

  const clearTimer = () => {
    if (timer !== undefined) {
      cancel(timer)
      timer = undefined
    }
  }

  const flush = () => {
    clearTimer()
    const current = pending
    pending = undefined
    if (!current || (current.deltaX === 0 && current.deltaY === 0)) return
    lastSentAt = now()
    onFlush(current)
  }

  return {
    push(input: CoalescedWheelInput) {
      if (input.deltaX === 0 && input.deltaY === 0) return
      const currentTime = now()
      if (pending && (pending.modifiers !== input.modifiers || pending.pageEpoch !== input.pageEpoch)) {
        flush()
      }
      if (!pending && currentTime - lastSentAt >= WHEEL_FLUSH_INTERVAL_MS) {
        lastSentAt = currentTime
        onFlush({
          ...input,
          deltaX: clampWheelDelta(input.deltaX),
          deltaY: clampWheelDelta(input.deltaY),
        })
        return
      }
      pending = pending
        ? {
            x: input.x,
            y: input.y,
            modifiers: input.modifiers,
            pageEpoch: input.pageEpoch,
            deltaX: clampWheelDelta(pending.deltaX + input.deltaX),
            deltaY: clampWheelDelta(pending.deltaY + input.deltaY),
          }
        : {
            ...input,
            deltaX: clampWheelDelta(input.deltaX),
            deltaY: clampWheelDelta(input.deltaY),
          }
      if (timer === undefined) {
        const wait = Math.max(1, Math.ceil(lastSentAt + WHEEL_FLUSH_INTERVAL_MS - currentTime))
        timer = schedule(flush, wait)
      }
    },
    flush,
    cancel() {
      clearTimer()
      pending = undefined
    },
  }
}

/**
 * 前端指针移动节拍器：
 * - 首动即时发，后续按分级窗口覆盖保留最新坐标（悬停 33ms / 拖拽 16ms），兼顾滑块精度与公网带宽；
 * - 按下/松开或切页时调用 cancel() 立刻清空待发移动。
 */
export function createPointerMoveThrottler(
  onFlush: (input: ThrottledPointerMove) => void,
  hooks: TimingHooks = {},
) {
  const now = hooks.now ?? (() => performance.now())
  const schedule = hooks.schedule ?? ((cb, delay) => setTimeout(cb, delay))
  const cancel = hooks.cancel ?? (handle => clearTimeout(handle))
  let pending: ThrottledPointerMove | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastSentAt = -Infinity

  const intervalFor = (input: ThrottledPointerMove) =>
    input.action.buttons !== 0 ? POINTER_DRAG_INTERVAL_MS : POINTER_HOVER_INTERVAL_MS

  const clearTimer = () => {
    if (timer !== undefined) {
      cancel(timer)
      timer = undefined
    }
  }

  const flush = () => {
    clearTimer()
    const current = pending
    pending = undefined
    if (!current) return
    lastSentAt = now()
    onFlush(current)
  }

  return {
    push(input: ThrottledPointerMove) {
      const currentTime = now()
      const interval = intervalFor(input)
      if (!pending && currentTime - lastSentAt >= interval) {
        lastSentAt = currentTime
        onFlush(input)
        return
      }
      pending = input
      if (timer === undefined) {
        const wait = Math.max(1, Math.ceil(lastSentAt + interval - currentTime))
        timer = schedule(flush, wait)
      }
    },
    cancel() {
      clearTimer()
      pending = undefined
    },
  }
}

/**
 * 归一化发往远端浏览器的键盘事件：
 * - 过滤输入法组合态及 compositionend 后短窗尾随回车误触；
 * - 识别复制快捷键（Mac Cmd+C / 非 Mac Ctrl+C）转为 copy 动作；
 * - macOS 访问 Linux/Windows 容器时自动将 Cmd+A/X/Z/Y/F 映射为 Ctrl；
 * - 为纯 Enter 自动补齐 text: '\r'，修复表单提交与多行编辑换行。
 */
export function resolveRemoteKeyboardAction(
  event: RemoteKeyboardEventLike,
  options: {
    readonly phase: 'down' | 'up'
    readonly composing: boolean
    readonly clientIsMac: boolean
    readonly remotePlatform?: BrowserEnvironmentDiagnostics['platform']
    readonly sinceCompositionEndMs?: number
  },
): RemoteKeyboardResolution {
  if (options.composing || event.isComposing || event.key === 'Process' || event.key === 'Dead' || event.keyCode === 229) {
    return { kind: 'ignore' }
  }
  if (options.phase === 'down' && event.key === 'Enter' &&
      options.sinceCompositionEndMs !== undefined && options.sinceCompositionEndMs >= 0 && options.sinceCompositionEndMs < IME_ENTER_GUARD_MS) {
    return { kind: 'ignore' }
  }
  if ((event.metaKey || event.ctrlKey) && event.code === 'KeyV') {
    return { kind: 'ignore' }
  }
  if (event.shiftKey && event.key === 'Escape') {
    return { kind: 'blur' }
  }

  const isLocalCopy = options.clientIsMac
    ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === 'KeyC'
    : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.code === 'KeyC'
  if (isLocalCopy) {
    return options.phase === 'down' ? { kind: 'copy' } : { kind: 'ignore' }
  }

  let modifierBits = browserKeyModifiers(event)
  if (options.clientIsMac && options.remotePlatform && options.remotePlatform !== 'darwin' &&
      (modifierBits & 4) !== 0 && (modifierBits & 2) === 0 && MAC_TO_CTRL_SHORTCUT_CODES.has(event.code)) {
    modifierBits = (modifierBits & ~4) | 2
  }

  const text = options.phase === 'down' && !(modifierBits & 7)
    ? event.key === 'Enter'
      ? '\r'
      : Array.from(event.key).length === 1
        ? event.key
        : undefined
    : undefined

  return {
    kind: 'key',
    action: {
      kind: 'key',
      phase: options.phase,
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      modifiers: modifierBits,
      ...(options.phase === 'down' ? { repeat: Boolean(event.repeat), text } : {}),
    },
  }
}
