import { parseSessionInputPayload, resolveSessionPermissionMode, type AgentCatalog, type AgentConfig, type SessionStore } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import type { SessionInputService } from '../../../infrastructure/session-input-service.js'
import { isAllowedOrigin } from '../security.js'

/** 输入 SSE 订阅先于快照读取，重连获得完整状态；额外来源共用 HTTP 启动白名单。 */
export function registerSessionInputRoutes(
  app: FastifyInstance,
  inputs: SessionInputService,
  store: SessionStore,
  allowedOrigins: readonly string[] = [],
  agentSource?: { agentConfig?: AgentConfig; agents?: AgentCatalog },
): void {
  /** 阻止无 chat:full_access 的主体在有效模式为 full 的既有会话上投递、编辑、引导或恢复排队执行。 */
  const assertSessionFullAccessAllowed = async (request: FastifyRequest, sessionId: string): Promise<void> => {
    if (request.authPrincipal && principalHasPermission(request.authPrincipal, 'chat:full_access')) return
    const session = await store.getSession(sessionId)
    if (!session) return
    const agent = agentSource?.agents?.get(session.agentId)
      ?? (agentSource?.agentConfig?.id === session.agentId ? agentSource.agentConfig : undefined)
    if (agent && resolveSessionPermissionMode(session, agent) === 'full') {
      throw Object.assign(new Error('当前会话处于免审批 Full 模式，账号缺少 chat:full_access 权限，请先将权限模式切换为自动访问'), {
        code: GATEWAY_ERROR_CODES.PERMISSION_DENIED,
      })
    }
  }
  let closing = false
  const streams = new Set<() => void>()
  app.addHook('preClose', async () => { closing = true; for (const close of streams) close() })
  app.get('/v1/sessions/:sessionId/reply-targets', { config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { sessionId } = request.params as { sessionId: string }
    const principal = request.authPrincipal
    if (!principal || !principalHasPermission(principal, 'channel:reply')) throw replyDenied()
    return { targets: await inputs.replyTargets(sessionId, principal.userId) }
  })
  app.get('/v1/sessions/:sessionId/inputs', { config: { authenticatedOnly: true } }, async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string }
    const snapshot = await inputs.snapshot(sessionId, true)
    if (!request.headers.accept?.includes('text/event-stream')) return { queue: snapshot }
    const session = await store.getSession(sessionId)
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    if (closing) throw Object.assign(new Error('Gateway is closing'), { code: 'GATEWAY_NOT_READY' })
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    }
    if (request.headers.origin && isAllowedOrigin(request.headers.origin, allowedOrigins)) headers['Access-Control-Allow-Origin'] = request.headers.origin
    reply.hijack()
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined && name.toLowerCase() !== 'connection') reply.raw.setHeader(name, value)
    }
    reply.raw.writeHead(200, headers)
    reply.raw.flushHeaders()
    let stopped = false, notified = true, fingerprint = ''
    let wake: (() => void) | undefined
    const unsubscribe = store.subscribeEvents(session.agentId, () => { notified = true; wake?.() })
    const close = () => { stopped = true; wake?.(); reply.raw.end() }
    streams.add(close)
    reply.raw.once('close', close)
    try {
      while (!stopped) {
        if (notified) {
          notified = false
          const queue = await inputs.snapshot(sessionId, true)
          const current = JSON.stringify([queue.revision, queue.activeRunId, queue.latestRunId, queue.replies])
          if (current !== fingerprint) {
            fingerprint = current
            if (!reply.raw.write(`event: session.inputs\ndata: ${JSON.stringify(queue)}\n\n`)) {
              await new Promise<void>((resolve) => {
                const done = () => { reply.raw.removeListener('drain', done); reply.raw.removeListener('close', done); resolve() }
                reply.raw.once('drain', done); reply.raw.once('close', done)
                if (stopped || reply.raw.destroyed) done()
              })
            }
          }
          if (notified) continue
        }
        if (stopped) break
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); wake = undefined; resolve() }
          const timer = setTimeout(done, 15_000)
          wake = done
          if (notified || stopped) done()
        })
        if (!notified && !stopped) reply.raw.write(': keep-alive\n\n')
      }
    } catch { close() }
    finally { unsubscribe(); streams.delete(close); reply.raw.removeListener('close', close); wake?.() }
  })
  app.post('/v1/sessions/:sessionId/inputs', { config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string }
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string' || !key.trim()) throw Object.assign(new Error('Idempotency-Key is required'), { code: 'MISSING_IDEMPOTENCY_KEY' })
    await assertSessionFullAccessAllowed(request, sessionId)
    const { targetInboxId, ...payload } = object(request.body, ['input', 'attachmentIds', 'references', 'commandSpans', 'targetInboxId'])
    const principal = request.authPrincipal
    if (targetInboxId !== undefined) {
      if (typeof targetInboxId !== 'string' || !targetInboxId.trim()) throw invalid()
      if (!principal || !principalHasPermission(principal, 'channel:reply')) throw replyDenied()
    }
    const inputRef = await inputs.submit(sessionId, parseSessionInputPayload(payload), key, principal ? {
      kind: 'web', operatorId: principal.userId, ...(typeof targetInboxId === 'string' ? { targetInboxId } : {}),
    } : undefined)
    return reply.status(202).send({ inputRef, queue: await inputs.snapshot(sessionId, true) })
  })
  app.post('/v1/sessions/:sessionId/inputs/:inputRef', { config: { requiredPermission: 'chat:write' } }, async (request) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision', 'input', 'attachmentIds', 'references', 'commandSpans'])
    const { revision, ...payload } = body
    await assertSessionFullAccessAllowed(request, sessionId)
    await inputs.edit(sessionId, inputRef, version(revision), parseSessionInputPayload(payload), request.authPrincipal?.userId)
    return { queue: await inputs.snapshot(sessionId, true) }
  })
  app.delete('/v1/sessions/:sessionId/inputs/:inputRef', { config: { requiredPermission: 'chat:write' } }, async (request) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision'])
    await inputs.cancel(sessionId, inputRef, version(body.revision), request.authPrincipal?.userId)
    return { queue: await inputs.snapshot(sessionId, true) }
  })
  app.post('/v1/sessions/:sessionId/inputs/:inputRef/steer', { config: { requiredPermission: 'chat:write' } }, async (request, reply) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision', 'runId'])
    if (typeof body.runId !== 'string' || !body.runId) throw invalid()
    await assertSessionFullAccessAllowed(request, sessionId)
    await inputs.steer(sessionId, inputRef, version(body.revision), body.runId)
    return reply.status(202).send({ queue: await inputs.snapshot(sessionId) })
  })
  app.post('/v1/sessions/:sessionId/inputs/resume', { config: { requiredPermission: 'chat:write' } }, async (request) => {
    const { sessionId } = request.params as { sessionId: string }
    if (request.body !== undefined) object(request.body, [])
    await assertSessionFullAccessAllowed(request, sessionId)
    await inputs.resumeQueue(sessionId, request.authPrincipal?.userId)
    return { queue: await inputs.snapshot(sessionId, true) }
  })
}
function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) throw invalid()
  return value as Record<string, unknown>
}
function version(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) <= 0) throw invalid(); return Number(value) }
function invalid(): Error { return Object.assign(new Error('待发送消息参数无效'), { code: 'INVALID_ARGUMENTS' }) }
function replyDenied(): Error {
  return Object.assign(new Error('当前账号没有同步回复至渠道的权限'), { code: GATEWAY_ERROR_CODES.PERMISSION_DENIED })
}
