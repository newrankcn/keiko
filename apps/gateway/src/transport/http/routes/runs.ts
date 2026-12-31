import { parseContentReferences, parseCommandSpans, parseChatAttachmentIds, parseQuestionResolution, resolveSessionPermissionMode } from '@keiko/protocol'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  AgentCatalog,
  AgentConfig,
  RunAdmissionOptions,
  Session,
  SessionStore,
  TaskRuntime,
} from '@keiko/protocol'
import { isPlanImplementationTarget, isRunTerminalStatus, parseSessionKey } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES, type ImplementSessionPlanResponse, type RunEventPage } from '@keiko/protocol/gateway'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import { isAllowedOrigin } from '../security.js'

function hasChatFullAccess(request: FastifyRequest): boolean {
  const principal = request.authPrincipal
  return Boolean(principal && principalHasPermission(principal, 'chat:full_access'))
}

function explicitFullAccessDenied(): Error {
  return Object.assign(new Error('当前会话显式设置为完全访问，账号缺少 chat:full_access 权限'), {
    code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
  })
}

/** 注册 Run 控制、状态查询与可续读 SSE；额外来源与 HTTP 共用已解析的启动白名单。 */
export function registerRunRoutes(
  app: FastifyInstance,
  dependencies: {
    store: SessionStore
    runtime: TaskRuntime
    plans?: import('@keiko/protocol').SessionPlanPort
    agentConfig?: AgentConfig
    agents?: AgentCatalog
    automations?: import('../../../infrastructure/automations/automation-service.js').AutomationService
  },
  allowedOrigins: readonly string[] = [],
): void {
  const { store, runtime } = dependencies

  /** 自动化恢复保留有效模式校验；普通聊天仅限制显式 Full 会话。 */
  const runAdmission = async (request: FastifyRequest, runId: string): Promise<RunAdmissionOptions | undefined> => {
    if (hasChatFullAccess(request)) return undefined
    const run = await store.getRun(runId)
    const session = run ? await store.getSession(run.sessionId) : null
    if (session && parseSessionKey(session.sessionKey).kind === 'automation') {
      const agent = dependencies.agents?.get(session.agentId)
        ?? (dependencies.agentConfig?.id === session.agentId ? dependencies.agentConfig : undefined)
      if (agent && resolveSessionPermissionMode(session, agent) === 'full') {
        throw Object.assign(new Error('当前自动化会话处于免审批 Full 模式，账号缺少 chat:full_access 权限'), {
          code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
        })
      }
      return undefined
    }
    if (session?.permissionMode === 'full') throw explicitFullAccessDenied()
    return { allowExplicitFullAccess: false }
  }

  /** 手动恢复自动化 Run 前继续复核规则状态与创建者权限。 */
  const assertAutomationRunResumable = async (runId: string): Promise<void> => {
    if (!dependencies.automations) return
    const run = await store.getRun(runId)
    if (!run || run.execution.origin.kind !== 'automation') return
    const verdict = await dependencies.automations.verifyRunResumeEligibility(run)
    if (!verdict.allowResume) {
      throw Object.assign(new Error(verdict.errorDetails ?? '自动化规则当前不允许继续执行'), {
        code: verdict.errorReason ?? 'AUTOMATION_STATE_CONFLICT',
      })
    }
  }

  let closing = false
  const streams = new Set<() => void>()
  app.addHook('preClose', async () => {
    closing = true
    for (const close of streams) close()
  })

  /** 聊天和卡片均读取真实会话；只有聊天入口可另行核准独立输出续聊。 */
  const requireSession = async (sessionId: string): Promise<Session> => {
    const session = await store.getSession(sessionId)
    if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND' })
    return session
  }

  const localAdmission = async (session: Session, allowExplicitFullAccess: boolean) => {
    if (!allowExplicitFullAccess && session.permissionMode === 'full') throw explicitFullAccessDenied()
    const sessionParts = parseSessionKey(session.sessionKey)
    await store.assertSessionUsable(session.id)
    if (sessionParts.kind !== 'local') {
      throw Object.assign(new Error('HTTP clients cannot drive external channel Sessions'), {
        code: 'SESSION_CHANNEL_MISMATCH',
      })
    }

    const baseSessionKey = session.sessionKey
    return { version: 1, runtimeKey: baseSessionKey, baseSessionKey, origin: { kind: 'local' } } as const
  }

  if (dependencies.plans) app.post<{ Params: { sessionId: string; planId: string } }>(
    '/v1/sessions/:sessionId/plans/:planId/implement', { config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
      const { sessionId, planId } = request.params
      const idempotencyKey = requireOperationKey(request)
      const body = request.body as { expectedRevision?: unknown } | undefined
      const target = { planId, revision: body?.expectedRevision }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !Object.hasOwn(body, 'expectedRevision') || !isPlanImplementationTarget(target)) {
        throw Object.assign(new Error('实施需要合法的方案 ID 和 expectedRevision'), { code: 'INVALID_ARGUMENTS' })
      }
      const allowExplicitFullAccess = hasChatFullAccess(request)
      const execution = await localAdmission(await requireSession(sessionId), allowExplicitFullAccess)
      // 读取与核版必须在 Runtime 幂等合并之后，避免重放已受理请求时误用新修订。
      const run = await runtime.start({ sessionId, input: '', idempotencyKey, planImplementation: target, execution, allowExplicitFullAccess })
      const session = await store.getSession(sessionId)
      if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
      return reply.status(202).send({ run, session } satisfies ImplementSessionPlanResponse)
    },
  )

  app.post('/v1/sessions/:sessionId/runs', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = request.params as { sessionId: string }
    const idempotencyKey = requireOperationKey(request)

    const body = request.body as { input?: unknown; attachmentIds?: unknown; references?: unknown; commandSpans?: unknown } | undefined
    if (
      !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'input' && key !== 'attachmentIds' && key !== 'references' && key !== 'commandSpans') ||
      typeof body.input !== 'string'
    ) {
      const err = new Error('input string is required in request body')
      ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
      throw err
    }

    const session = await requireSession(sessionId)
    if (parseSessionKey(session.sessionKey).kind === 'automation' && dependencies.automations) {
      if (Object.keys(body).length !== 1) {
        throw Object.assign(new Error('自动化续聊仅接受文字，不支持附件、引用或命令标签'), { code: 'INVALID_ARGUMENTS' })
      }
      const run = await dependencies.automations.startFollowup(request.authPrincipal, session, body.input, idempotencyKey)
      return reply.status(202).send({ run })
    }

    const attachmentIds = parseChatAttachmentIds(body.attachmentIds)
    const commandSpans = parseCommandSpans(body.input, body.commandSpans)
    const references = parseContentReferences(body.references, body.input, commandSpans)
    if (!body.input.trim() && !attachmentIds.length && !references.length) throw Object.assign(new Error('请输入文字、添加附件或引用内容'), { code: 'INVALID_ARGUMENTS' })
    const allowExplicitFullAccess = hasChatFullAccess(request)
    const execution = await localAdmission(session, allowExplicitFullAccess)
    const runHandle = await runtime.start({
      sessionId,
      input: body.input,
      attachmentIds,
      references,
      commandSpans,
      idempotencyKey,
      execution,
      allowExplicitFullAccess,
    })

    reply.status(202).send({ run: runHandle })
  })

  app.post('/v1/runs/:runId/input', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { runId } = request.params as { runId: string }
    const idempotencyKey = requireOperationKey(request)
    const body = request.body as { input?: unknown; attachmentIds?: unknown; references?: unknown; commandSpans?: unknown } | undefined
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.input !== 'string' ||
        Object.keys(body).some((key) => key !== 'input' && key !== 'attachmentIds' && key !== 'references' && key !== 'commandSpans')) {
      throw Object.assign(new Error('input string is required'), { code: 'INVALID_ARGUMENTS' })
    }
    const admission = await runAdmission(request, runId)
    const commandSpans = body.commandSpans === undefined ? undefined : parseCommandSpans(body.input, body.commandSpans)
    const handle = await runtime.reopen(runId, { kind: 'edit', input: body.input, idempotencyKey,
      ...(body.attachmentIds !== undefined ? { attachmentIds: parseChatAttachmentIds(body.attachmentIds) } : {}),
      ...(commandSpans !== undefined ? { commandSpans } : {}),
      ...(body.references !== undefined ? { references: parseContentReferences(body.references, body.input, commandSpans) } : {}) }, admission)
    return reply.status(202).send({ run: handle })
  })

  app.post('/v1/runs/:runId/continue', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { runId } = request.params as { runId: string }
    const idempotencyKey = requireOperationKey(request)
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) {
      throw Object.assign(new Error('Continue accepts no input body'), { code: 'INVALID_ARGUMENTS' })
    }
    const admission = await runAdmission(request, runId)
    return reply.status(202).send({ run: await runtime.reopen(runId, { kind: 'continue', idempotencyKey }, admission) })
  })

  app.get('/v1/runs/:runId', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const { runId } = request.params as { runId: string }
    const run = await store.getRun(runId)
    if (!run) {
      const err = new Error(`Run not found: ${runId}`)
      ;(err as Error & { code: string }).code = 'RUN_NOT_FOUND'
      throw err
    }

    const pendingApproval =
      run.status === 'waiting_approval' ? await store.getPendingApprovalByRun(runId) : null
    const pendingQuestion = run.status === 'waiting_input' ? await store.getPendingQuestionByRun(runId) : null
    return { run, pendingApproval, pendingQuestion }
  })

  app.post('/v1/runs/:runId/questions/:questionId/answer', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest) => {
    const { runId, questionId } = request.params as { runId: string; questionId: string }
    const question = await store.getQuestion(runId, questionId)
    if (!question) throw Object.assign(new Error('问题不存在'), { code: 'QUESTION_NOT_FOUND' })
    if ((await store.getRun(runId))?.execution.origin.kind === 'automation') {
      throw Object.assign(new Error('自动化执行不等待人工答复'), { code: GATEWAY_ERROR_CODES.AUTOMATION_STATE_CONFLICT })
    }
    const resolution = parseQuestionResolution(question, request.body)
    const resolved = await store.resolveQuestionAtomic(runId, questionId, resolution)
    // 重启后保持 waiting_input 的任务不常驻内存轮询器，回答落库后主动唤醒执行器接续上下文。
    void runtime.resume(runId).catch((err) => {
      app.log.warn({ err }, `Failed to resume run ${runId} after question answer`)
    })
    return { question: resolved }
  })

  app.post('/v1/runs/:runId/cancel', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest) => {
    const { runId } = request.params as { runId: string }
    const handle = await runtime.cancel(runId)
    return { run: handle }
  })

  app.post('/v1/runs/:runId/resume', { config: { requiredPermission: 'chat:write' } }, async (request: FastifyRequest) => {
    const { runId } = request.params as { runId: string }
    const admission = await runAdmission(request, runId)
    await assertAutomationRunResumable(runId)
    const handle = await runtime.resume(runId, admission)
    return { run: handle }
  })

  app.get('/v1/runs/:runId/events', { config: { authenticatedOnly: true } }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { runId } = request.params as { runId: string }
    const query = request.query as { after?: string; limit?: string }

    const run = await store.getRunState(runId)
    if (!run) {
      const err = new Error(`Run not found: ${runId}`)
      ;(err as Error & { code: string }).code = 'RUN_NOT_FOUND'
      throw err
    }

    const lastEventIdHeader = request.headers['last-event-id'] as string | undefined
    const afterSeq = parseEventCursor(lastEventIdHeader || query.after)
    const lastEventSeq = await store.getLastEventSeq(runId)
    if (afterSeq > lastEventSeq) {
      const err = new Error(`Event cursor ${afterSeq} is beyond the latest event ${lastEventSeq}`)
      ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
      throw err
    }

    // 同一事件端点支持短请求分页，后台适配器不必持有 SSE 长连接或另一份投递事实。
    if (request.headers.accept === 'application/json') {
      const limit = query.limit === undefined ? 50 : Number(query.limit)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw Object.assign(new Error('limit must be an integer from 1 to 100'), { code: 'INVALID_ARGUMENTS' })
      }
      const events = await store.getEvents(runId, afterSeq, limit)
      const nextCursor = events.at(-1)?.seq ?? afterSeq
      const current = await store.getRunState(runId)
      const page: RunEventPage = {
        events,
        tools: await store.listToolInvocationsByRun(runId),
        nextCursor,
        done: Boolean(current && isRunTerminalStatus(current.status) && nextCursor >= await store.getLastEventSeq(runId)),
      }
      reply.header('Cache-Control', 'no-store')
      return page
    }

    const originHeader = request.headers.origin as string | undefined
    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    }
    if (originHeader && isAllowedOrigin(originHeader, allowedOrigins)) {
      sseHeaders['Access-Control-Allow-Origin'] = originHeader
    }

    if (closing) {
      throw Object.assign(new Error('Gateway is closing'), { code: 'GATEWAY_NOT_READY' })
    }
    reply.hijack()
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined && name.toLowerCase() !== 'connection') reply.raw.setHeader(name, value)
    }
    reply.raw.writeHead(200, sseHeaders)
    reply.raw.flushHeaders()

    let currentCursor = afterSeq
    let isClientClosed = false
    let notified = false
    let wake: (() => void) | undefined
    // 注册先于首次补读；事务提交只唤醒，数据仍从持久游标读取。
    const unsubscribe = store.subscribeEvents(run.agentId, () => { notified = true; wake?.() })
    const closeStream = () => {
      isClientClosed = true
      wake?.()
      reply.raw.end()
    }
    streams.add(closeStream)
    reply.raw.once('close', closeStream)

    try {
      while (!isClientClosed) {
        notified = false
        const events = await store.getEvents(runId, currentCursor, 50)
        for (const event of events) {
          if (isClientClosed) return
          await writeSseEvent(reply, event)
          currentCursor = event.seq
        }

        if (isClientClosed) return
        const currentRunState = await store.getRunState(runId)
        if (isClientClosed) return
        if (currentRunState && isRunTerminalStatus(currentRunState.status)) {
          // 终态可能在读取本批次期间提交；继续排空全部已持久化事件，不能截断续读。
          const latestSeq = await store.getLastEventSeq(runId)
          if (currentCursor < latestSeq) continue
          reply.raw.end()
          return
        }

        if (events.length === 50 || notified) continue
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); wake = undefined; resolve() }
          const timer = setTimeout(done, 2_000)
          wake = done
          if (notified || isClientClosed) done()
        })
      }
    } finally {
      unsubscribe()
      wake?.()
      streams.delete(closeStream)
      reply.raw.removeListener('close', closeStream)
    }
  })
}

async function writeSseEvent(
  reply: FastifyReply,
  event: { runId: string; seq: number; type: string; timestamp: string; data: unknown },
): Promise<void> {
  if (reply.raw.destroyed || reply.raw.writableEnded) return
  if (reply.raw.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) return
  // 慢客户端只保留当前事件的发送缓冲；断开和关闭都会释放等待。
  await new Promise<void>((resolve) => {
    const done = () => { reply.raw.removeListener('drain', done); reply.raw.removeListener('close', done); resolve() }
    reply.raw.once('drain', done)
    reply.raw.once('close', done)
    if (reply.raw.destroyed || reply.raw.writableEnded) done()
  })
}

function parseEventCursor(value: string | undefined): number {
  if (value === undefined || value === '') return 0
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    const err = new Error(`Invalid event cursor: ${value}`)
    ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
    throw err
  }
  const cursor = Number(value)
  if (!Number.isSafeInteger(cursor)) {
    const err = new Error(`Event cursor is out of range: ${value}`)
    ;(err as Error & { code: string }).code = 'INVALID_ARGUMENTS'
    throw err
  }
  return cursor
}

/** 直发、实施、编辑和继续必须带幂等键，避免网络重试重复执行。 */
function requireOperationKey(request: FastifyRequest): string {
  const key = request.headers['idempotency-key']
  if (typeof key !== 'string' || !key.trim()) throw Object.assign(new Error('Idempotency-Key header is required'), { code: 'MISSING_IDEMPOTENCY_KEY' })
  return key
}
