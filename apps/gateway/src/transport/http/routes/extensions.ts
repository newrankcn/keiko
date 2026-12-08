import { isKeikoError } from '@keiko/protocol/extension'
import { gatewaySuccess } from '@keiko/protocol/gateway'
import { performance } from 'node:perf_hooks'
import type { FastifyInstance } from 'fastify'
import { assertJsonValue, type ExtensionClientCallRequest, type ExtensionInstallRequest, type ExtensionSettingsPatch, type ExtensionHostRestartRequest } from '@keiko/protocol/extension/host'
import type { ExtensionManager } from '../../../infrastructure/extension-manager.js'
import { extensionError } from '../../../infrastructure/extension-artifacts.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

/** 管理和业务桥均保持 Bearer 认证；只有准确资源路由标为 publicExtensionAsset。 */
export function registerExtensionRoutes(app: FastifyInstance, manager: ExtensionManager): void {
  const receivedAt = new WeakMap<object, number>()
  const manage = { config: { requiredPermission: 'extension:manage' as const } }
  app.get('/v1/extensions', manage, (_request, reply) => {
    const list = manager.list()
    setEntityTag(reply, list.settingsRevision)
    return list
  })
  app.get('/v1/extensions/client-catalog', { config: { authenticatedOnly: true } }, () => manager.catalog())
  app.get('/v1/extensions/:id', manage, (request, reply) => {
    const { id } = request.params as { id: string }, list = manager.list()
    const extension = list.extensions.find((item) => item.extensionId === id)
    if (!extension) throw extensionError('EXTENSION_NOT_FOUND')
    setEntityTag(reply, list.settingsRevision)
    return { extension, settingsRevision: list.settingsRevision }
  })
  app.post('/v1/extensions/install', manage, async (request) => {
    const raw = body<Omit<ExtensionInstallRequest, 'expectedRevision'>>(request.body, ['extensionId', 'source', 'dryRun', 'expectedDigest'])
    const expectedRevision = parseIfMatch(request)
    return manager.install({ ...raw, expectedRevision } as ExtensionInstallRequest)
  })
  // 设置子路径避免合法扩展 ID install 与安装端点重叠。
  app.post('/v1/extensions/:id/settings', manage, async (request, reply) => {
    const controller = new AbortController()
    const close = () => { if (!reply.raw.writableFinished) controller.abort('connection-closed') }
    reply.raw.once('close', close)
    try {
      const raw = body<Omit<ExtensionSettingsPatch, 'expectedRevision'>>(request.body, ['settings', 'inputs'])
      const expectedRevision = parseIfMatch(request)
      const patched = await manager.patch((request.params as { id: string }).id, { ...raw, expectedRevision }, controller.signal)
      setEntityTag(reply, patched.settingsRevision)
      return patched
    }
    finally { reply.raw.removeListener('close', close) }
  })
  app.get('/v1/extension-host', manage, (_request, reply) => {
    const status = manager.hostStatus()
    setEntityTag(reply, status.settingsRevision)
    return status
  })
  app.post('/v1/extension-host/restart', manage, async (request, reply) => {
    const raw = body<Omit<ExtensionHostRestartRequest, 'expectedRevision'>>(request.body, ['expectedTargetFingerprint'])
    const expectedRevision = parseIfMatch(request)
    if (typeof raw.expectedTargetFingerprint !== 'string') throw extensionError('INVALID_ARGUMENTS')
    const client = request.headers['x-keiko-client']
    const source = client === 'web' ? 'web' : client === 'cli' ? 'cli' : 'api'
    return reply.status(202).send(await manager.restart({ expectedRevision, expectedTargetFingerprint: raw.expectedTargetFingerprint }, source))
  })
  app.get('/v1/extension-host/operations/:operationId', manage, (request) => manager.hostOperation((request.params as { operationId: string }).operationId))
  app.delete('/v1/extensions/:id', manage, async (request, reply) => {
    if (request.body !== undefined) body(request.body, [])
    const expectedRevision = parseIfMatch(request)
    await manager.remove((request.params as { id: string }).id, { expectedRevision })
    return reply.status(200).send(gatewaySuccess(null))
  })
  app.post('/v1/extensions/:id/commands/:local', { config: { authenticatedOnly: true }, onRequest: async (request) => { receivedAt.set(request, performance.now()) } }, async (request, reply) => {
    const input = body<ExtensionClientCallRequest>(request.body, ['expectedActivationId', 'callId', 'input'])
    if (![input.expectedActivationId, input.callId].every((value) => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value))) throw extensionError('INVALID_ARGUMENTS')
    assertJsonValue(input.input)
    const controller = new AbortController()
    const close = () => { if (!reply.raw.writableFinished) controller.abort('connection-closed') }
    reply.raw.once('close', close)
    const { id, local } = request.params as { id: string; local: string }
    try { const output = await manager.runtime.call(id, local, input, String(request.headers['x-keiko-client'] ?? 'unknown'), controller.signal, receivedAt.get(request), request.authPrincipal); return { callId: input.callId, output } }
    catch (cause) {
      if (!isKeikoError(cause)) throw cause
      return reply.status(502).send({ code: 51019, msg: '扩展调用未完成', data: { extensionError: {
        code: cause.code, message: cause.message, outcome: cause.outcome, operationId: cause.operationId ?? input.callId,
        ...(cause.details !== undefined ? { details: cause.details } : {}),
      } } })
    }
    finally { reply.raw.removeListener('close', close) }
  })
  app.route({ method: ['GET', 'HEAD'], url: '/v1/extension-assets/:id/:digest/:activationId/*', config: { publicExtensionAsset: true }, handler: (request, reply) => {
    const { id, digest, '*': relative } = request.params as { id: string; digest: string; '*': string }
    const content = manager.asset(id, digest, relative)
    const extension = relative.split('.').at(-1)?.toLowerCase() ?? ''
    const mime: Record<string, string> = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', map: 'application/json' }
    return reply.type(mime[extension] ?? 'application/octet-stream').header('Cache-Control', 'public, max-age=31536000, immutable').header('X-Content-Type-Options', 'nosniff').send(request.method === 'HEAD' ? undefined : content)
  } })
}
function body<T>(value: unknown, fields: string[]): T {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) throw extensionError('INVALID_ARGUMENTS')
  return value as T
}
