import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { performance } from 'node:perf_hooks'
import { gatewayRoutePath } from './request-path.js'
import { describeLogError, redactSensitiveText, type FileLogger } from '../../infrastructure/file-logger.js'
import {
  gatewaySuccess,
  getGatewayHttpError,
  getGatewayHttpErrorName,
  isGatewayResponse,
  type GatewayErrorData,
  type GatewayResponse,
} from '@keiko/protocol/gateway'

/** 内部异常保留领域标识；仅向 HTTP 交付已登记的数字码及必要诊断。 */
function failure(name: string, message?: string, data: GatewayErrorData | null = null): GatewayResponse<GatewayErrorData | null> {
  const definition = getGatewayHttpError(name)
  const known = getGatewayHttpErrorName(definition.code) === name
  return {
    code: definition.code,
    data,
    msg: known && !name.startsWith('EXTENSION_') && message && message !== name ? message : definition.message,
  }
}

/** 将 Fastify 解析错误映射为固定业务码，并区分上传入口的大小限制。 */
function errorName(error: FastifyError, request: FastifyRequest): string {
  if (error.message === 'CORS Not Allowed') return 'FORBIDDEN_CORS'
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    const route = gatewayRoutePath(request)
    if (route === '/v1/file-manager/uploads') return 'UPLOAD_TOO_LARGE'
    return route === '/v1/sessions/:sessionId/attachments' ? 'ATTACHMENT_TOO_LARGE' : 'REQUEST_TOO_LARGE'
  }
  if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return 'UNSUPPORTED_MEDIA_TYPE'
  if (error.code === 'FST_ERR_VALIDATION') return 'INVALID_ARGUMENTS'
  if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') return 'INVALID_JSON'
  if (error.code?.startsWith('FST_') && error.statusCode && error.statusCode >= 400 && error.statusCode < 500) return 'HTTP_REQUEST_ERROR'
  if (error.code === 'API_VERSION_UNSUPPORTED') return 'EXTENSION_API_INCOMPATIBLE'
  if (gatewayRoutePath(request) === '/v1/extensions/install') {
    if (error.code === 'EXTENSION_MANIFEST_INVALID') return 'EXTENSION_MANIFEST_INVALID'
    const name = error.code || 'INTERNAL_ERROR'
    return name !== 'INTERNAL_ERROR' && getGatewayHttpErrorName(getGatewayHttpError(name).code) === name ? name : 'EXTENSION_INSTALL_FAILED'
  }
  if (error instanceof SyntaxError) return 'INVALID_JSON'
  return error.code || 'INTERNAL_ERROR'
}

/** 安装、配置和版本诊断保留有界原因，不返回异常栈或凭据。 */
function extensionDiagnosticMessage(error: FastifyError, name: string): string {
  const summary = getGatewayHttpError(name).message
  const detail = error.message && error.message !== error.code && error.message !== summary ? error.message : ''
  const originalCode = error.code && error.code !== name ? `[${error.code}]` : ''
  const diagnostic = redactSensitiveText([originalCode, detail].filter(Boolean).join(' ')).trim().slice(0, 8000)
  return diagnostic ? `${summary}：${diagnostic}` : summary
}

/** 只提取公开附加信息，修订冲突与 Skill 诊断不能在包络切换时丢失。 */
function errorData(value: GatewayErrorData): GatewayErrorData | null {
  const data: GatewayErrorData = {}
  if (value.diagnostics) data.diagnostics = value.diagnostics
  if (value.unavailableAttachmentIds?.length) data.unavailableAttachmentIds = value.unavailableAttachmentIds
  if (value.settingsRevision) data.settingsRevision = value.settingsRevision
  if (value.currentRevision) data.currentRevision = value.currentRevision
  if (value.job) data.job = value.job
  if (typeof value.operationId === 'string') data.operationId = value.operationId
  return Object.keys(data).length ? data : null
}

/**
 * 普通对象统一在序列化前包装；Buffer、字符串、SSE 和 HEAD 的原始内容由 Fastify 处理。
 * 所有失败共享请求 ID 和文件日志；只记录路由模板、定位标识及脱敏异常，不采集请求正文。
 */
export function registerGatewayResponses(app: FastifyInstance, logger?: Pick<FileLogger, 'log'>): void {
  const startedAt = new WeakMap<FastifyRequest, number>()
  const logged = new WeakSet<FastifyRequest>()
  const logFailure = (request: FastifyRequest, status: number, responseCode?: number, cause?: FastifyError) => {
    if (logged.has(request)) return
    logged.add(request)
    const resourceIds: Record<string, string> = {}
    const params = request.params as Record<string, unknown> | undefined
    for (const key of ['id', 'extensionId', 'operationId', 'runId', 'sessionId', 'agentId', 'projectId']) {
      const value = params?.[key]
      if (typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)) resourceIds[key] = value
    }
    const client = request.headers['x-keiko-client']
    try {
      logger?.log(status >= 500 || status < 400 ? 'error' : 'warn', 'HTTP', 'http.request.failed', {
        requestId: request.id, method: request.method, route: gatewayRoutePath(request) ?? '(unmatched)', status,
        responseCode: responseCode ?? null, code: responseCode === undefined ? null : getGatewayHttpErrorName(responseCode) ?? null,
        source: client === 'web' || client === 'cli' ? client : 'api',
        actorId: request.authPrincipal?.userId ?? null,
        resourceIds,
        durationMs: Math.max(0, performance.now() - (startedAt.get(request) ?? performance.now())),
        ...(cause ? { error: describeLogError(cause) } : {}),
      })
    } catch { /* 诊断回调失败不能替换原 HTTP 错误。 */ }
  }
  app.addHook('onRequest', async (request, reply) => {
    startedAt.set(request, performance.now())
    reply.header('X-Keiko-Request-Id', request.id)
  })
  app.addHook('preSerialization', async (request, reply, payload: unknown) => {
    const response = isGatewayResponse(payload) ? payload : reply.statusCode < 400 ? gatewaySuccess(payload) : failure('INTERNAL_ERROR')
    if (reply.statusCode >= 400 || response.code !== 0) {
      response.data = { ...(response.data && typeof response.data === 'object' && !Array.isArray(response.data) ? response.data : {}), requestId: request.id }
      logFailure(request, reply.statusCode, response.code)
    }
    return response
  })
  app.addHook('onResponse', async (request, reply) => {
    // 原始字符串、流和 HEAD 不经过 preSerialization，仍须覆盖显式失败响应。
    if (reply.statusCode >= 400) logFailure(request, reply.statusCode)
  })

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const name = errorName(error, request)
    const status = name === 'HTTP_REQUEST_ERROR' ? error.statusCode! : getGatewayHttpError(name).status
    const message = name === 'UPLOAD_TOO_LARGE' ? getGatewayHttpError(name).message : error.message
    const response = failure(name, message, errorData(error as FastifyError & GatewayErrorData))
    if (name === 'EXTENSION_CONFIG_INCOMPATIBLE' || name === 'EXTENSION_API_INCOMPATIBLE' || gatewayRoutePath(request) === '/v1/extensions/install' && name.startsWith('EXTENSION_')) {
      response.msg = extensionDiagnosticMessage(error, name)
    }
    logFailure(request, status, response.code, error)
    return reply.status(status).send(response)
  })

  app.setNotFoundHandler((_request, reply) => reply.status(404).send(failure('ROUTE_NOT_FOUND')))
}
