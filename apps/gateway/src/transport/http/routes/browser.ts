import type { ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import {
  BROWSER_STREAM_PROTOCOL, BROWSER_TICKET_PROTOCOL_PREFIX, normalizeGatewayOrigin,
  type BrowserStateView, type BrowserStreamCodec, type BrowserStreamError,
  type BrowserStreamServerMessage, type BrowserStreamTicketInput,
} from '@keiko/protocol/gateway'
import { browserAuthenticationId, BrowserAccessError, type BrowserAccessActor, type BrowserStreamHandle } from '../../../infrastructure/browser/access.js'
import { parseBrowserControlInput } from '../../../infrastructure/browser/control-input.js'
import type { ManagedBrowser } from '../../../infrastructure/browser/managed-browser.js'
import type { BrowserPageSession } from '../../../infrastructure/browser/page-session.js'
import { principalHasPermission, type AuthService } from '../../../infrastructure/rbac/auth-service.js'

const CLIENT_ID = /^[A-Za-z0-9_-]{8,128}$/
const TICKET = /^[A-Za-z0-9_-]{43}$/
const HEARTBEAT_MS = 20_000
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

interface BrowserAuthorization {
  readonly authService?: AuthService
  readonly allowAnonymous: boolean
  readonly allowedOrigins: readonly string[]
  readonly writesAllowed: () => boolean
}

function actorFor(request: FastifyRequest, authorization: BrowserAuthorization): BrowserAccessActor {
  const principal = request.authPrincipal
  if (!principal || !principalHasPermission(principal, 'browser:view')) throw new BrowserAccessError('PERMISSION_DENIED')
  const header = request.headers.authorization
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token && !authorization.allowAnonymous) throw new BrowserAccessError('GATEWAY_AUTH_REQUIRED')
  const auth = authorization.authService
  const context = {
    remoteAddress: request.raw.socket.remoteAddress,
    clientId: typeof request.headers['x-keiko-client'] === 'string' ? request.headers['x-keiko-client'] : undefined,
  }
  return {
    userId: principal.userId, label: principal.nickname || principal.username,
    authenticationId: browserAuthenticationId(token || 'local-test'),
    permits(mode) {
      const current = auth && token ? auth.authenticateBearerToken(token, context) : principal
      return current?.userId === principal.userId && principalHasPermission(current, 'browser:view') &&
        (mode === 'view' || authorization.writesAllowed() && principalHasPermission(current, 'browser:operate'))
    },
  }
}

function operatorFor(request: FastifyRequest, authorization: BrowserAuthorization): BrowserAccessActor {
  const actor = actorFor(request, authorization)
  if (!actor.permits('control')) throw new BrowserAccessError('PERMISSION_DENIED')
  return actor
}

/** 直连仅允许当前端口的 HTTP 回环来源，反代或跨端口来源必须显式列入白名单。 */
function requireOrigin(request: FastifyRequest, allowedOrigins: readonly string[]): string {
  const origin = request.headers.origin
  const normalized = normalizeGatewayOrigin(origin)
  if (normalized && normalized === origin) {
    if (allowedOrigins.includes(normalized)) return normalized
    const url = new URL(normalized)
    if (url.protocol === 'http:' && loopbackHosts.has(url.hostname) &&
        Number(url.port || '80') === request.raw.socket.localPort) return normalized
  }
  throw new BrowserAccessError('FORBIDDEN_CORS')
}

function requireBody(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new BrowserAccessError('INVALID_ARGUMENTS')
  }
  return value as Record<string, unknown>
}

function clientId(value: unknown): string {
  if (typeof value !== 'string' || !CLIENT_ID.test(value)) throw new BrowserAccessError('INVALID_ARGUMENTS')
  return value
}

function leaseEpoch(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new BrowserAccessError('INVALID_ARGUMENTS')
  return value
}

function streamTicket(request: FastifyRequest): string {
  const offered = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim())
  const ticket = offered?.[1]
  if (offered?.length !== 2 || offered[0] !== BROWSER_STREAM_PROTOCOL || !ticket?.startsWith(BROWSER_TICKET_PROTOCOL_PREFIX)) {
    throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
  }
  const value = ticket.slice(BROWSER_TICKET_PROTOCOL_PREFIX.length)
  if (!TICKET.test(value)) throw new BrowserAccessError('BROWSER_STREAM_TICKET_INVALID')
  return value
}

function sendState(response: ServerResponse, state: BrowserStateView): void {
  if (response.destroyed || response.writableEnded) return
  // 最多允许当前快照进入 Node 发送缓冲；不为慢订阅者排队下一条状态。
  if (response.writableNeedDrain) { response.destroy(); return }
  response.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
}

/** SSE 只传当前快照，断线不重放；持续复核权限和反代空闲超时。 */
function subscribeStatus(response: ServerResponse, browser: ManagedBrowser, actor: BrowserAccessActor): void {
  let lastHeartbeat = Date.now()
  const close = () => {
    clearInterval(timer)
    remove()
    response.off('close', close)
    if (!response.destroyed && !response.writableEnded) response.destroy()
  }
  const remove = browser.subscribe(state => {
    if (!actor.permits('view')) close()
    else sendState(response, state)
  }, close, actor.authenticationId)
  response.once('close', close)
  const timer = setInterval(() => {
    if (!actor.permits('view')) return close()
    if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
      lastHeartbeat = Date.now()
      if (response.writableNeedDrain) close()
      else if (!response.destroyed && !response.writableEnded) response.write(': heartbeat\n\n')
    }
  }, 1000)
  timer.unref()
}

function connectFrames(socket: WebSocket, session: BrowserPageSession, handle: BrowserStreamHandle): void {
  if (!session.supportsCodec(handle.codec)) {
    socket.terminate()
    return
  }
  let pong = true
  const ping = setInterval(() => {
    if (!pong || socket.readyState !== socket.OPEN) return socket.terminate()
    pong = false
    socket.ping(undefined, undefined, error => { if (error) socket.terminate() })
  }, HEARTBEAT_MS)
  ping.unref()
  const sendText = (message: BrowserStreamServerMessage) => {
    const maxBuffered = message.type === 'clipboard' ? 128 * 1024 : 0
    if (socket.readyState !== socket.OPEN || socket.bufferedAmount > maxBuffered) return
    socket.send(JSON.stringify(message), failure => { if (failure) socket.terminate() })
  }
  const unregisterControlEvents = handle.mode === 'control'
    ? session.registerControlEvents(handle.id, sendText)
    : undefined
  socket.on('pong', () => { pong = true })
  socket.on('message', (message, binary) => {
    if (handle.mode !== 'control' || binary || !Buffer.isBuffer(message)) return socket.terminate()
    try {
      const input = parseBrowserControlInput(message.toString('utf8'))
      void session.control(handle.id, input).catch(error => {
        const response: BrowserStreamError = { type: 'error', code: error instanceof BrowserAccessError ? error.code : 'BROWSER_PROCESS_FAILED' }
        sendText(response)
      })
    } catch { socket.terminate() }
  })
  const unsubscribe = session.frames.subscribe({
    get bufferedAmount() { return socket.bufferedAmount },
    send(packet) {
      if (socket.readyState !== socket.OPEN) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
      socket.send(packet, { binary: true }, error => { if (error) socket.terminate() })
    },
    sendAsync(packet, onDone) {
      if (socket.readyState !== socket.OPEN) throw new BrowserAccessError('BROWSER_NOT_RUNNING')
      socket.send(packet, { binary: true }, error => {
        if (error) socket.terminate()
        else onDone()
      })
    },
    close: () => socket.terminate(),
  }, handle.codec)
  socket.once('close', () => { clearInterval(ping); unregisterControlEvents?.(); unsubscribe() })
}

/** 注册实例级管理与状态 API；只有专用升级路由使用 Origin 绑定的一次性票据。 */
export function registerManagedBrowserRoutes(app: FastifyInstance, browser: ManagedBrowser, authorization: BrowserAuthorization): void {
  const view = { config: { requiredPermission: 'browser:view' as const, managedBrowserRoute: true } }
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.config.managedBrowserRoute) reply.header('Cache-Control', 'no-store')
  })
  app.get('/v1/browser/status', view, async () => browser.state)
  app.post('/v1/browser/detect', view, async () => browser.detect())
  app.put('/v1/browser/selection', view, async request => {
    operatorFor(request, authorization)
    const input = requireBody(request.body, ['browserId'])
    if (typeof input.browserId !== 'string') throw new BrowserAccessError('INVALID_ARGUMENTS')
    return browser.select({ browserId: input.browserId })
  })
  app.post('/v1/browser/install', view, async request => {
    operatorFor(request, authorization)
    const body = request.body === undefined || request.body === null
      ? {}
      : requireBody(request.body, ['source'])
    if (body.source !== undefined && body.source !== 'china' && body.source !== 'global') {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }
    return browser.install(body.source !== undefined ? { source: body.source } : {})
  })
  app.post('/v1/browser/install/cancel', view, async request => {
    operatorFor(request, authorization)
    return browser.cancelInstall()
  })
  app.delete('/v1/browser/install', view, async request => {
    operatorFor(request, authorization)
    return browser.uninstall()
  })
  app.post('/v1/browser/open', view, async request => { operatorFor(request, authorization); return browser.start() })
  app.post('/v1/browser/stop', view, async request => { operatorFor(request, authorization); return browser.stop() })
  app.get('/v1/browser/events', view, async (request, reply) => {
    const actor = actorFor(request, authorization)
    if (!actor.permits('view')) throw new BrowserAccessError('PERMISSION_DENIED')
    const response = reply.raw
    subscribeStatus(response, browser, actor)
    reply.hijack()
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) response.setHeader(name, value)
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' })
    sendState(response, browser.state)
  })
  app.post('/v1/browser/takeover', view, async request => {
    const actor = operatorFor(request, authorization)
    const input = requireBody(request.body, ['clientId', 'force'])
    if (input.force !== undefined && typeof input.force !== 'boolean') throw new BrowserAccessError('INVALID_ARGUMENTS')
    return browser.requireSession().access.takeover(actor, { clientId: clientId(input.clientId), force: input.force })
  })
  app.post('/v1/browser/release', view, async request => {
    const actor = operatorFor(request, authorization)
    const input = requireBody(request.body, ['clientId', 'leaseEpoch'])
    browser.requireSession().access.release(actor, { clientId: clientId(input.clientId), leaseEpoch: leaseEpoch(input.leaseEpoch) })
    return browser.state
  })
  app.post('/v1/browser/tickets', view, async request => {
    const origin = requireOrigin(request, authorization.allowedOrigins)
    const input = requireBody(request.body, ['clientId', 'mode', 'leaseEpoch', 'codec'])
    const id = clientId(input.clientId)
    if (input.codec !== undefined && input.codec !== 'jpeg' && input.codec !== 'h264') {
      throw new BrowserAccessError('INVALID_ARGUMENTS')
    }
    const session = browser.requireSession()
    const requested: BrowserStreamCodec = input.codec ?? 'jpeg'
    const codec: BrowserStreamCodec = requested === 'h264' && session.supportsCodec('h264') ? 'h264' : 'jpeg'
    let ticket: BrowserStreamTicketInput
    if (input.mode === 'view' && input.leaseEpoch === undefined) ticket = { mode: 'view', clientId: id, codec }
    else if (input.mode === 'control') ticket = { mode: 'control', clientId: id, leaseEpoch: leaseEpoch(input.leaseEpoch), codec }
    else throw new BrowserAccessError('INVALID_ARGUMENTS')
    return session.access.issue(actorFor(request, authorization), ticket, origin)
  })

  const upgrades = new WeakMap<FastifyRequest, { session: BrowserPageSession; handle: BrowserStreamHandle }>()
  app.get('/v1/browser/stream', {
    websocket: true,
    config: { ...view.config, managedBrowserUpgrade: true },
    preHandler: async request => {
      if (!request.ws) return
      const origin = requireOrigin(request, authorization.allowedOrigins)
      const ticket = streamTicket(request)
      const session = browser.requireSession()
      const socket = request.raw.socket
      socket.setNoDelay(true)
      const handle = session.access.connect(ticket, origin, () => socket.destroy())
      socket.once('close', () => session.access.disconnect(handle.id))
      upgrades.set(request, { session, handle })
    },
  }, (socket, request) => {
    const upgrade = upgrades.get(request)
    if (!upgrade) return socket.terminate()
    upgrades.delete(request)
    connectFrames(socket, upgrade.session, upgrade.handle)
  })
}
