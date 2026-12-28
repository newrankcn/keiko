import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isAutomationStatus } from '@keiko/protocol'
import type {
  CreateAutomationInput,
  EnableAutomationInput,
  ListAutomationsQuery,
  OptimizeAutomationDraftInput,
  PreviewAutomationScheduleInput,
  UpdateAutomationInput,
} from '@keiko/protocol/gateway'
import type { AutomationService } from '../../../infrastructure/automations/automation-service.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 注册自动化规则、调度预览、草稿优化、立即运行与独立执行日志的 REST 管理端点（强制真实 RBAC 用户）。 */
export function registerAutomationRoutes(app: FastifyInstance, service: AutomationService): void {
  const requireRealPrincipal = (request: FastifyRequest) => service.assertRealUser(request.authPrincipal)

  app.get('/v1/automations', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest) => {
    const principal = requireRealPrincipal(request)
    const raw = (request.query ?? {}) as Record<string, unknown>
    const query: ListAutomationsQuery = {}
    if (raw.status !== undefined && raw.status !== '') {
      if (!isAutomationStatus(raw.status)) {
        throw Object.assign(new Error('无效的自动化状态筛选值'), { code: 'INVALID_ARGUMENTS' })
      }
      query.status = raw.status
    }
    if (typeof raw.agentId === 'string' && raw.agentId.trim()) query.agentId = raw.agentId.trim()
    if (typeof raw.projectId === 'string' && raw.projectId.trim()) query.projectId = raw.projectId.trim()
    if (typeof raw.createdBy === 'string' && raw.createdBy.trim()) query.createdBy = raw.createdBy.trim()
    return service.list(principal, query)
  })

  app.post('/v1/automations/preview-schedule', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest) => {
    const principal = requireRealPrincipal(request)
    return service.previewSchedule(principal, request.body as PreviewAutomationScheduleInput)
  })

  app.post('/v1/automations/optimize-draft', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest) => {
    const principal = requireRealPrincipal(request)
    return service.optimizeDraft(principal, request.body as OptimizeAutomationDraftInput)
  })

  app.post('/v1/automations', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined
    const result = await service.create(principal, request.body as CreateAutomationInput, idempotencyKey)
    setEntityTag(reply, result.automation.revision)
    return reply.status(result.created ? 201 : 200).send({ automation: result.automation })
  })

  app.get('/v1/automations/:automationId', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const automation = await service.get(principal, automationId)
    setEntityTag(reply, automation.revision)
    return { automation }
  })

  app.patch('/v1/automations/:automationId', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const expectedRevision = parseIfMatch(request)
    const automation = await service.update(principal, automationId, request.body as UpdateAutomationInput, expectedRevision)
    setEntityTag(reply, automation.revision)
    return { automation }
  })

  app.post('/v1/automations/:automationId/enable', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const expectedRevision = parseIfMatch(request)
    const body = (request.body ?? {}) as EnableAutomationInput
    const automation = await service.enable(principal, automationId, body, expectedRevision)
    setEntityTag(reply, automation.revision)
    return { automation }
  })

  app.post('/v1/automations/:automationId/pause', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const expectedRevision = parseIfMatch(request)
    const automation = await service.pause(principal, automationId, expectedRevision)
    setEntityTag(reply, automation.revision)
    return { automation }
  })

  app.post('/v1/automations/:automationId/archive', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const expectedRevision = parseIfMatch(request)
    const automation = await service.archive(principal, automationId, expectedRevision)
    setEntityTag(reply, automation.revision)
    return { automation }
  })

  app.delete('/v1/automations/:automationId', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const expectedRevision = parseIfMatch(request)
    const result = await service.delete(principal, automationId, expectedRevision)
    return result
  })

  app.post('/v1/automations/:automationId/run-now', { config: { requiredPermission: 'automation:manage' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined
    const result = await service.runNow(principal, automationId, idempotencyKey)
    return reply.status(result.alreadyRunning ? 200 : 202).send(result)
  })

  app.post('/v1/automations/:automationId/logs/:logId/stop', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const principal = requireRealPrincipal(request)
    const { automationId, logId } = request.params as { automationId: string; logId: string }
    const log = await service.stopLog(principal, automationId, logId)
    return { log }
  })

  app.get('/v1/automations/:automationId/logs', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    const principal = requireRealPrincipal(request)
    const { automationId } = request.params as { automationId: string }
    const query = (request.query ?? {}) as { cursor?: unknown; limit?: unknown }
    if ((query.cursor !== undefined && (typeof query.cursor !== 'string' || !query.cursor)) ||
        (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d*$/.test(query.limit)))) {
      throw Object.assign(new Error('Invalid automation logs query parameters'), { code: 'INVALID_ARGUMENTS' })
    }
    return service.listLogs(
      principal,
      automationId,
      query.cursor as string | undefined,
      query.limit === undefined ? 20 : Number(query.limit),
    )
  })
}
