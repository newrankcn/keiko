import { gatewaySuccess } from '@keiko/protocol/gateway'
import type { FastifyInstance } from 'fastify'
import type {
  CompleteMcpOAuthInput,
  CreateMcpServerInput,
  UpdateMcpServerInput,
} from '@keiko/protocol/gateway'
import type { McpServerService } from '../../../infrastructure/mcp-server-service.js'
import { parseIfMatch, parsePositiveVersion, setEntityTag } from '../concurrency.js'

/** 注册 MCP Server 与 Tool Catalog 管理端点。 */
export function registerMcpRoutes(app: FastifyInstance, service: McpServerService): void {
  const manage = { config: { requiredPermission: 'mcp:manage' as const } }
  app.get('/v1/mcp/servers', { config: { authenticatedOnly: true } }, async () => ({ servers: await service.listServers() }))

  app.post('/v1/mcp/reload', manage, async () => service.reloadServers())

  app.post('/v1/mcp/servers', manage, async (request, reply) => {
    const server = await service.createServer(requireBody<CreateMcpServerInput>(request.body))
    setEntityTag(reply, server.version)
    return reply.status(201).send({ server })
  })

  app.get('/v1/mcp/servers/:serverId', { config: { authenticatedOnly: true } }, async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const result = await service.getServer(serverId)
    setEntityTag(reply, result.server.version)
    return result
  })

  app.post('/v1/mcp/servers/:serverId', manage, async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const raw = requireBody<Record<string, unknown>>(request.body)
    if ('expectedVersion' in raw) throw invalidArguments('expectedVersion 请求体字段已移除，请通过 If-Match 请求头传递版本')
    const expectedVersion = parsePositiveVersion(parseIfMatch(request))
    if (expectedVersion === null) throw invalidArguments('If-Match 必须是正整数')
    const server = await service.updateServer(serverId, { ...raw, expectedVersion } as UpdateMcpServerInput)
    setEntityTag(reply, server.version)
    return { server }
  })

  app.delete('/v1/mcp/servers/:serverId', manage, async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const query = request.query as Record<string, unknown>
    if (query.expectedVersion !== undefined) throw invalidArguments('expectedVersion 查询参数已移除，请通过 If-Match 请求头传递版本')
    const version = parsePositiveVersion(parseIfMatch(request))
    if (version === null) throw invalidArguments('If-Match 必须是正整数')
    await service.deleteServer(serverId, version)
    return reply.status(200).send(gatewaySuccess(null))
  })

  app.post('/v1/mcp/servers/:serverId/test', manage, async (request) => {
    const { serverId } = request.params as { serverId: string }
    return { connection: await service.testServer(serverId) }
  })

  app.post('/v1/mcp/servers/:serverId/discover', manage, async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.discoverServer(serverId)
  })

  app.get('/v1/mcp/servers/:serverId/tools', { config: { authenticatedOnly: true } }, async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.listTools(serverId)
  })

  app.post('/v1/mcp/servers/:serverId/oauth/start', manage, async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.startOAuth(serverId)
  })

  app.get('/v1/mcp/servers/:serverId/oauth/flows/:flowId', manage, async (request) => {
    const { serverId, flowId } = request.params as { serverId: string; flowId: string }
    return service.getOAuthFlow(serverId, flowId)
  })

  app.post('/v1/mcp/servers/:serverId/oauth/flows/:flowId/complete', manage, async (request) => {
    const { serverId, flowId } = request.params as { serverId: string; flowId: string }
    return service.completeOAuth(serverId, flowId, requireBody<CompleteMcpOAuthInput>(request.body))
  })

  app.post('/v1/mcp/servers/:serverId/oauth/flows/:flowId/cancel', manage, async (request) => {
    const { serverId, flowId } = request.params as { serverId: string; flowId: string }
    return service.cancelOAuth(serverId, flowId)
  })

  app.post('/v1/mcp/servers/:serverId/oauth/disconnect', manage, async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.disconnectOAuth(serverId)
  })
}

function requireBody<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidArguments('Request body must be a JSON object')
  return value as T
}

function invalidArguments(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = 'INVALID_ARGUMENTS'
  return error
}
