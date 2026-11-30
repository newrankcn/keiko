import { normalizeGatewayOrigin } from '@keiko/protocol/gateway'

/** 校验本地、桌面或显式信任的来源；额外来源须先经启动配置解析，不接受通配符。 */
export function isAllowedOrigin(origin?: string, allowedOrigins: readonly string[] = []): boolean {
  if (!origin) return true
  try {
    const url = new URL(origin)
    const normalized = normalizeGatewayOrigin(origin)
    return (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '[::1]' ||
      url.protocol === 'file:' ||
      url.protocol === 'app:' ||
      url.protocol === 'tauri:' ||
      url.protocol === 'vscode-webview:' ||
      (normalized !== undefined && allowedOrigins.includes(normalized))
    )
  } catch {
    return false
  }
}
