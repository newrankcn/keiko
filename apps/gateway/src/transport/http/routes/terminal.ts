import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import { normalizeAgentId, type AccessMode, type AgentCatalog, type AgentConfig, type SessionStore } from '@keiko/protocol'
import {
  TERMINAL_INPUT_BYTES, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX,
  type GatewayHttpErrorName, type TerminalControl, type TerminalEvent, type TerminalOpenInput, type TerminalTicket,
} from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import type { AuthPrincipal, AuthService } from '../../../infrastructure/rbac/auth-service.js'
import { startTerminal } from '../../../infrastructure/terminal.js'
import { resolveDirectoryAccess } from '../directory-access.js'
import { requireStreamOrigin } from '../security.js'

const TICKET_TTL = 20_000
const MAX_TICKETS = 32
const MAX_TERMINALS = 12
const HIGH_WATER = 128 * 1024
const fields = new Set(['agentId', 'path', 'sessionId', 'permissionMode', 'cols', 'rows'])

/** 终端只接收宿主装配的身份、工作区与就绪状态，不向模型或扩展注册执行工具。 */
interface TerminalDependencies {
  authService: AuthService
  allowedOrigins: readonly string[]
  writesAllowed: () => boolean
  workspaceService: WorkspaceService
  agentConfig: AgentConfig
  agents?: AgentCatalog
  store: SessionStore
}

/** 仅在内存中持有授权，凭据不发送给 PTY、客户端或日志。 */
interface Grant {
  origin: string
  token: string
  expires: number
  input: TerminalOpenInput
  directory: string
  mode: AccessMode
  authorize: () => AuthPrincipal | null
}

function refuse(code: GatewayHttpErrorName, message: string = code): never {
  throw Object.assign(new Error(message), { code })
}

function validSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && cols >= 2 && cols <= TERMINAL_MAX_COLS &&
    Number.isInteger(rows) && rows >= 1 && rows <= TERMINAL_MAX_ROWS
}

/** 已建会话只允许从其当前主目录启动，草稿可沿用目录选择器返回的绝对路径。 */
async function resolveTarget(deps: TerminalDependencies, input: TerminalOpenInput, principal: AuthPrincipal) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.has(key)) ||
      typeof input.agentId !== 'string' || !input.agentId.trim() || typeof input.path !== 'string' || !input.path.trim() ||
      input.path.length > 8192 || !validSize(input.cols, input.rows)) refuse('INVALID_ARGUMENTS', '终端工作目录或尺寸无效')
  const id = normalizeAgentId(input.agentId)
  const agent = deps.agents?.get(id) ?? (deps.agentConfig.id === id ? deps.agentConfig : undefined)
  if (!agent) refuse('AGENT_NOT_FOUND')
  const { mode, session } = await resolveDirectoryAccess(agent, deps.store, input, { principal, enforcePrincipal: true })
  const directory = deps.workspaceService.resolveWorkingDirectory(input.path, mode)
  if (session) {
    const project = session.projectId ? await deps.store.getProject(session.projectId) : null
    const expected = session.workDirectory ?? (session.projectId ? project?.directory : agent.workspace)
    if (!expected || deps.workspaceService.resolveWorkingDirectory(expected, mode) !== directory) {
      refuse('PERMISSION_DENIED', '会话工作目录已变化，请刷新后重试')
    }
  }
  return { mode, directory }
}

/** 单连接独占 PTY；xterm 完成写入后才释放输出额度，避免大输出拖垮慢页面。 */
function attachTerminal(socket: WebSocket, grant: Grant): void {
  const send = (event: TerminalEvent) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event))
  }
  let pty: ReturnType<typeof startTerminal>
  try {
    pty = startTerminal(grant.directory, grant.input.cols, grant.input.rows)
  } catch {
    send({ type: 'error', message: '无法启动终端，请检查默认 Shell、工作目录和平台依赖' })
    socket.close(1011)
    return
  }
  let stopped = false
  let pending = 0
  let paused = false
  let alive = true
  const heartbeat = setInterval(() => {
    try {
      if (!alive || !grant.authorize()) return socket.terminate()
      alive = false
      socket.ping()
    } catch { socket.terminate() }
  }, 10_000)
  heartbeat.unref()
  socket.on('pong', () => { alive = true })
  const stop = (exited: boolean) => {
    if (stopped) return
    stopped = true
    clearInterval(heartbeat)
    output.dispose()
    exit.dispose()
    if (!exited) {
      try { pty.kill() } catch { /* 子进程可能已经退出。 */ }
    }
  }
  const output = pty.onData(data => {
    if (stopped || !data) return
    pending += data.length
    if (pending > HIGH_WATER * 4 || socket.bufferedAmount > 2 * 1024 * 1024) return socket.terminate()
    try {
      if (!paused && pending >= HIGH_WATER) { paused = true; pty.pause() }
      send({ type: 'output', data })
    } catch { socket.terminate() }
  })
  const exit = pty.onExit(({ exitCode, signal }) => {
    stop(true)
    send({ type: 'exit', code: exitCode, signal })
    socket.close(1000)
  })
  socket.once('close', () => stop(false))
  socket.once('error', () => socket.terminate())
  socket.on('message', (data, binary) => {
    if (stopped || socket.readyState !== socket.OPEN) return
    try {
      if (!Buffer.isBuffer(data)) return socket.terminate()
      if (binary) {
        if (!data.length || data.length > TERMINAL_INPUT_BYTES || !grant.authorize()) return socket.terminate()
        pty.write(data)
        return
      }
      if (data.length > 256) return socket.terminate()
      const control: TerminalControl = JSON.parse(data.toString())
      if (control.type === 'resize' && validSize(control.cols, control.rows) && grant.authorize()) {
        pty.resize(control.cols, control.rows)
      } else if (control.type === 'ack' && Number.isSafeInteger(control.length) && control.length > 0 && control.length <= pending) {
        pending -= control.length
        if (paused && pending < HIGH_WATER / 2) { paused = false; pty.resume() }
      } else socket.terminate()
    } catch { socket.terminate() }
  })
  send({ type: 'ready' })
}

/** 一次性票据绑定来源和管理员身份；退出登录同步撤销待用票据并断开对应终端。 */
export function registerTerminalRoutes(app: FastifyInstance, deps: TerminalDependencies): (token: string) => void {
  const pending = new Map<string, Grant>()
  const upgrades = new WeakMap<FastifyRequest, Grant>()
  const active = new Map<WebSocket, Grant>()
  app.addHook('onClose', async () => { pending.clear() })
  app.post<{ Body: TerminalOpenInput }>('/v1/terminal/tickets', {
    config: { authenticatedOnly: true }, bodyLimit: 32 * 1024,
  }, async (request, reply): Promise<TerminalTicket> => {
    const principal = request.authPrincipal
    const token = request.headers.authorization?.slice(7).trim()
    if (!principal?.isAdmin || !token) refuse('PERMISSION_DENIED')
    const origin = requireStreamOrigin(request, deps.allowedOrigins)
    const context = { remoteAddress: request.raw.socket.remoteAddress, clientId: 'web' }
    const authorize = () => {
      const current = deps.authService.authenticateBearerToken(token, context)
      return current?.isAdmin && current.userId === principal.userId && deps.writesAllowed() ? current : null
    }
    const target = await resolveTarget(deps, request.body, principal)
    if (!authorize()) refuse('PERMISSION_DENIED')
    if (pending.size >= MAX_TICKETS || active.size >= MAX_TERMINALS) refuse('TERMINAL_LIMIT')
    const ticket = randomBytes(32).toString('base64url')
    pending.set(ticket, { origin, token, expires: Date.now() + TICKET_TTL, input: request.body, authorize, ...target })
    setTimeout(() => pending.delete(ticket), TICKET_TTL).unref()
    reply.header('Cache-Control', 'no-store')
    return { ticket }
  })
  const streamRouteOptions = {
    websocket: true,
    config: { ticketUpgrade: true, authenticatedOnly: true },
    preHandler: async (request: FastifyRequest) => {
      if (!request.ws) return
      const origin = requireStreamOrigin(request, deps.allowedOrigins)
      const offered = request.headers['sec-websocket-protocol']?.split(',').map(item => item.trim())
      if (offered?.length !== 2 || offered[0] !== TERMINAL_PROTOCOL || !offered[1]?.startsWith(TERMINAL_TICKET_PREFIX)) {
        refuse('TERMINAL_TICKET_INVALID')
      }
      const key = offered[1].slice(TERMINAL_TICKET_PREFIX.length)
      const grant = pending.get(key)
      if (!grant || grant.expires <= Date.now() || grant.origin !== origin) refuse('TERMINAL_TICKET_INVALID')
      const principal = grant.authorize()
      if (!principal) refuse('PERMISSION_DENIED')
      // 握手前重新校验会话、项目和真实路径；在最后一次异步读取之后原子消费，防止并发重放或注销竞态。
      const target = await resolveTarget(deps, grant.input, principal)
      if (!pending.delete(key) || grant.expires <= Date.now()) refuse('TERMINAL_TICKET_INVALID')
      if (target.directory !== grant.directory || target.mode !== grant.mode || !grant.authorize()) refuse('PERMISSION_DENIED')
      if (active.size >= MAX_TERMINALS) refuse('TERMINAL_LIMIT')
      upgrades.set(request, grant)
    },
  } as const
  const streamRouteHandler = (socket: WebSocket, request: FastifyRequest) => {
    const grant = upgrades.get(request)
    upgrades.delete(request)
    if (!grant || active.size >= MAX_TERMINALS || !grant.authorize()) return socket.terminate()
    active.set(socket, grant)
    socket.once('close', () => active.delete(socket))
    attachTerminal(socket, grant)
  }
  // 统一 /v1/streams/ 前缀主路径，保留旧 /v1/terminal/stream 向后兼容。
  app.get('/v1/streams/terminal', streamRouteOptions, streamRouteHandler)
  app.get('/v1/terminal/stream', streamRouteOptions, streamRouteHandler)
  return token => {
    for (const [key, grant] of pending) if (grant.token === token) pending.delete(key)
    for (const [socket, grant] of active) if (grant.token === token) socket.terminate()
  }
}
