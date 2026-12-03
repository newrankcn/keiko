import { gatewaySuccess } from '@keiko/protocol/gateway'
import type { FastifyInstance } from 'fastify'
import type {
  CreateModelConfigInput,
  CreateModelProviderInput,
  UpdateModelConfigInput,
  UpdateModelProviderInput,
  UpdateAgentModelInput,
} from '@keiko/protocol/gateway'
import { normalizeAgentId } from '@keiko/protocol'
import type { ModelProviderService } from '../../../infrastructure/model-provider-service.js'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 注册模型供应商、模型与远端发现管理接口；仅具备 providers:manage 权限时回显明文 API Key。 */
export function registerModelProviderRoutes(
  app: FastifyInstance,
  service: ModelProviderService,
): void {
  const manage = { config: { requiredPermission: 'providers:manage' as const } }

  app.get('/v1/model-providers/:providerId/model-thinking-defaults', { config: { authenticatedOnly: true } }, async (request) => {
    const { providerId } = request.params as { providerId: string }
    const { modelId } = request.query as { modelId?: unknown }
    if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 200) {
      throw Object.assign(new Error('modelId is required'), { code: 'INVALID_ARGUMENTS' })
    }
    return service.getThinkingDefaults(providerId, modelId)
  })

  app.get('/v1/model-providers', { config: { authenticatedOnly: true } }, async (request) => {
    const canViewApiKey = !request.authPrincipal || principalHasPermission(request.authPrincipal, 'providers:manage')
    const providers = service.listProviders()
    if (canViewApiKey) return { providers }
    return {
      providers: providers.map(({ apiKey: _redacted, ...rest }) => rest),
    }
  })

  app.put('/v1/agents/:agentId/model', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    const { agentId } = request.params as { agentId: string }
    const { modelId } = requireBody<UpdateAgentModelInput>(request.body)
    const agent = service.bindAgentModel(normalizeAgentId(agentId), modelId, parseIfMatch(request))
    setEntityTag(reply, agent.revision)
    return { agent }
  })

  app.post('/v1/model-providers', manage, async (request, reply) => {
    const provider = service.createProvider(requireBody<CreateModelProviderInput>(request.body))
    setEntityTag(reply, provider.revision)
    return reply.status(201).send({ provider })
  })

  app.post('/v1/model-providers/:providerId', manage, async (request, reply) => {
    const { providerId } = request.params as { providerId: string }
    const provider = service.updateProvider(providerId, requireBody<UpdateModelProviderInput>(request.body), parseIfMatch(request))
    setEntityTag(reply, provider.revision)
    return { provider }
  })

  app.delete('/v1/model-providers/:providerId', manage, async (request, reply) => {
    const { providerId } = request.params as { providerId: string }
    service.deleteProvider(providerId, parseIfMatch(request))
    return reply.status(200).send(gatewaySuccess(null))
  })

  app.post('/v1/model-providers/:providerId/discover-models', manage, async (request) => {
    const { providerId } = request.params as { providerId: string }
    return { models: await service.discoverModels(providerId) }
  })

  app.post('/v1/model-providers/:providerId/models', manage, async (request, reply) => {
    const { providerId } = request.params as { providerId: string }
    const model = service.createModel(providerId, requireBody<CreateModelConfigInput>(request.body))
    setEntityTag(reply, model.revision)
    return reply.status(201).send({ model })
  })

  app.post('/v1/model-providers/:providerId/models/:modelId', manage, async (request, reply) => {
    const { providerId, modelId } = request.params as { providerId: string; modelId: string }
    const model = service.updateModel(providerId, modelId, requireBody<UpdateModelConfigInput>(request.body), parseIfMatch(request))
    setEntityTag(reply, model.revision)
    return { model }
  })

  app.delete('/v1/model-providers/:providerId/models/:modelId', manage, async (request, reply) => {
    const { providerId, modelId } = request.params as { providerId: string; modelId: string }
    service.deleteModel(providerId, modelId, parseIfMatch(request))
    return reply.status(200).send(gatewaySuccess(null))
  })
}

function requireBody<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const error = new Error('Request body must be a JSON object') as Error & { code: string }
    error.code = 'INVALID_ARGUMENTS'
    throw error
  }
  return value as T
}
