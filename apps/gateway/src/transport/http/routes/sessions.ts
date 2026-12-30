import { updateSessionSettings } from '../../../infrastructure/session-update.js'
import { emptyModelStatistics } from '../../../infrastructure/telemetry/model-statistics.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'
import { createLocalSession } from '../../../infrastructure/session-creation.js'
import { principalHasPermission, type AuthPrincipal } from '../../../infrastructure/rbac/auth-service.js'
import type { AutomationService } from '../../../infrastructure/automations/automation-service.js'
import { readKeikoVersion } from '../../../infrastructure/keiko-version.js'
import { GATEWAY_ERROR_CODES, gatewaySuccess, type ConversationSnapshotResponse, type SessionCapabilities, type SessionDiagnosticPage, type SessionDiagnosticRun, type SessionModelStatisticsResponse } from '@keiko/protocol/gateway'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  normalizeAgentId,
  parseSessionKey,
  assertRunExecutionSessionBinding,
  projectConversationRun,
  resolveSessionPermissionMode,
  type AgentConfig,
  type AgentCatalog,
  type SessionStore,
  type RunExecutionSnapshot,
  type ConversationRunSource,
  type SandboxCapabilityPort,
  type TraceQueryPort,
  type Session,
} from '@keiko/protocol'

/** 按会话状态、来源、执行模式一致性与过期时间计算只读入口能力，供 REST 列表与控制面事件流共用。 */
export function computeSessionCapabilities(
  session: Session,
  automations?: AutomationService,
  principal?: AuthPrincipal | null,
  executionContext?: {
    resolveAgent?: (agentId: string) => AgentConfig | undefined
    sandboxCapabilities?: SandboxCapabilityPort
  },
): SessionCapabilities {
  const parts = parseSessionKey(session.sessionKey)
  if (parts.kind === 'automation') {
    const automationId = automations?.resolveAutomationIdForSession(session.id, session.sessionKey)
    const automationFollowup = automations?.getFollowupCapability(session, principal)
    return {
      canStartRun: false,
      isAutomation: true,
      ...(automationId ? { automationId } : {}),
      ...(automationFollowup ? { automationFollowup } : {}),
    }
  }
  if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
    return { canStartRun: false }
  }
  let canStartRun = session.status === 'active' && parts.kind === 'local'
  if (canStartRun && executionContext) {
    const sessionMode = session.executionMode ?? 'host'
    const targetAgent = executionContext.resolveAgent?.(session.agentId)
    if (targetAgent && (targetAgent.executionMode ?? 'host') !== sessionMode) {
      canStartRun = false
    } else if (sessionMode === 'sandbox' && executionContext.sandboxCapabilities &&
        !executionContext.sandboxCapabilities.getSummary().available) {
      canStartRun = false
    }
  }
  return {
    canStartRun,
    ...(parts.kind !== 'local' ? { canQueueWebInput: true } : {}),
  }
}

/** 注册 Session 创建、查询、删除、正式消息、对话快照与只读诊断端点。 */
export function registerSessionRoutes(
  app: FastifyInstance,
  dependencies: {
    store: SessionStore
    agentConfig: AgentConfig
    agents?: AgentCatalog
    sandboxCapabilities?: SandboxCapabilityPort
    telemetry?: Pick<TraceQueryPort, 'sessionStatistics'>
    automations?: AutomationService
  },
): void {
  const { store } = dependencies
  const gatewayVersion = readKeikoVersion()
  const resolveAgent = (agentId: string): AgentConfig | undefined =>
    dependencies.agents?.get(agentId) ?? (dependencies.agentConfig.id === agentId ? dependencies.agentConfig : undefined)

  const capabilities = (session: Session, request: FastifyRequest) => computeSessionCapabilities(
    session, dependencies.automations, request.authPrincipal,
    { resolveAgent, sandboxCapabilities: dependencies.sandboxCapabilities },
  )

  /** 校验新建会话时的有效权限模式：无论显式传 full 还是经 null/省略继承 full 智能体，均须具备 chat:full_access。 */
  const assertCreateFullAccessPermission = (request: FastifyRequest, body: unknown): void => {
    if (request.authPrincipal && principalHasPermission(request.authPrincipal, 'chat:full_access')) return
    if (!body || typeof body !== 'object' || Array.isArray(body)) return
    const input = body as { permissionMode?: unknown; agentId?: unknown; sessionKey?: unknown }
    if (input.permissionMode === 'full') {
      throw Object.assign(new Error('当前账号缺少切换免审批 Full 模式的权限（chat:full_access）'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
    if (input.permissionMode !== undefined && input.permissionMode !== null) return
    let targetAgentId = dependencies.agentConfig.id
    if (typeof input.agentId === 'string' && input.agentId.trim()) {
      try { targetAgentId = normalizeAgentId(input.agentId.trim()) } catch { return }
    } else if (typeof input.sessionKey === 'string' && input.sessionKey.trim()) {
      try { targetAgentId = parseSessionKey(input.sessionKey).agentId } catch { return }
    }
    const targetAgent = resolveAgent(targetAgentId)
    if (targetAgent && resolveSessionPermissionMode({ permissionMode: null }, targetAgent) === 'full') {
      throw Object.assign(new Error('目标智能体默认为免审批 Full 模式，当前账号缺少 chat:full_access 权限，请显式指定 permissionMode=auto'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
  }

  /** 校验更新会话权限时的有效模式：显式切 full 或置 null 恢复继承 full 智能体均须具备 chat:full_access。 */
  const assertUpdateFullAccessPermission = async (request: FastifyRequest, sessionId: string, body: unknown): Promise<void> => {
    if (request.authPrincipal && principalHasPermission(request.authPrincipal, 'chat:full_access')) return
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'permissionMode')) return
    const permissionMode = (body as { permissionMode?: unknown }).permissionMode
    if (permissionMode === 'full') {
      throw Object.assign(new Error('当前账号缺少切换免审批 Full 模式的权限（chat:full_access）'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
    if (permissionMode !== null) return
    const existing = await store.getSession(sessionId)
    if (!existing) return
    const targetAgent = resolveAgent(existing.agentId)
    if (targetAgent && resolveSessionPermissionMode({ permissionMode: null }, targetAgent) === 'full') {
      throw Object.assign(new Error('当前智能体默认为免审批 Full 模式，账号缺少 chat:full_access 权限，无法恢复跟随智能体权限'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
  }

  /** 传输适配只解析请求，业务创建与 Extension 使用相同服务。 */
  const createSession = async (request: FastifyRequest, reply: FastifyReply) => {
    assertCreateFullAccessPermission(request, request.body)
    const result = await createLocalSession(dependencies, request.body as import('@keiko/protocol/gateway').CreateSessionOptions,
      { idempotencyKey: request.headers['idempotency-key'] as string | undefined })
    setEntityTag(reply, result.session.revision)
    return reply.status(result.created ? 201 : 200).send({ session: result.session, capabilities: capabilities(result.session, request) })
  }

  app.get('/v1/sessions', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const projectId = parseProjectFilter(request.query)
    if (typeof store.listSessionsWithActiveStatus === 'function') {
      const items = await store.listSessionsWithActiveStatus(projectId)
      return {
        sessions: items.map((session) => ({
          ...session,
          capabilities: capabilities(session, request),
        })),
      }
    }
    const items = await store.listSessions(projectId)
    return {
      sessions: await Promise.all(items.map(async (session) => ({
        ...session,
        activeRunStatus: (await store.getActiveRunBySession(session.id))?.status ?? null,
        capabilities: capabilities(session, request),
      }))),
    }
  })

  /** 当前路由默认可见；显式 all 才返回可按 ID 清理的历史会话。 */
  app.get('/v1/sessions/summary', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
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

  app.post('/v1/sessions', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) =>
    createSession(request, reply),
  )

  app.get('/v1/sessions/by-key', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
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
      capabilities: capabilities(session, request),
    }
  })

  app.get('/v1/sessions/:sessionId', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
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
      capabilities: capabilities(session, request),
    }
  })

  app.post('/v1/sessions/:sessionId', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string }
    await assertUpdateFullAccessPermission(request, sessionId, request.body)
    const expectedRevision = parseIfMatch(request)
    const session = await updateSessionSettings(store, sessionId, request.body, expectedRevision)
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND' })
    }
    setEntityTag(reply, session.revision)
    return { session }
  })

  app.delete('/v1/sessions/:sessionId', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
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

  /** 对话读取与诊断导出使用相同的会话归属、游标、锚点定位和提交水位。 */
  async function readConversationPage(request: FastifyRequest) {
    const { sessionId } = request.params as { sessionId: string }
    const query = request.query as { before?: unknown; after?: unknown; anchorRunId?: unknown; limit?: unknown }
    if ((query.before !== undefined && (typeof query.before !== 'string' || !query.before)) ||
        (query.after !== undefined && (typeof query.after !== 'string' || !query.after)) ||
        (query.anchorRunId !== undefined && (typeof query.anchorRunId !== 'string' || !query.anchorRunId.trim())) ||
        (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d*$/.test(query.limit)))) {
      throw Object.assign(new Error('Invalid conversation page parameters'), { code: 'INVALID_ARGUMENTS' })
    }
    const limit = query.limit === undefined ? 20 : Number(query.limit)
    const snapshot = (query.after !== undefined || query.anchorRunId !== undefined)
      ? await store.getConversationSnapshot(sessionId, query.before as string | undefined, limit, {
          ...(query.after !== undefined ? { after: query.after as string } : {}),
          ...(query.anchorRunId !== undefined ? { anchorRunId: (query.anchorRunId as string).trim() } : {}),
        })
      : await store.getConversationSnapshot(sessionId, query.before as string | undefined, limit)
    if (!snapshot) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    return snapshot
  }

  app.get('/v1/sessions/:sessionId/conversation', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<ConversationSnapshotResponse> => {
    reply.header('Cache-Control', 'no-store')
    const { includeStatistics } = request.query as { includeStatistics?: unknown }
    if (includeStatistics !== undefined && includeStatistics !== 'true' && includeStatistics !== 'false') {
      throw Object.assign(new Error('includeStatistics must be true or false'), { code: 'INVALID_ARGUMENTS' })
    }
    const snapshot = await readConversationPage(request)
    const { id: sessionId, agentId } = snapshot.session
    const skipStatistics = includeStatistics === 'false'
    const statistics = (skipStatistics ? undefined : await dependencies.telemetry?.sessionStatistics(agentId, sessionId))
      ?? emptyModelStatistics()
    return { sessionId, mode: snapshot.session.mode, runs: snapshot.runs.map((source) => projectConversationRun(source, snapshot.session)),
      activeRunId: snapshot.activeRunId, latestRecordId: snapshot.latestRecordId ?? '0', inputQueue: snapshot.inputQueue, currentTaskGroup: snapshot.currentTaskGroup,
      nextCursor: snapshot.nextCursor,
      ...(snapshot.prevCursor !== undefined ? { prevCursor: snapshot.prevCursor } : {}),
      ...(snapshot.isLatestPage !== undefined ? { isLatestPage: snapshot.isLatestPage } : {}),
      ...(skipStatistics ? { statisticsIncluded: false } : {}),
      contextUsage: { ...statistics.contextUsage, contextWindow: snapshot.contextWindow }, performance: statistics.performance,
      capabilities: capabilities(snapshot.session, request) }
  })

  /** 只定位 Session 归属，不构建历史快照；观察故障作为可重试错误返回。 */
  app.get('/v1/sessions/:sessionId/model-statistics', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<SessionModelStatisticsResponse> => {
    reply.header('Cache-Control', 'no-store')
    const { sessionId } = request.params as { sessionId: string }
    const session = await store.getSession(sessionId)
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    if (!dependencies.telemetry) throw Object.assign(new Error('TELEMETRY_UNAVAILABLE'), { code: 'TELEMETRY_UNAVAILABLE' })
    const statistics = await dependencies.telemetry.sessionStatistics(session.agentId, session.id, { throwOnError: true })
    return { sessionId: session.id, ...statistics }
  })

  app.get('/v1/sessions/:sessionId/diagnostics', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply): Promise<SessionDiagnosticPage> => {
    reply.header('Cache-Control', 'no-store')
    const snapshot = await readConversationPage(request)
    const { session } = snapshot
    const { id, agentId, projectId, title, status, mode, createdAt, channel } = session
    const agent = resolveAgent(agentId)
    const kind = parseSessionKey(session.sessionKey).kind
    const local = kind === 'local' || kind === 'automation'
    const workDirectory = session.workDirectory ?? null
    const project = local && workDirectory === null && projectId ? await store.getProject(projectId) : null
    const configuredWorkingDirectory = local
      ? workDirectory ?? (projectId ? project?.directory : agent?.workspace) ?? null
      : agent?.workspace ?? null
    return {
      version: 1, exportedAt: new Date().toISOString(), gatewayVersion,
      session: {
        id, agentId, projectId, title, status, mode, createdAt, channel, workDirectory, configuredWorkingDirectory,
        permissionMode: session.permissionMode ?? null,
        effectivePermissionMode: agent ? resolveSessionPermissionMode(session, agent) : session.permissionMode ?? null,
        modelId: (session.modelId ?? agent?.modelId) || null,
      },
      activeRunId: snapshot.activeRunId, nextCursor: snapshot.nextCursor,
      runs: snapshot.runs.map((source) => projectSessionDiagnosticRun(source, session)),
    }
  })

  app.get('/v1/sessions/:sessionId/messages', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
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

/** 按诊断字段白名单投影对话和调用，保留工具标识、授权及输出。 */
function projectSessionDiagnosticRun(source: ConversationRunSource, session: Session): SessionDiagnosticRun {
  const view = projectConversationRun(source, session)
  const { id, status, modelTurns, createdAt, updatedAt, effectiveAccessPolicy, errorReason, errorDetails } = source.run
  return {
    run: { id, status, modelTurns, createdAt, updatedAt, effectiveAccessPolicy, errorReason, errorDetails },
    origin: view.origin?.kind ?? null,
    messages: source.messages.filter((message) => message.role !== 'tool').map(({ id, role, content, toolCalls, createdAt }) =>
      ({ id, role, content, toolCalls, createdAt })),
    reasoning: view.blocks.flatMap((block) => block.type === 'reasoning' && !block.provisional ? [block.text] : []),
    interruptedText: view.interruptedText,
    tools: source.tools.map((tool) => {
      const { toolCallId, parentToolCallId, name, status, startedAt, finishedAt, mcpServerId, authorization, result } = tool
      return {
        toolCallId, parentToolCallId, name, status, startedAt, finishedAt, mcpServerId,
        extensionId: tool.extensionProvider?.extensionId ?? null,
        arguments: JSON.parse(tool.arguments) as unknown,
        authorization: authorization ? { mode: authorization.mode, action: authorization.action,
          source: authorization.source, reasons: authorization.reasons } : null,
        result: result ? { status: result.status, output: result.output, errorCode: result.errorCode,
          durationMs: result.durationMs, isTruncated: result.isTruncated } : null,
      }
    }),
  }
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
