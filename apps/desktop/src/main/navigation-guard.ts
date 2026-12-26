/**
 * 校验主窗口目标地址是否属于当前已核验的本机回环 Gateway 同源地址。
 * 严禁主窗口跳转到外部网站、file:// 或其他回环端口。
 */
export function isAllowedGatewayNavigation(targetUrl: string, allowedGatewayOrigin: string | null): boolean {
  if (!allowedGatewayOrigin) return false
  try {
    const target = new URL(targetUrl)
    const allowed = new URL(allowedGatewayOrigin)
    if (target.protocol !== 'http:' || allowed.protocol !== 'http:') return false
    return target.origin === allowed.origin
  } catch {
    return false
  }
}

/**
 * 校验内置壳层页 URL 是否匹配预期文件地址（忽略 hash 与查询参数）。
 */
export function isAllowedShellNavigation(targetUrl: string, shellPageUrl: string): boolean {
  try {
    const target = new URL(targetUrl)
    const expected = new URL(shellPageUrl)
    return target.protocol === expected.protocol && target.origin === expected.origin && target.pathname === expected.pathname
  } catch {
    return false
  }
}

/**
 * 校验允许转交系统默认浏览器打开的外链协议；仅放行 http 与 https，拒绝 file/javascript/data 等。
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * 校验 IPC 请求发送方 Frame 是否来自可信的本机 Gateway 同源页面或内置壳层页。
 */
export function isAuthorizedIpcSender(
  senderUrl: string | undefined,
  allowedGatewayOrigin: string | null,
  shellPageUrl: string,
  options: { allowGateway: boolean; allowShell: boolean },
): boolean {
  if (!senderUrl) return false
  if (options.allowShell && isAllowedShellNavigation(senderUrl, shellPageUrl)) return true
  if (options.allowGateway && isAllowedGatewayNavigation(senderUrl, allowedGatewayOrigin)) return true
  return false
}
