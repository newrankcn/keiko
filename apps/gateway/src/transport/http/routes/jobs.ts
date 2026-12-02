import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { normalizeAgentId, type JobListInput, type JobStatus } from '@keiko/protocol'
import type { JobRunner } from '../../../infrastructure/job-runner.js'
import type { AgentDeletionService } from '../../../infrastructure/agent-deletion-service.js'
import { agentDeleteArgs } from '../../../infrastructure/job-arguments.js'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

/** 只开放查询及业务已证明安全的 retry/cancel，不提供任意 Job 创建入口。 */
export function registerJobRoutes(app: FastifyInstance, jobs: JobRunner, deletion: AgentDeletionService): void {
  const requireJob = (request: FastifyRequest<{ Params: { jobId: string } }>) => {
    const job = jobs.require(request.params.jobId)
    if (request.headers['x-keiko-job-type'] === 'agent.delete' && job.type !== 'agent.delete') {
      throw Object.assign(new Error('操作不属于智能体管理'), { code: 'JOB_NOT_FOUND' })
    }
    return job
  }
  const assertCanMutateJob = (request: FastifyRequest, jobType: string): void => {
    const principal = request.authPrincipal
    if (!principal) return
    const allowed = jobType === 'agent.delete'
      ? principalHasPermission(principal, ['system:manage', 'agents:manage'])
      : principalHasPermission(principal, 'system:manage')
    if (!allowed) {
      throw Object.assign(new Error('当前账号缺少操作该后台任务的权限'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
  }
  app.get<{ Querystring: { type?: string; status?: JobStatus; before?: string; limit?: string; agentId?: string; idempotencyKey?: string } }>('/v1/jobs', { config: { authenticatedOnly: true } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const query = request.query
    const type = request.headers['x-keiko-job-type'] === 'agent.delete' ? 'agent.delete' : query.type
    const limit = query.limit === undefined ? 50 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || query.status &&
        !['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'failed', 'cancelled'].includes(query.status)) {
      throw Object.assign(new Error('Job 查询参数不合法'), { code: 'INVALID_ARGUMENTS' })
    }
    const input: JobListInput = { ...(type ? { type } : {}), ...(query.status ? { status: query.status } : {}),
      ...(query.before ? { before: query.before } : {}), limit }
    if (query.agentId || query.idempotencyKey) {
      if (type !== 'agent.delete' || !query.agentId || !query.idempotencyKey || query.idempotencyKey.length > 256) {
        throw Object.assign(new Error('原删除请求查询需要目标与请求身份'), { code: 'INVALID_ARGUMENTS' })
      }
      const id = normalizeAgentId(query.agentId)
      const key = createHash('sha256').update(JSON.stringify(query.idempotencyKey)).digest('hex')
      const rows = jobs.store.byType(type).filter((job) => { const args = agentDeleteArgs(job); return args.agentId === id && args.requestKey === key })
      return { jobs: rows.slice(0, limit).map((job) => jobs.summary(job)), nextCursor: null }
    }
    const rows = jobs.store.list(input)
    return { jobs: rows.map((job) => jobs.summary(job)), nextCursor: rows.length === limit ? rows.at(-1)!.id : null }
  })
  app.get<{ Params: { jobId: string } }>('/v1/jobs/:jobId', { config: { authenticatedOnly: true } }, (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { job: jobs.summary(requireJob(request)) }
  })
  app.post<{ Params: { jobId: string } }>('/v1/jobs/:jobId/retry', { config: { requiredPermission: ['system:manage', 'agents:manage'] } }, async (request, reply) => {
    if (request.body !== undefined) throw Object.assign(new Error('重试不接受新的参数'), { code: 'INVALID_ARGUMENTS' })
    const job = requireJob(request)
    assertCanMutateJob(request, job.type)
    const summary = await jobs.executeNow(job.id, true)
    reply.header('Cache-Control', 'no-store')
    if (job.type === 'agent.delete') await deletion.requireSuccess(summary)
    return { job: summary }
  })
  app.post<{ Params: { jobId: string } }>('/v1/jobs/:jobId/cancel', { config: { requiredPermission: ['system:manage', 'agents:manage'] } }, async (request, reply) => {
    if (request.body !== undefined) throw Object.assign(new Error('取消不接受新的参数'), { code: 'INVALID_ARGUMENTS' })
    const job = requireJob(request)
    assertCanMutateJob(request, job.type)
    return reply.header('Cache-Control', 'no-store').send({ job: await jobs.cancel(job.id) })
  })
}
