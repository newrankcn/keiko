const EXPLICIT_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const NON_HTTP_SCHEME = /^(?:javascript|data|file|vbscript|about|chrome|edge|blob|mailto|tel|ftp):/i
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i

/** 前端画布本地缩放档位；不改变受管 Chrome 自身窗口尺寸。 */
export const BROWSER_ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

export type BrowserZoomLevel = (typeof BROWSER_ZOOM_LEVELS)[number]
export type BrowserZoomMode = 'fit' | BrowserZoomLevel

/** 浏览器外壳支持的可测试快捷键动作，避免拦截远端网页内常规编辑键。 */
export type BrowserShortcutAction =
  | 'back'
  | 'forward'
  | 'reload'
  | 'focus-address'
  | 'new-tab'
  | 'close-tab'
  | 'toggle-expand'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'

/** 标签提示默认只展示站点和非默认端口，空白页没有站点。 */
export function formatBrowserTabAddress(url: string, showFullUrl: boolean): string {
  if (url === 'about:blank' || !url) return ''
  if (showFullUrl) return url
  try { return new URL(url).host }
  catch { return '' }
}

/**
 * 规范化地址栏手工输入：
 * - 允许显式 http:// / https://；
 * - 省略协议时，回环地址默认补 http://，合法域名或 IPv4 默认补 https://；
 * - 拒绝非 HTTP(S) 协议、空白/控制字符、内嵌凭据、纯单词及超出 4096 字节的网址。
 */
export function parseBrowserAddress(value: string): { url: string } | { error: string } {
  const raw = value.trim()
  if (!raw) return { error: '请输入网址。' }
  if (/[\s\u0000-\u001f\u007f\\]/u.test(raw)) return { error: '网址无效。' }

  const hasHttpScheme = /^https?:\/\//i.test(raw)
  if (!hasHttpScheme && (EXPLICIT_SCHEME.test(raw) || NON_HTTP_SCHEME.test(raw))) {
    return { error: '仅支持 http:// 或 https:// 网址。' }
  }

  const candidate = hasHttpScheme
    ? raw
    : `${LOOPBACK_HOST.test(raw) ? 'http' : 'https'}://${raw}`

  try {
    const target = new URL(candidate)
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || !target.hostname) {
      return { error: '网址无效。' }
    }
    if (!hasHttpScheme && !isImplicitHostValid(target.hostname)) {
      return { error: '请输入有效网址，例如 example.com 或 https://example.com。' }
    }
    const encoder = new TextEncoder()
    if (target.username || target.password ||
      encoder.encode(raw).length > 4096 || encoder.encode(target.href).length > 4096) {
      return { error: '网址无效。' }
    }
    return { url: target.href }
  } catch {
    return { error: '网址无效。' }
  }
}

function isImplicitHostValid(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.startsWith('[')) return true
  if (!hostname.includes('.') || hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) {
    return false
  }
  return true
}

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

/** 将浏览器面板内的键盘事件映射为外壳快捷键，未命中返回 null 以继续透传给远端网页。 */
export function resolveBrowserShortcut(event: {
  key: string
  code: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}): BrowserShortcutAction | null {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.code === 'KeyL') {
    return 'focus-address'
  }
  if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'F5') {
    return 'reload'
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  switch (event.code) {
    case 'ArrowLeft': return 'back'
    case 'ArrowRight': return 'forward'
    case 'KeyR': return 'reload'
    case 'KeyL': return 'focus-address'
    case 'KeyT': return 'new-tab'
    case 'KeyW': return 'close-tab'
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
