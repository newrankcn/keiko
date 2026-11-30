/** 左侧边栏默认宽度（px）。 */
export const LEFT_SIDEBAR_DEFAULT_WIDTH = 260
/** 左侧边栏最小可用宽度（px），保证底栏操作按钮与单行标题不拥挤错位。 */
export const LEFT_SIDEBAR_MIN_PANEL_WIDTH = 200
/** 左侧边栏最大允许宽度（px）。 */
export const LEFT_SIDEBAR_MAX_PANEL_WIDTH = 480

/** 右侧边栏默认宽度（px）。 */
export const RIGHT_SIDEBAR_DEFAULT_WIDTH = 560
/** 右侧边栏最小可用宽度（px）。 */
export const RIGHT_SIDEBAR_MIN_PANEL_WIDTH = 320

/** 宽屏布局下为主对话区保留的最小宽度（px）。 */
export const MAIN_PANE_MIN_WIDTH = 360

/** 键盘方向键微调侧栏宽度的步长（px）。 */
export const SIDEBAR_RESIZE_STEP = 32

/** 校验并规范化持久化存储中的左侧栏宽度；非法值返回 undefined 以回退默认值。 */
export function normalizeLeftSidebarWidth(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clampWidth(Math.round(value), LEFT_SIDEBAR_MIN_PANEL_WIDTH, LEFT_SIDEBAR_MAX_PANEL_WIDTH)
}

/**
 * 结合当前视口与右侧栏展开状态，计算左右侧栏的实时上限及实际渲染宽度。
 * 宽屏双侧栏同时展开时，优先保证主对话区至少保有 MAIN_PANE_MIN_WIDTH，并给右侧栏留出最小宽度。
 */
export function resolveSidebarLayoutWidths(input: {
  windowWidth: number
  isWide: boolean
  rightOpen: boolean
  leftWidth: number
  rightWidth: number
}): {
  leftMin: number
  leftMax: number
  visibleLeftWidth: number
  rightMin: number
  rightMax: number
  visibleRightWidth: number
} {
  const leftBudget = input.isWide && input.rightOpen
    ? input.windowWidth - MAIN_PANE_MIN_WIDTH - RIGHT_SIDEBAR_MIN_PANEL_WIDTH
    : input.windowWidth - MAIN_PANE_MIN_WIDTH
  const leftMax = Math.max(
    LEFT_SIDEBAR_MIN_PANEL_WIDTH,
    Math.min(LEFT_SIDEBAR_MAX_PANEL_WIDTH, Math.floor(input.windowWidth * 0.4), leftBudget),
  )
  const visibleLeftWidth = clampWidth(
    Math.round(input.leftWidth),
    LEFT_SIDEBAR_MIN_PANEL_WIDTH,
    leftMax,
  )

  const rightBudget = input.windowWidth - MAIN_PANE_MIN_WIDTH - visibleLeftWidth
  const rightMax = Math.max(
    RIGHT_SIDEBAR_MIN_PANEL_WIDTH,
    Math.min(Math.floor(input.windowWidth * 0.6), rightBudget),
  )
  const visibleRightWidth = clampWidth(
    Math.round(input.rightWidth),
    RIGHT_SIDEBAR_MIN_PANEL_WIDTH,
    rightMax,
  )

  return {
    leftMin: LEFT_SIDEBAR_MIN_PANEL_WIDTH,
    leftMax,
    visibleLeftWidth,
    rightMin: RIGHT_SIDEBAR_MIN_PANEL_WIDTH,
    rightMax,
    visibleRightWidth,
  }
}

function clampWidth(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
