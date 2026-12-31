import { getGatewayBaseUrl, type GatewayStatusResponse, type OrcaFlowAction } from '@keiko/protocol/gateway'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ORCA_CALLBACK, ORCA_PREFIX, orcaError } from '../../../infrastructure/orca-token-plan/config.js'
import type { OrcaCatalog } from '../../../infrastructure/orca-token-plan/catalog.js'

/** 地址只来自启动快照。回环需同时匹配直连套接字和浏览器来源，避免将反代误判为同机。 */
export function orcaCallback(request: FastifyRequest, status: Pick<GatewayStatusResponse, 'port' | 'basePath'>,
  publicUrl?: string, development = false): string | null {
  if (publicUrl?.startsWith('https://')) return publicUrl + ORCA_CALLBACK
  const { localAddress, remoteAddress, localPort } = request.raw.socket
  const local = localAddress?.replace(/^::ffff:/, '')
  if (!local || !['127.0.0.1', '::1'].includes(local) || !['127.0.0.1', '::1'].includes(remoteAddress?.replace(/^::ffff:/, '') ?? '') ||
      !localPort || localPort !== status.port || Object.keys(request.headers).some((key) => key === 'forwarded' || key.startsWith('x-forwarded-'))) return null
  try {
    const from = request.headers.origin ?? (request.method === 'GET' ? request.headers.referer : undefined)
    if (!from) return null
    const source = new URL(from)
    const port = Number(source.port || 80)
    if (source.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
        (port !== localPort && !(development && port === 16270))) return null
    return getGatewayBaseUrl({ host: local, port: localPort, basePath: status.basePath }) + ORCA_CALLBACK
  } catch { return null }
}

function owner(request: FastifyRequest): string {
  const principal = request.authPrincipal
  if (!principal) throw orcaError('ORCA_FLOW_INVALID')
  return JSON.stringify([principal.kind, principal.userId, principal.loginId])
}

/** 除只接收一次性回调的 GET 外，所有流程和管理操作均经过 Gateway 的实时 RBAC。 */
export function registerOrcaRoutes(app: FastifyInstance, service: OrcaCatalog, options: {
  publicUrl?: string
  development?: boolean
  getGatewayStatus: () => GatewayStatusResponse
  writesAllowed: () => boolean
}): void {
  const manage = { config: { requiredPermission: 'provider:manage' as const } }
  const callback = (request: FastifyRequest) => orcaCallback(request, options.getGatewayStatus(), options.publicUrl, options.development)
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.config.gatewayRoutePath?.startsWith(`${ORCA_PREFIX}/`)) reply.header('Cache-Control', 'no-store')
  })
  app.get(`${ORCA_PREFIX}/status`, manage, async (request) => service.status(callback(request)))
  app.post(`${ORCA_PREFIX}/oauth/start`, manage, async (request) => {
    const url = callback(request)
    if (!url) throw orcaError('ORCA_CALLBACK_REQUIRED')
    return service.oauth.start(owner(request), url)
  })
  app.get<{ Params: { id: string } }>(`${ORCA_PREFIX}/oauth/flows/:id`, manage, async (request) =>
    service.oauth.poll(owner(request), request.params.id))
  for (const action of ['complete', 'cancel'] as const) {
    app.post<{ Params: { id: string }; Body: OrcaFlowAction }>(`${ORCA_PREFIX}/oauth/flows/:id/${action}`, manage, async (request) => {
      return service.oauth.update(owner(request), request.params.id, request.body?.proof, action)
    })
  }
  app.post(`${ORCA_PREFIX}/sync`, manage, async (request) => {
    await service.sync()
    return service.status(callback(request))
  })
  app.post(`${ORCA_PREFIX}/disconnect`, manage, async (request) => {
    await service.disconnect()
    return service.status(callback(request))
  })
  app.get(`${ORCA_PREFIX}/models`, { config: { requiredPermission: 'chat:write' } }, async () => ({ models: service.models() }))
  app.get(ORCA_CALLBACK, {
    exposeHeadRoute: false, config: { publicAuth: true },
    onSend: async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .header('X-Content-Type-Options', 'nosniff')
      return payload
    },
  }, async (request, reply) => {
    const ready = options.writesAllowed()
    const accepted = ready && service.oauth.receive(request.raw.url ?? '')
    const text = accepted ? '已收到授权结果，请返回 Keiko 查看。' : '回调无效或已过期，请返回 Keiko 重新授权。'
    return reply.type('text/html; charset=utf-8').code(!ready ? 503 : accepted ? 200 : 400)
      .send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Orca Token Plan</title><p>${text}</p></html>`)
  })
}
