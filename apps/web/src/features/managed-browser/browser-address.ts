/** 前端画布本地缩放档位；不改变受管 Chrome 自身窗口尺寸。 */
export const BROWSER_ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

export type BrowserZoomLevel = (typeof BROWSER_ZOOM_LEVELS)[number]
export type BrowserZoomMode = 'fit' | BrowserZoomLevel

/** 浏览器外壳支持的可测试快捷键动作，仅保留面板自身视图控制，避免拦截原生 Chrome 快捷键。 */
export type BrowserShortcutAction =
  | 'toggle-expand'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'

/** 按预设倍率档位递增或递减前端画布缩放；处于适应模式时以当前实际适配比例为起点。 */
export function stepBrowserZoom(
  current: BrowserZoomMode,
  direction: 'in' | 'out',
  fitScale?: number,
): BrowserZoomLevel {
  const base = current === 'fit'
    ? (fitScale !== undefined && Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1)
    : current
  const epsilon = 0.01
  if (direction === 'in') {
    for (const level of BROWSER_ZOOM_LEVELS) {
      if (level > base + epsilon) return level
    }
    return BROWSER_ZOOM_LEVELS[BROWSER_ZOOM_LEVELS.length - 1]!
  }
  for (let i = BROWSER_ZOOM_LEVELS.length - 1; i >= 0; i--) {
    const level = BROWSER_ZOOM_LEVELS[i]!
    if (level < base - epsilon) return level
  }
  return BROWSER_ZOOM_LEVELS[0]!
}

/** 格式化前端画布缩放展示文案。 */
export function formatBrowserZoomLabel(zoom: BrowserZoomMode): string {
  return zoom === 'fit' ? '适应' : `${Math.round(zoom * 100)}%`
}

/** 将浏览器面板内的键盘事件映射为外壳视图快捷键，未命中返回 null 以继续透传给远端原生 Chrome。 */
export function resolveBrowserShortcut(event: {
  key: string
  code: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}): BrowserShortcutAction | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  switch (event.code) {
    case 'KeyF': return 'toggle-expand'
    case 'Equal':
    case 'NumpadAdd': return 'zoom-in'
    case 'Minus':
    case 'NumpadSubtract': return 'zoom-out'
    case 'Digit0':
    case 'Numpad0': return 'zoom-reset'
    default:
      if (event.key === '+') return 'zoom-in'
      if (event.key === '-') return 'zoom-out'
      return null
  }
}
