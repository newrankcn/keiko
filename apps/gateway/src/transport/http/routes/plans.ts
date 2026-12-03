import type { FastifyInstance } from 'fastify'
import type { SessionPlanService } from '../../../infrastructure/session-plan-service.js'

/** 计划只通过会话 ID 和文档 ID 读取，沿用 Gateway 鉴权，不接受任意宿主路径。 */
export function registerPlanRoutes(app: FastifyInstance, plans: SessionPlanService): void {
  app.get<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/plans', { config: { authenticatedOnly: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { plans: await plans.list(request.params.sessionId) }
  })
  app.get<{ Params: { sessionId: string; planId: string } }>('/v1/sessions/:sessionId/plans/:planId', { config: { authenticatedOnly: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { plan: await plans.get(request.params.sessionId, request.params.planId) }
  })
  app.get<{ Params: { sessionId: string; planId: string } }>('/v1/sessions/:sessionId/plans/:planId/download', { config: { authenticatedOnly: true } }, async (request, reply) => {
    const plan = await plans.download(request.params.sessionId, request.params.planId)
    return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="plan.md"; filename*=UTF-8''${encodeURIComponent(plan.fileName)}`)
      .type('text/markdown; charset=utf-8').send(plan.content)
  })
}
