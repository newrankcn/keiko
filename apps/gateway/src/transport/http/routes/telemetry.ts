import type { FastifyInstance } from 'fastify'
import { gatewayRoutePath } from '../request-path.js'
import type { SessionStore, TelemetryPort, TelemetryQuery, TelemetrySpanHandle, TraceQueryPort } from '@keiko/protocol'

/** 实例级观测管理与 Run 范围读取，沿用服务器已有认证和标准响应。 */
export function registerTelemetryRoutes(app: FastifyInstance, telemetry: TelemetryPort & TraceQueryPort, store: SessionStore): void {
  const spans = new WeakMap<object, TelemetrySpanHandle>()
  app.addHook('onRequest', (request, _reply, done) => {
    const path = gatewayRoutePath(request) ?? ''
    if (!path.startsWith('/v1/') || path === '/v1/gateway/status' || request.routeOptions.config.publicExtensionAsset ||
        path === '/v1/sessions/:sessionId/model-statistics' || /^\/v1\/system\/(?:telemetry|traces)(?:\/|$)/.test(path) ||
        /^\/v1\/runs\/[^/]+\/traces$/.test(path)) { done(); return }
    const route = gatewayRoutePath(request)
    const span = telemetry.startSpan(`${request.method}${route ? ` ${route}` : ''}`, { kind: 'SERVER', scope: 'keiko.gateway.http', parent: telemetry.currentContext() ?? null,
      attributes: { 'http.request.method': request.method, ...(route ? { 'http.route': route } : {}) } })
    spans.set(request, span)
    // SSE hijack 不保证触发 onResponse；连接真正结束时也必须收口。
    _reply.raw.once('close', () => { const current = spans.get(request); current?.setAttributes({ 'http.response.status_code': _reply.statusCode }); current?.end(_reply.statusCode >= 500 ? 'ERROR' : 'UNSET'); spans.delete(request) })
    span.run(done)
  })
  app.addHook('onResponse', async (request, reply) => {
    const span = spans.get(request)
    if (!span) return
    span.setAttributes({ 'http.response.status_code': reply.statusCode }); span.end(reply.statusCode >= 500 ? 'ERROR' : 'UNSET'); spans.delete(request)
  })
  app.addHook('onRequestAbort', async (request) => { spans.get(request)?.end('UNSET', 'HTTP_REQUEST_ABORTED'); spans.delete(request) })

  app.addHook('onSend', async (request, reply, payload) => {
    const route = gatewayRoutePath(request)
    if (route?.startsWith('/v1/system/traces') || route === '/v1/system/telemetry' || route === '/v1/runs/:runId/traces') reply.header('Cache-Control', 'no-store')
    return payload
  })
  app.get('/v1/system/telemetry', { config: { authenticatedOnly: true } }, async () => telemetry.status())
  app.get('/v1/system/traces', { config: { authenticatedOnly: true } }, async (request) => telemetry.list(parseQuery(request.query)))
  app.get('/v1/system/traces/:traceId', { config: { authenticatedOnly: true } }, async (request) => {
    const { traceId } = request.params as { traceId: string }
    const input = parseQuery(request.query, ['cursor', 'limit', 'runId'])
    if (input.runId) await requireRun(store, input.runId)
    const page = await telemetry.getTrace(traceId, input.cursor, input.limit, input.runId)
    if (!page) throw Object.assign(new Error('Trace not found'), { code: 'TRACE_NOT_FOUND' })
    return page
  })
  app.get('/v1/system/traces/:traceId/spans/:spanId/events', { config: { authenticatedOnly: true } }, async (request) => {
    const { traceId, spanId } = request.params as { traceId: string; spanId: string }
    const query = request.query as Record<string, unknown>
    if (Object.keys(query).some((key) => key !== 'after' && key !== 'limit')) invalid()
    const page = await telemetry.getEvents(traceId, spanId, integer(query.after, 0), integer(query.limit, 1))
    if (!page) throw Object.assign(new Error('Span not found'), { code: 'TRACE_NOT_FOUND' })
    return page
  })
  app.get('/v1/runs/:runId/traces', { config: { authenticatedOnly: true } }, async (request) => {
    const { runId } = request.params as { runId: string }
    await requireRun(store, runId)
    return telemetry.list({ ...parseQuery(request.query, ['cursor', 'limit']), runId })
  })
  app.delete('/v1/system/traces', { config: { requiredPermission: 'system:manage' } }, async () => { await telemetry.clear(); return null })
}

function parseQuery(value: unknown, allowed = ['from', 'to', 'agentId', 'sessionId', 'runId', 'modelAttemptId', 'toolCallId', 'extensionId', 'extensionRequestId', 'spanName', 'errorsOnly', 'cursor', 'limit']): TelemetryQuery {
  const input = value as Record<string, unknown>
  if (!input || typeof input !== 'object' || Object.keys(input).some((key) => !allowed.includes(key))) invalid()
  const result: TelemetryQuery = {}
  for (const key of ['agentId', 'sessionId', 'runId', 'modelAttemptId', 'toolCallId', 'extensionId', 'extensionRequestId', 'spanName', 'cursor'] as const) {
    if (input[key] !== undefined) { if (typeof input[key] !== 'string' || !input[key]) invalid(); result[key] = input[key] as string }
  }
  for (const key of ['from', 'to', 'limit'] as const) { const parsed = integer(input[key], key === 'limit' ? 1 : 0); if (parsed !== undefined) result[key] = parsed }
  if (input.errorsOnly !== undefined) { if (input.errorsOnly !== 'true' && input.errorsOnly !== 'false') invalid(); result.errorsOnly = input.errorsOnly === 'true' }
  return result
}
function integer(value: unknown, minimum: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) invalid()
  return Number(value)
}
function invalid(): never { throw Object.assign(new Error('Invalid telemetry query'), { code: 'INVALID_ARGUMENTS' }) }

/** 实体入口先核对 owner 与 Session 生命周期，系统入口独立查询留存观察。 */
async function requireRun(store: SessionStore, runId: string): Promise<void> {
  const run = await store.getRun(runId)
  if (!run) throw Object.assign(new Error('Run not found'), { code: 'RUN_NOT_FOUND' })
  await store.assertSessionUsable(run.sessionId)
}
