import type { FastifyInstance } from 'fastify'
import { gatewayRoutePath } from '../request-path.js'
import { normalizeAgentId } from '@keiko/protocol'
import type { ApplyCurationInput, CreateCurationInput, MemoryCurationPort } from '@keiko/protocol'
import { resolveIfMatch, setEntityTag } from '../concurrency.js'

/** 管理鉴权由 Server 统一执行；审核应用的授权来自当前 HTTP 动作。 */
export function registerMemoryCurationRoutes(app: FastifyInstance, service: MemoryCurationPort): void {
  const root = '/v1/agents/:agentId/memory/curations'
  app.addHook('onSend', async (request, reply) => { if (gatewayRoutePath(request)?.startsWith(root)) reply.header('Cache-Control', 'no-store') })
  app.post<{ Params: { agentId: string } }>(root, async (request, reply) => {
    const body = object<CreateCurationInput>(request.body, ['requestId', 'mode', 'sessionId', 'from', 'to', 'query', 'paths'])
    return reply.code(202).send(await service.create(normalizeAgentId(request.params.agentId), body))
  })
  app.get<{ Params: { agentId: string }; Querystring: { before?: string } }>(root, (request) => service.list(normalizeAgentId(request.params.agentId), request.query.before))
  app.post<{ Params: { agentId: string } }>(`${root}/rebaseline`, (request) => service.rebaseline(normalizeAgentId(request.params.agentId)))
  app.get<{ Params: { agentId: string; jobId: string } }>(`${root}/:jobId`, async (request, reply) => {
    const preview = await service.preview(normalizeAgentId(request.params.agentId), request.params.jobId)
    setEntityTag(reply, preview.job.revision)
    return preview
  })
  app.post<{ Params: { agentId: string; jobId: string } }>(`${root}/:jobId/apply`, async (request, reply) => {
    const raw = object<Partial<ApplyCurationInput>>(request.body, ['expectedRevision', 'indices'])
    const expectedRevision = resolveIfMatch(request, raw.expectedRevision, true) ?? ''
    const result = await service.apply(normalizeAgentId(request.params.agentId), request.params.jobId, {
      ...raw,
      expectedRevision,
    } as ApplyCurationInput)
    setEntityTag(reply, result.job.revision)
    return result
  })
  for (const action of ['cancel', 'discard'] as const) app.post<{ Params: { agentId: string; jobId: string } }>(`${root}/:jobId/${action}`, async (request, reply) => {
    const raw = request.body === undefined ? {} : object<{ expectedRevision?: string }>(request.body, ['expectedRevision'])
    const expectedRevision = resolveIfMatch(request, raw.expectedRevision, true) ?? ''
    const result = await service[action](normalizeAgentId(request.params.agentId), request.params.jobId, expectedRevision)
    setEntityTag(reply, result.revision)
    return result
  })
}
function object<T>(body: unknown, fields: string[]): T {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !fields.includes(key))) throw Object.assign(new Error('请求字段非法'), { code: 'INVALID_ARGUMENTS' })
  return body as T
}
