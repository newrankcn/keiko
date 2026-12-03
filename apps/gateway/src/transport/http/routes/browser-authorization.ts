import crypto from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type {
  GatewayBrowserAuthorization,
  GatewayBrowserCredential,
  GatewayStatusResponse,
  RedeemGatewayBrowserAuthorizationInput,
} from '@keiko/protocol/gateway'

/** 只接受直连本机及实际监听端口，防止远程来源、代理和 DNS 重绑定取得自动连接凭据。 */
function localRequestOrigin(request: FastifyRequest, port: number): string {
  const remote = request.raw.socket.remoteAddress
  const host = request.headers.host
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '') && host) {
    try {
      const url = new URL(`http://${host}`)
      if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
          url.host === host.toLowerCase() && Number(url.port || 80) === port) return url.origin
    } catch { /* 非法 Host 与非本机请求使用同一错误，不返回原始请求字段。 */ }
  }
  throw Object.assign(new Error('浏览器自动连接仅允许本机同源请求。'), { code: 'FORBIDDEN_CORS' })
}

/**
 * 本机桌面先通过 Bearer 创建短时授权码，浏览器再以严格同源请求单次兑换。
 * 授权码仅在当前 HTTP 实例的有界内存中保存；关闭或重启后全部失效，不落盘、不使用 Cookie。
 */
export function registerBrowserAuthorizationRoutes(
  app: FastifyInstance,
  getGatewayStatus: () => GatewayStatusResponse,
  token: string,
): void {
  const authorizations = new Map<string, { origin: string; expiresAt: number }>()
  app.addHook('onClose', async () => { authorizations.clear() })

  app.post('/v1/gateway/browser-authorizations', { config: { authenticatedOnly: true } }, async (request, reply): Promise<GatewayBrowserAuthorization> => {
    reply.header('Cache-Control', 'no-store')
    if (request.authPrincipal && request.authPrincipal.kind !== 'gateway-token') {
      throw Object.assign(new Error('浏览器自动连接授权码仅限本机桌面凭据创建。'), { code: 'PERMISSION_DENIED' })
    }
    const status = getGatewayStatus()
    const origin = localRequestOrigin(request, status.port)
    if (request.headers.origin && request.headers.origin !== origin) {
      throw Object.assign(new Error('浏览器自动连接来源不匹配。'), { code: 'FORBIDDEN_CORS' })
    }
    const now = Date.now()
    for (const [code, authorization] of authorizations) {
      if (authorization.expiresAt <= now) authorizations.delete(code)
    }
    // 限制未兑换授权码数量；重复打开时最早的链接先失效。
    if (authorizations.size >= 32) authorizations.delete(authorizations.keys().next().value!)
    const code = crypto.randomBytes(32).toString('base64url')
    const expiresAt = now + 60_000
    authorizations.set(code, { origin, expiresAt })
    return { code, expiresAt: new Date(expiresAt).toISOString(), instanceId: status.instanceId }
  })

  app.post<{ Body: RedeemGatewayBrowserAuthorizationInput }>(
    '/v1/gateway/browser-authorizations/redeem',
    { bodyLimit: 1024, config: { publicAuth: true } },
    async (request, reply): Promise<GatewayBrowserCredential> => {
      reply.header('Cache-Control', 'no-store')
      const status = getGatewayStatus()
      const origin = localRequestOrigin(request, status.port)
      if (request.headers.origin !== origin) {
        throw Object.assign(new Error('浏览器自动连接来源不匹配。'), { code: 'FORBIDDEN_CORS' })
      }
      const body = request.body
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'code') || typeof body.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.code)) {
        throw Object.assign(new Error('浏览器授权码格式无效。'), { code: 'INVALID_ARGUMENTS' })
      }
      const authorization = authorizations.get(body.code)
      const now = Date.now()
      if (!authorization || authorization.expiresAt <= now || authorization.origin !== origin) {
        if (authorization && authorization.expiresAt <= now) authorizations.delete(body.code)
        throw Object.assign(new Error('浏览器授权码已失效，请从桌面菜单重新打开控制台。'), { code: 'GATEWAY_AUTH_INVALID' })
      }
      // 在任何异步操作前消费，两个并发兑换请求也不能取得同一授权。
      authorizations.delete(body.code)
      return { token, instanceId: status.instanceId }
    },
  )
}
