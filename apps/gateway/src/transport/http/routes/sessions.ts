import { updateSessionSettings } from '../../../infrastructure/session-update.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'
import { createLocalSession } from '../../../infrastructure/session-creation.js'
import { gatewaySuccess } from '@keiko/protocol/gateway'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  parseSessionKey,
  assertRunExecutionSessionBinding,
  projectConversationRun,
  type AgentConfig,
  type AgentCatalog,
  type SessionStore,
  type RunExecutionSnapshot,
  type TraceQueryPort,
  type Session,
} from '@keiko/protocol'

/** 注册 Session 创建、查询、删除、正式消息与只读对话快照端点。 */
export function registerSessionRoutes(
  app: FastifyInstance,
  dependencies: {
    store: SessionStore
    agentConfig: AgentConfig
    agents?: AgentCatalog
    telemetry?: TraceQueryPort
  },
): void {
  const { store } = dependencies

  function capabilities(session: Session) {
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      return { canStartRun: false }
    }
    const kind = parseSessionKey(session.sessionKey).kind
    return {
      canStartRun: session.status === 'active' && kind === 'local',
    }
  }

  /** 传输适配只解析请求，业务创建与 Extension 使用相同服务。 */
  const createSession = async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await createLocalSession(dependencies, request.body as import('@keiko/protocol/gateway').CreateSessionOptions,
      { idempotencyKey: request.headers['idempotency-key'] as string | undefined })
    setEntityTag(reply, result.session.revision)
    return reply.status(result.created ? 201 : 200).send({ session: result.session, capabilities: capabilities(result.session) })
  }

  app.get('/v1/sessions', async (request: FastifyRequest) => {
    const items = await store.listSessions(parseProjectFilter(request.query))
    return {
      sessions: await Promise.all(items.map(async (session) => ({
        ...session,
        activeRunStatus: (await store.getActiveRunBySession(session.id))?.status ?? null,
        capabilities: capabilities(session),
      }))),
    }
  })

  /** 当前路由默认可见；显式 all 才返回可按 ID 清理的历史会话。 */
  app.get('/v1/sessions/summary', async (request: FastifyRequest) => {
    const query = request.query as { scope?: unknown; limit?: unknown }
    if (query.scope !== undefined && query.scope !== 'current' && query.scope !== 'all') {
      throw Object.assign(new Error('scope must be current or all'), { code: 'INVALID_ARGUMENTS' })
    }
    const limit = query.limit === undefined ? 100 : Number(query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw Object.assign(new Error('limit must be an integer from 1 to 1000'), {
        code: 'INVALID_ARGUMENTS',
      })
    }
    const summaries = await store.listSessionSummaries(parseProjectFilter(request.query))
    return {
      sessions: summaries.filter((session) => query.scope === 'all' || session.isCurrent)
        .slice(0, limit),
    }
  })

  app.post('/v1/sessions', async (request: FastifyRequest, reply: FastifyReply) =>
    createSession(request, reply),
  )

  app.get('/v1/sessions/by-key', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = request.query as { sessionKey?: unknown }
    if (typeof query.sessionKey !== 'string' || !query.sessionKey.trim()) {
      const err = new Error('sessionKey query parameter must be a non-empty string')
      ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
      throw err
    }

    const session = await store.getSessionByKey(query.sessionKey)
    if (!session) {
      const err = new Error(`Session not found for key: ${query.sessionKey}`)
      ;(err as Error & { code: string }).code = 'SESSION_NOT_FOUND'
      throw err
    }
    const activeRun = await store.getActiveRunBySession(session.id)
    setEntityTag(reply, session.revision)
    return {
      session,
      activeRunId: activeRun?.sessionId === session.id ? activeRun.id : null,
      capabilities: capabilities(session),
    }
  })

  app.get('/v1/sessions/:sessionId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string }
    const session = await store.getSession(sessionId)
    if (!session) {
      const err = new Error(`Session not found: ${sessionId}`)
      ;(err as Error & { code: string }).code = 'SESSION_NOT_FOUND'
      throw err
    }

    const activeRun = await store.getActiveRunBySession(session.id)
    setEntityTag(reply, session.revision)
    return {
      session,
      activeRunId: activeRun?.sessionId === session.id ? activeRun.id : null,
      capabilities: capabilities(session),
    }
  })

  app.post('/v1/sessions/:sessionId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string }
    const expectedRevision = parseIfMatch(request)
    const session = await updateSessionSettings(store, sessionId, request.body, expectedRevision)
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND' })
    }
    setEntityTag(reply, session.revision)
    return { session }
  })

  app.delete('/v1/sessions/:sessionId', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string }
    const expectedRevision = parseIfMatch(request)
    const deleted = await store.deleteSession(sessionId, expectedRevision)
    if (!deleted) {
      const err = new Error(`Session not found: ${sessionId}`)
      ;(err as Error & { code: string }).code = 'SESSION_NOT_FOUND'
      throw err
    }
    return reply.status(200).send(gatewaySuccess(null))
  })

  app.get('/v1/sessions/:sessionId/conversation', async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
    const { sessionId } = request.params as { sessionId: string }
    const query = request.query as { before?: unknown; limit?: unknown }
    if ((query.before !== undefined && (typeof query.before !== 'string' || !query.before)) ||
        (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d*$/.test(query.limit)))) {
      throw Object.assign(new Error('Invalid conversation page parameters'), { code: 'INVALID_ARGUMENTS' })
    }
    const snapshot = await store.getConversationSnapshot(sessionId, query.before as string | undefined,
      query.limit === undefined ? 20 : Number(query.limit))
    if (!snapshot) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    const statistics = await dependencies.telemetry?.sessionStatistics(snapshot.session.agentId, sessionId, snapshot.modelId)
    const contextUsage = { contextTokens: null, measurement: null, inputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0,
      ...statistics?.contextUsage, contextWindow: snapshot.contextWindow }
    const performance = statistics?.performance ?? { averageFirstTokenMs: null, tokensPerSecond: null }
    return { sessionId, mode: snapshot.session.mode, runs: snapshot.runs.map((source) => projectConversationRun(source, snapshot.session)),
      activeRunId: snapshot.activeRunId, inputQueue: snapshot.inputQueue, currentTaskGroup: snapshot.currentTaskGroup, nextCursor: snapshot.nextCursor, contextUsage, performance,
      capabilities: capabilities(snapshot.session) }
  })

  app.get('/v1/sessions/:sessionId/messages', async (request: FastifyRequest) => {
    const { sessionId } = request.params as { sessionId: string }
    const query = request.query as { after?: string; limit?: string }
    const afterId = query.after ?? '0'
    const limit = query.limit === undefined ? 100 : Number(query.limit)
    if (!/^(0|[1-9][0-9]*)$/.test(afterId) || BigInt(afterId) > 9223372036854775807n ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw Object.assign(new Error('消息游标或分页大小无效'), { code: 'INVALID_ARGUMENTS' })
    }

    const session = await store.getSession(sessionId)
    if (!session) {
      const err = new Error(`Session not found: ${sessionId}`)
      ;(err as Error & { code: string }).code = 'SESSION_NOT_FOUND'
      throw err
    }

    const messages = await store.getMessagesBySession(sessionId, afterId, limit)
    const runs = new Map(await Promise.all(
      [...new Set(messages.map((message) => message.runId))].map(async (runId) => [
        runId,
        await store.getRun(runId),
      ] as const),
    ))
    return {
      messages: messages.map((message) => {
        const run = runs.get(message.runId)
        let origin: RunExecutionSnapshot['origin'] | null = null
        if (run?.sessionId === sessionId) {
          try {
            assertRunExecutionSessionBinding(run.execution, session)
            origin = run.execution.origin
          } catch {
            // 损坏的历史快照不能推断为本地来源。
          }
        }
        return { ...message, origin }
      }),
    }
  })
}

/** 仅按持久化归属筛选，不从 Run 工作目录推断项目。 */
function parseProjectFilter(value: unknown): string | undefined {
  const projectId = (value as { projectId?: unknown }).projectId
  if (projectId === undefined) return undefined
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw Object.assign(new Error('projectId filter must be a non-empty string'), { code: 'INVALID_ARGUMENTS' })
  }
  return projectId.trim()
}
