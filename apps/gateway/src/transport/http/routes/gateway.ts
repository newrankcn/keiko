import type { FastifyInstance } from 'fastify'
import type { GatewayStatusResponse } from '@keiko/protocol/gateway'

/** 注册 Gateway 健康检查与生命周期状态查询端点。 */
export function registerGatewayRoutes(
  app: FastifyInstance,
  getGatewayStatus: () => GatewayStatusResponse,
): void {
  app.get('/health', { config: { publicAuth: true } }, async () => {
    const status = getGatewayStatus()
    return { status: 'ok', service: 'keiko-gateway', ready: status.state === 'ready' }
  })

  app.get('/v1/gateway/status', { config: { authenticatedOnly: true } }, async () => getGatewayStatus())
}
