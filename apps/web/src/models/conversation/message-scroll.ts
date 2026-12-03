/** 视口纵向滚动度量，用于判定当前是否已处于底部边界。 */
export interface ViewportScrollMetrics {
  readonly scrollHeight: number
  readonly scrollTop: number
  readonly clientHeight: number
}

const DEFAULT_BOTTOM_TOLERANCE_PX = 1
const DOWNWARD_SCROLL_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' '])

/**
 * 判断待发送消息状态变更是否应触发当前会话时间线滚底。
 * 仅在收到新的提交对象且归属当前会话时返回 true，避免重渲染重复触发或跨会话串扰。
 */
export function shouldScrollToBottomForPendingInput(
  pendingInput: { readonly sessionId: string | null } | null,
  previousPendingInput: { readonly sessionId: string | null } | null,
  sessionId: string | null,
): boolean {
  if (!pendingInput || pendingInput === previousPendingInput) return false
  return pendingInput.sessionId === sessionId
}

/**
 * 判断视口是否已处于底部（包含短内容无滚动条及亚像素缩放误差）。
 * @param metrics 视口滚动度量
 * @param tolerance 允许的底部误差（像素），默认 1px
 */
export function isViewportAtBottom(
  metrics: ViewportScrollMetrics,
  tolerance: number = DEFAULT_BOTTOM_TOLERANCE_PX,
): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= tolerance
}

/**
 * 视口已触底且无向上滚动意图时恢复吸底跟随；
 * 避免底层滚动容器在触底向下/水平滚轮时无 scroll 事件却停留在脱离状态。
 */
export function shouldRestoreFollowBottomOnWheel(input: {
  readonly deltaY: number
  readonly atBottom: boolean
}): boolean {
  return input.atBottom && input.deltaY >= 0
}

/**
 * 视口已触底且按下向下导航键时维持吸底跟随；向上键仍正常脱离吸底。
 */
export function shouldRestoreFollowBottomOnKeyDown(input: {
  readonly key: string
  readonly atBottom: boolean
}): boolean {
  return input.atBottom && DOWNWARD_SCROLL_KEYS.has(input.key)
}
