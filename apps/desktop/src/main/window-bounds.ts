/** 窗口矩形区域定义（与 Electron Rectangle 兼容，无 Electron 运行时依赖便于单测）。 */
export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

/** 显示器可用工作区定义。 */
export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export const MIN_WINDOW_WIDTH = 960
export const MIN_WINDOW_HEIGHT = 640
export const DEFAULT_WINDOW_WIDTH = 1280
export const DEFAULT_WINDOW_HEIGHT = 820

/**
 * 校准持久化窗口位置：
 * - 尺寸限制在合理最小值与屏幕可见尺寸之间；
 * - 多屏热插拔导致坐标脱离全部显示器时，自动回落到主屏居中区域，防止窗口“丢失”在屏幕外。
 */
export function clampWindowBounds(
  saved: Partial<WindowBounds> | undefined,
  displays: readonly DisplayWorkArea[],
  primaryDisplay: DisplayWorkArea = { x: 0, y: 0, width: 1440, height: 900 },
): WindowBounds {
  const safeDisplays = displays.length > 0 ? displays : [primaryDisplay]
  const rawWidth = typeof saved?.width === 'number' && Number.isFinite(saved.width) ? Math.round(saved.width) : DEFAULT_WINDOW_WIDTH
  const rawHeight = typeof saved?.height === 'number' && Number.isFinite(saved.height) ? Math.round(saved.height) : DEFAULT_WINDOW_HEIGHT

  const hasCoords = typeof saved?.x === 'number' && Number.isFinite(saved.x) && typeof saved?.y === 'number' && Number.isFinite(saved.y)
  const targetDisplay = hasCoords
    ? safeDisplays.find((area) => hasSufficientOverlap({ x: saved.x!, y: saved.y!, width: rawWidth, height: rawHeight }, area)) ?? primaryDisplay
    : primaryDisplay

  const maxWidth = Math.max(MIN_WINDOW_WIDTH, targetDisplay.width)
  const maxHeight = Math.max(MIN_WINDOW_HEIGHT, targetDisplay.height)
  const width = Math.min(Math.max(rawWidth, MIN_WINDOW_WIDTH), maxWidth)
  const height = Math.min(Math.max(rawHeight, MIN_WINDOW_HEIGHT), maxHeight)

  if (!hasCoords || !safeDisplays.some((area) => hasSufficientOverlap({ x: saved.x!, y: saved.y!, width, height }, area))) {
    return {
      x: Math.round(targetDisplay.x + Math.max(0, (targetDisplay.width - width) / 2)),
      y: Math.round(targetDisplay.y + Math.max(0, (targetDisplay.height - height) / 2)),
      width,
      height,
      maximized: saved?.maximized === true,
    }
  }

  const x = Math.min(Math.max(Math.round(saved.x!), targetDisplay.x - Math.floor(width / 2)), targetDisplay.x + targetDisplay.width - 120)
  const y = Math.min(Math.max(Math.round(saved.y!), targetDisplay.y), targetDisplay.y + targetDisplay.height - 80)
  return {
    x,
    y,
    width,
    height,
    maximized: saved?.maximized === true,
  }
}

function hasSufficientOverlap(windowRect: Required<Pick<WindowBounds, 'x' | 'y' | 'width' | 'height'>>, area: DisplayWorkArea): boolean {
  const overlapX = Math.min(windowRect.x + windowRect.width, area.x + area.width) - Math.max(windowRect.x, area.x)
  const overlapY = Math.min(windowRect.y + windowRect.height, area.y + area.height) - Math.max(windowRect.y, area.y)
  return overlapX >= 120 && overlapY >= 80
}
