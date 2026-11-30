import { gatewaySuccess } from '@keiko/protocol/gateway'
import type { FastifyInstance } from 'fastify'
import type {
  CreateMcpServerInput,
  UpdateMcpServerInput,
} from '@keiko/protocol/gateway'
import type { McpServerService } from '../../../infrastructure/mcp-server-service.js'
import { parsePositiveVersion, resolveIfMatch, setEntityTag } from '../concurrency.js'

/** 注册 MCP Server 与 Tool Catalog 管理端点。 */
export function registerMcpRoutes(app: FastifyInstance, service: McpServerService): void {
  app.get('/v1/mcp/servers', async () => ({ servers: await service.listServers() }))

  app.post('/v1/mcp/servers', async (request, reply) => {
    const server = await service.createServer(requireBody<CreateMcpServerInput>(request.body))
    setEntityTag(reply, server.version)
    return reply.status(201).send({ server })
  })

  app.get('/v1/mcp/servers/:serverId', async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const result = await service.getServer(serverId)
    setEntityTag(reply, result.server.version)
    return result
  })

  app.post('/v1/mcp/servers/:serverId', async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const raw = requireBody<Partial<UpdateMcpServerInput>>(request.body)
    const expected = resolveIfMatch(request, raw.expectedVersion, true)
    const expectedVersion = expected !== undefined ? parsePositiveVersion(expected) : null
    if (expectedVersion === null) throw invalidArguments('If-Match 或 expectedVersion 必须是正整数')
    const server = await service.updateServer(serverId, { ...raw, expectedVersion } as UpdateMcpServerInput)
    setEntityTag(reply, server.version)
    return { server }
  })

  app.delete('/v1/mcp/servers/:serverId', async (request, reply) => {
    const { serverId } = request.params as { serverId: string }
    const { expectedVersion: queryVersion } = request.query as { expectedVersion?: string }
    const expected = resolveIfMatch(request, queryVersion, true)
    const version = expected !== undefined ? parsePositiveVersion(expected) : null
    if (version === null) throw invalidArguments('If-Match 或 expectedVersion 必须是正整数')
    await service.deleteServer(serverId, version)
    return reply.status(200).send(gatewaySuccess(null))
  })

  app.post('/v1/mcp/servers/:serverId/test', async (request) => {
    const { serverId } = request.params as { serverId: string }
    return { connection: await service.testServer(serverId) }
  })

  app.post('/v1/mcp/servers/:serverId/discover', async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.discoverServer(serverId)
  })

  app.get('/v1/mcp/servers/:serverId/tools', async (request) => {
    const { serverId } = request.params as { serverId: string }
    return service.listTools(serverId)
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
