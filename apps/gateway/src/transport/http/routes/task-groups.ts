import type { FastifyInstance } from 'fastify'
import { isTaskGroupId, type SessionStore } from '@keiko/protocol'

/** 注册会话任务组只读分页与详情路由，沿用 Gateway 鉴权与 no-store 响应头。 */
export function registerTaskGroupRoutes(app: FastifyInstance, store: SessionStore): void {
  app.get<{ Params: { sessionId: string }; Querystring: { cursor?: unknown } }>(
    '/v1/sessions/:sessionId/task-groups',
    { config: { authenticatedOnly: true } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const { sessionId } = request.params
      const { cursor } = request.query
      if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 2048)) {
        throw Object.assign(new Error('Invalid task group pagination cursor'), { code: 'INVALID_ARGUMENTS' })
      }
      return await store.listTaskGroups(sessionId, cursor === undefined ? undefined : cursor.trim())
    },
  )

  app.get<{ Params: { sessionId: string; groupId: string } }>(
    '/v1/sessions/:sessionId/task-groups/:groupId',
    { config: { authenticatedOnly: true } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const { sessionId, groupId } = request.params
      const session = await store.getSession(sessionId)
      if (!session) {
        throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND' })
      }
      if (!isTaskGroupId(groupId)) {
        throw Object.assign(new Error(`Task group not found: ${groupId}`), { code: 'TASK_GROUP_NOT_FOUND' })
      }
      const taskGroup = await store.getTaskGroup(sessionId, groupId)
      if (!taskGroup) {
        throw Object.assign(new Error(`Task group not found: ${groupId}`), { code: 'TASK_GROUP_NOT_FOUND' })
      }
      return { taskGroup }
    },
  )
}
