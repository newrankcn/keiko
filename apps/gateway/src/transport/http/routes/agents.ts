import type { FastifyInstance } from 'fastify'
import { type CreateAgentInput, type UpdateAgentConfigurationInput, type UpdateAgentInstructionsInput } from '@keiko/protocol/gateway'
import type { AgentConfigurationService } from '../../../infrastructure/agent-configuration-service.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 智能体增删、结构化配置及默认工作约定共用宿主管理服务。 */
export function registerAgentConfigurationRoutes(app: FastifyInstance, service: AgentConfigurationService): void {
  app.post<{ Body: CreateAgentInput }>('/v1/agents', { config: { requiredPermission: 'agents:manage' } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const agent = service.create(request.body)
    setEntityTag(reply, agent.revision)
    return reply.status(201).send({ agent })
  })
  app.delete<{ Params: { agentId: string } }>('/v1/agents/:agentId', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    if (request.body !== undefined) {
      throw Object.assign(new Error('Agent deletion does not accept a request body'), { code: 'INVALID_ARGUMENTS' })
    }
    const job = await service.delete(request.params.agentId, {
      impactRevision: typeof request.headers['if-match'] === 'string' ? request.headers['if-match'].replace(/^"|"$/g, '') : '',
      idempotencyKey: typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : '',
    })
    return reply.header('Cache-Control', 'no-store').send(job)
  })
  app.get<{ Params: { agentId: string } }>('/v1/agents/:agentId/deletion-preview', { config: { requiredPermission: 'agents:manage' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const preview = await service.deletionPreview(request.params.agentId)
    setEntityTag(reply, preview.impactRevision)
    return preview
  })
  app.get<{ Params: { agentId: string } }>('/v1/agents/:agentId/instructions', { config: { authenticatedOnly: true } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const document = service.getInstructions(request.params.agentId)
    setEntityTag(reply, document.revision)
    return document
  })
  app.put<{ Params: { agentId: string }; Body: Omit<UpdateAgentInstructionsInput, 'expectedRevision'> }>('/v1/agents/:agentId/instructions', { config: { requiredPermission: 'agents:manage' } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const rawBody = request.body as Record<string, unknown> | undefined
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'expectedRevision' in rawBody) {
      throw Object.assign(new Error('expectedRevision 请求体字段已移除，请通过 If-Match 请求头传递版本'), { code: 'INVALID_ARGUMENTS' })
    }
    const expectedRevision = parseIfMatch(request)
    const payload = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...rawBody, expectedRevision } as UpdateAgentInstructionsInput
      : rawBody as unknown as UpdateAgentInstructionsInput
    const document = service.updateInstructions(request.params.agentId, payload)
    setEntityTag(reply, document.revision)
    return document
  })
  app.get<{ Params: { agentId: string } }>('/v1/agents/:agentId', { config: { authenticatedOnly: true } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const agent = service.get(request.params.agentId)
    setEntityTag(reply, agent.revision)
    return { agent }
  })
  app.post<{ Params: { agentId: string }; Body: UpdateAgentConfigurationInput }>('/v1/agents/:agentId', { config: { requiredPermission: 'agents:manage' } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const agent = service.update(request.params.agentId, request.body, parseIfMatch(request))
    setEntityTag(reply, agent.revision)
    return { agent }
  })
}
