import { parseSessionInputPayload, type SessionStore } from '@keiko/protocol'
import type { FastifyInstance } from 'fastify'
import type { SessionInputService } from '../../../infrastructure/session-input-service.js'
import { isAllowedOrigin } from '../security.js'

/** 输入 SSE 订阅先于快照读取，重连获得完整状态；额外来源共用 HTTP 启动白名单。 */
export function registerSessionInputRoutes(app: FastifyInstance, inputs: SessionInputService, store: SessionStore, allowedOrigins: readonly string[] = []): void {
  let closing = false
  const streams = new Set<() => void>()
  app.addHook('preClose', async () => { closing = true; for (const close of streams) close() })
  app.get('/v1/sessions/:sessionId/inputs', async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string }
    const snapshot = await inputs.snapshot(sessionId)
    if (!request.headers.accept?.includes('text/event-stream')) return { queue: snapshot }
    const session = await store.getSession(sessionId)
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    if (closing) throw Object.assign(new Error('Gateway is closing'), { code: 'GATEWAY_NOT_READY' })
    const headers: Record<string, string> = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' }
    if (request.headers.origin && isAllowedOrigin(request.headers.origin, allowedOrigins)) headers['Access-Control-Allow-Origin'] = request.headers.origin
    reply.raw.writeHead(200, headers)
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
          const queue = await inputs.snapshot(sessionId)
          const current = JSON.stringify([queue.revision, queue.activeRunId])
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
  app.post('/v1/sessions/:sessionId/inputs', async (request, reply) => {
    const { sessionId } = request.params as { sessionId: string }
    const key = request.headers['idempotency-key']
    if (typeof key !== 'string' || !key.trim()) throw Object.assign(new Error('Idempotency-Key is required'), { code: 'MISSING_IDEMPOTENCY_KEY' })
    const inputRef = await inputs.submit(sessionId, parseSessionInputPayload(request.body), key)
    return reply.status(202).send({ inputRef, queue: await inputs.snapshot(sessionId) })
  })
  app.post('/v1/sessions/:sessionId/inputs/:inputRef', async (request) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision', 'input', 'attachmentIds', 'references'])
    const { revision, ...payload } = body
    await inputs.edit(sessionId, inputRef, version(revision), parseSessionInputPayload(payload))
    return { queue: await inputs.snapshot(sessionId) }
  })
  app.delete('/v1/sessions/:sessionId/inputs/:inputRef', async (request) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision'])
    await inputs.cancel(sessionId, inputRef, version(body.revision))
    return { queue: await inputs.snapshot(sessionId) }
  })
  app.post('/v1/sessions/:sessionId/inputs/:inputRef/steer', async (request, reply) => {
    const { sessionId, inputRef } = request.params as { sessionId: string; inputRef: string }
    const body = object(request.body, ['revision', 'runId'])
    if (typeof body.runId !== 'string' || !body.runId) throw invalid()
    await inputs.steer(sessionId, inputRef, version(body.revision), body.runId)
    return reply.status(202).send({ queue: await inputs.snapshot(sessionId) })
  })
  app.post('/v1/sessions/:sessionId/inputs/resume', async (request) => {
    const { sessionId } = request.params as { sessionId: string }
    if (request.body !== undefined) object(request.body, [])
    await inputs.resumeQueue(sessionId)
    return { queue: await inputs.snapshot(sessionId) }
  })
}
function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) throw invalid()
  return value as Record<string, unknown>
}
function version(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) <= 0) throw invalid(); return Number(value) }
function invalid(): Error { return Object.assign(new Error('待发送消息参数无效'), { code: 'INVALID_ARGUMENTS' }) }
