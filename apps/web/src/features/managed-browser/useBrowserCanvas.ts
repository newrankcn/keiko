import { normalizeBrowserViewport, type BrowserCursorImage, type BrowserViewport } from '@keiko/protocol/gateway'

/** 浏览器面板运行态单行控制栏固定高度（36px），用于在未启动时估算舞台高度。 */
export const BROWSER_PANEL_CHROME_HEIGHT = 36

/**
 * 将 Selkies 原生 Wayland 光标位图格式化为前端 Canvas 可用的 CSS `cursor` 值。
 * 未收到光标时回退 `default`；`handle === 0` 或空位图映射为 `none`。
 */
export function formatBrowserCursorCss(cursor: BrowserCursorImage | null | undefined): string {
  if (!cursor) return 'default'
  if (cursor.handle === 0 || !cursor.pngBase64 || cursor.width <= 0 || cursor.height <= 0) return 'none'
  return `url("data:image/png;base64,${cursor.pngBase64}") ${cursor.hotX} ${cursor.hotY}, auto`
}

/** 舞台尺寸变化达到该像素阈值后才发起远端视口同步，避免微抖动触发冗余重绘。 */
export const BROWSER_RESIZE_MIN_DELTA = 4

/** 将视图坐标映射到已绘制画面的 CSS viewport，拖到边界外时保留合法的末端坐标。 */
export function browserPagePoint(
  rect: { left: number; top: number; width: number; height: number },
  viewport: Pick<BrowserViewport, 'width' | 'height'>,
  clientX: number,
  clientY: number,
): { x: number; y: number } | undefined {
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    x: Math.min(viewport.width - 1, Math.max(0, (clientX - rect.left) * viewport.width / rect.width)),
    y: Math.min(viewport.height - 1, Math.max(0, (clientY - rect.top) * viewport.height / rect.height)),
  }
}

/**
 * 计算与当前舞台匹配的规范化远端视口；舞台尚未布局完成或变化小于抖动阈值时返回 null。
 */
export function resolveAdaptiveBrowserViewport(
  stageSize: { readonly width: number; readonly height: number },
  currentViewport: BrowserViewport | null | undefined,
  minDelta = BROWSER_RESIZE_MIN_DELTA,
): BrowserViewport | null {
  const normalized = normalizeBrowserViewport(stageSize)
  if (!normalized) return null
  if (
    currentViewport
    && Math.abs(normalized.width - currentViewport.width) < minDelta
    && Math.abs(normalized.height - currentViewport.height) < minDelta
  ) {
    return null
  }
  return normalized
}

/** 根据启动前浏览器面板整体尺寸估算初始舞台视口（扣除顶栏高度并按协议边界规范化）。 */
export function measureInitialBrowserViewport(
  panelRect: { readonly width: number; readonly height: number } | null | undefined,
  chromeHeight = BROWSER_PANEL_CHROME_HEIGHT,
): BrowserViewport | null {
  if (!panelRect || panelRect.width <= 0 || panelRect.height <= chromeHeight) return null
  return normalizeBrowserViewport({
    width: panelRect.width,
    height: panelRect.height - chromeHeight,
  })
}
