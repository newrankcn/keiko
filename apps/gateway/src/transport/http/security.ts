import type { FastifyRequest } from 'fastify'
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

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

/** 仅当 TCP 对端是回环地址且 Host 精确匹配本机监听端口时，返回直连来源。 */
export function localRequestOrigin(request: FastifyRequest, port: number): string | undefined {
  const remote = request.raw.socket.remoteAddress
  const host = request.headers.host
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '') && host) {
    try {
      const url = new URL(`http://${host}`)
      if (loopbackHosts.has(url.hostname) &&
          url.host === host.toLowerCase() && Number(url.port || 80) === port) return url.origin
    } catch { /* 非法 Host 与非本机请求使用同一错误，不返回原始请求字段。 */ }
  }
  return undefined
}

/** 直连仅允许当前端口的 HTTP 回环来源，反代或跨端口来源必须显式列入白名单。 */
export function requireStreamOrigin(request: FastifyRequest, allowedOrigins: readonly string[]): string {
  const origin = request.headers.origin
  const normalized = normalizeGatewayOrigin(origin)
  if (normalized && normalized === origin) {
    if (allowedOrigins.includes(normalized)) return normalized
    const url = new URL(normalized)
    if (url.protocol === 'http:' && loopbackHosts.has(url.hostname) &&
        Number(url.port || '80') === request.raw.socket.localPort) return normalized
  }
  throw Object.assign(new Error('FORBIDDEN_CORS'), { code: 'FORBIDDEN_CORS' })
}
