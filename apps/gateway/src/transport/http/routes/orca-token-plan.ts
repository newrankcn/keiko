import type { OrcaFlowAction } from '@keiko/protocol/gateway'
import type { FastifyInstance } from 'fastify'
import { ORCA_PREFIX, orcaError } from '../../../infrastructure/orca-token-plan/config.js'
import type { OrcaCatalog } from '../../../infrastructure/orca-token-plan/catalog.js'
import { principalHasPermission, type AuthPrincipal, type AuthService } from '../../../infrastructure/rbac/auth-service.js'

function owner(principal: AuthPrincipal | undefined): string {
  if (!principal) throw orcaError('ORCA_FLOW_INVALID')
  return JSON.stringify([principal.kind, principal.userId, principal.loginId])
}

/** Keiko 没有公开回调。管理路由经实时 RBAC，后台轮询和落盘前复核发起登录及写入状态。 */
export function registerOrcaRoutes(app: FastifyInstance, service: OrcaCatalog, options: {
  writesAllowed: () => boolean
  authService?: AuthService
}): void {
  const permission = 'provider:manage'
  const manage = { config: { requiredPermission: permission } } as const
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.config.gatewayRoutePath?.startsWith(`${ORCA_PREFIX}/`)) reply.header('Cache-Control', 'no-store')
  })
  app.get(`${ORCA_PREFIX}/status`, manage, async () => service.status())
  app.post(`${ORCA_PREFIX}/oauth/start`, manage, async (request) => {
    const login = owner(request.authPrincipal)
    const bearer = request.headers.authorization
    const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length).trim() : undefined
    const context = { remoteAddress: request.raw.socket.remoteAddress,
      clientId: typeof request.headers['x-keiko-client'] === 'string' ? request.headers['x-keiko-client'] : undefined }
    return service.oauth.start(login, () => {
      if (!options.writesAllowed()) return false
      if (!options.authService || !token) return true
      const principal = options.authService.authenticateBearerToken(token, context)
      return Boolean(principal && owner(principal) === login && principalHasPermission(principal, permission))
    })
  })
  app.get<{ Params: { id: string } }>(`${ORCA_PREFIX}/oauth/flows/:id`, manage, async (request) =>
    service.oauth.poll(owner(request.authPrincipal), request.params.id))
  app.post<{ Params: { id: string }; Body: OrcaFlowAction }>(`${ORCA_PREFIX}/oauth/flows/:id/cancel`, manage, async (request) =>
    service.oauth.cancel(owner(request.authPrincipal), request.params.id, request.body?.proof))
  app.post(`${ORCA_PREFIX}/sync`, manage, async () => {
    await service.sync()
    return service.status()
  })
  app.post(`${ORCA_PREFIX}/disconnect`, manage, async () => {
    await service.disconnect()
    return service.status()
  })
  app.get(`${ORCA_PREFIX}/models`, { config: { requiredPermission: 'chat:write' } }, async () => ({ models: service.models() }))
}
