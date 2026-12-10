import type { BrowserPageView } from '@keiko/protocol/gateway'

/** 网址浮层只能向打开时对应的共享网页和页面代际提交导航。 */
export interface BrowserAddressTarget {
  tabId: string
  pageEpoch: number
}

/** 活跃网页或页面代际变化会使未提交的网址失效。 */
export function isCurrentBrowserAddressTarget(
  target: BrowserAddressTarget | undefined,
  page: Pick<BrowserPageView, 'activeTabId' | 'epoch'> | undefined,
): target is BrowserAddressTarget {
  return target !== undefined && page?.activeTabId === target.tabId && page.epoch === target.pageEpoch
}

/** 标签提示默认只展示站点和非默认端口，空白页没有站点。 */
export function formatBrowserTabAddress(url: string, showFullUrl: boolean): string {
  if (url === 'about:blank' || !url) return ''
  if (showFullUrl) return url
  try { return new URL(url).host }
  catch { return '' }
}

/** 手工输入仅接受 HTTP(S) 地址，校验凭据、非法字符和 Gateway 的字节上限。 */
export function parseBrowserAddress(value: string): { url: string } | { error: string } {
  const url = value.trim()
  if (!/^https?:\/\//i.test(url)) return { error: '请输入以 http:// 或 https:// 开头的网址。' }
  try {
    const target = new URL(url)
    const encoder = new TextEncoder()
    if (target.username || target.password || /[\s\u0000-\u001f\u007f\\]/u.test(url) ||
      encoder.encode(url).length > 4096 || encoder.encode(target.href).length > 4096) {
      return { error: '网址无效。' }
    }
    return { url: target.href }
  } catch {
    return { error: '网址无效。' }
  }
}
