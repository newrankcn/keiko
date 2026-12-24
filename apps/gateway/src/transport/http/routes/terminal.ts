import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { normalizeAgentId, type AgentCatalog, type AgentConfig, type SessionStore } from '@keiko/protocol'
import {
  gatewaySuccess, TERMINAL_PROTOCOL, TERMINAL_TICKET_PREFIX,
  type GatewayHttpErrorName, type TerminalOpenInput, type TerminalResumeInput, type TerminalSessionAccess, type TerminalTicket,
} from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import type { FileLogger } from '../../../infrastructure/file-logger.js'
import type { AuthPrincipal, AuthRequestContext, AuthService } from '../../../infrastructure/rbac/auth-service.js'
import { resolveDirectoryAccess } from '../directory-access.js'
import { requireStreamOrigin } from '../security.js'
import { TERMINAL_HEARTBEAT_MS, validTerminalSize, WorkspaceTerminalSession } from '../terminal-session.js'

const TICKET_TTL = 20_000
const FIRST_ATTACH_TTL = 60_000
const MAX_TERMINALS = 12
const MAX_EXITED = 12
const openFields = new Set(['agentId', 'path', 'sessionId', 'permissionMode', 'cols', 'rows'])
const resumeFields = new Set(['terminalId', 'resumeToken', 'afterSeq', 'cols', 'rows'])
const closeFields = new Set(['terminalId', 'resumeToken'])
const terminalIdPattern = /^[A-Za-z0-9_-]{22}$/
const secretPattern = /^[A-Za-z0-9_-]{43}$/

/** 直接操作宿主 Shell，仅使用 Gateway 的管理员权限与工作区快照。 */
interface TerminalDependencies {
  authService: AuthService
  allowedOrigins: readonly string[]
  writesAllowed: () => boolean
  workspaceService: WorkspaceService
  agentConfig: AgentConfig
  agents?: AgentCatalog
  store: SessionStore
  logger?: Pick<FileLogger, 'log'>
}

interface Owner {
  principal: AuthPrincipal
  token: string
  context: AuthRequestContext
}
type Target = Awaited<ReturnType<typeof resolveTarget>>
interface SessionRecord {
  access: TerminalSessionAccess
  origin: string
  owner: Owner
  input: TerminalOpenInput
  target: Target
  terminal: WorkspaceTerminalSession
  grant?: Grant
}
interface Grant {
  record: SessionRecord
  key: string
  expires: number
  grid: Pick<TerminalResumeInput, 'cols' | 'rows' | 'afterSeq'>
}

function refuse(code: GatewayHttpErrorName, message: string = code): never {
  throw Object.assign(new Error(message), { code })
}

function objectWithFields(body: unknown, fields: ReadonlySet<string>): body is Record<string, unknown> {
  return Boolean(body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every(key => fields.has(key)))
}

function validAccess(access: Record<string, unknown>): access is TerminalSessionAccess & Record<string, unknown> {
  return typeof access.terminalId === 'string' && terminalIdPattern.test(access.terminalId) &&
    typeof access.resumeToken === 'string' && secretPattern.test(access.resumeToken)
}

function sameLogin(owner: Owner, principal: AuthPrincipal, token: string): boolean {
  if (owner.principal.userId !== principal.userId || owner.principal.kind !== principal.kind) return false
  return owner.principal.loginId ? owner.principal.loginId === principal.loginId : owner.token === token
}

/** 已建会话只允许从其当前工作目录启动，草稿沿用目录选择器返回的绝对路径。 */
async function resolveTarget(deps: TerminalDependencies, input: TerminalOpenInput, principal: AuthPrincipal) {
  if (!objectWithFields(input, openFields) || typeof input.agentId !== 'string' || !input.agentId.trim() ||
      typeof input.path !== 'string' || !input.path.trim() || input.path.length > 8192 || !validTerminalSize(input.cols, input.rows)) {
    refuse('INVALID_ARGUMENTS', '终端工作目录或尺寸无效')
  }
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

/** 签发单次握手票据，持有进程内终端记录，并接收宿主认证生命周期通知。 */
export function registerTerminalRoutes(app: FastifyInstance, deps: TerminalDependencies) {
  const opening = new Set<Owner>()
  const sessions = new Map<string, SessionRecord>()
  const exited = new Set<SessionRecord>()
  const pending = new Map<string, Grant>()
  const upgrades = new WeakMap<FastifyRequest, Grant>()
  let closing = false

  function authorize(owner: Owner) {
    if (closing || !deps.writesAllowed()) return { code: 'GATEWAY_NOT_READY' } as const
    let principal: AuthPrincipal | null
    try {
      principal = deps.authService.authenticateBearerToken(owner.token, owner.context)
    } catch {
      // 认证后端异常时关闭 Shell，不能让定时复核抛出未处理异常或退回已缓存的权限。
      return { code: 'GATEWAY_NOT_READY' } as const
    }
    if (!principal) return { code: 'GATEWAY_AUTH_INVALID' } as const
    if (!principal.isAdmin || !sameLogin(owner, principal, owner.token)) return { code: 'PERMISSION_DENIED' } as const
    return { principal, code: undefined }
  }

  function requireAuthorized(owner: Owner): AuthPrincipal {
    const result = authorize(owner)
    if (result.code) refuse(result.code)
    return result.principal
  }

  function requestOwner(request: FastifyRequest): Owner {
    const principal = request.authPrincipal
    const token = request.headers.authorization?.slice('Bearer '.length).trim()
    if (!principal?.isAdmin || !token) refuse('PERMISSION_DENIED')
    // 即使 HTTP 来自其他客户端，也必须满足现有的管理员 Web 终端策略。
    const owner = { principal, token, context: { remoteAddress: request.raw.socket.remoteAddress, clientId: 'web' } }
    requireAuthorized(owner)
    return owner
  }

  function getRecord(access: TerminalSessionAccess, origin: string, owner: Owner): SessionRecord | undefined {
    const record = sessions.get(access.terminalId)
    if (!record?.terminal.available()) return undefined
    if (record.origin !== origin || !sameLogin(record.owner, owner.principal, owner.token) ||
        !timingSafeEqual(Buffer.from(record.access.resumeToken), Buffer.from(access.resumeToken))) refuse('PERMISSION_DENIED')
    return record
  }

  async function verifyTarget(record: SessionRecord): Promise<void> {
    const target = await resolveTarget(deps, record.input, requireAuthorized(record.owner))
    if (target.directory !== record.target.directory || target.mode !== record.target.mode) {
      refuse('PERMISSION_DENIED', '会话工作目录或访问模式已变化，请刷新后重试')
    }
  }

  function dropGrant(record: SessionRecord): void {
    if (record.grant) pending.delete(record.grant.key)
    record.grant = undefined
  }

  function sweep(now = Date.now()): void {
    for (const grant of pending.values()) if (grant.expires <= now) dropGrant(grant.record)
    for (const record of sessions.values()) record.terminal.available(now)
  }

  const heartbeat = setInterval(() => {
    const now = Date.now()
    sweep(now)
    for (const record of sessions.values()) record.terminal.tick(now)
  }, TERMINAL_HEARTBEAT_MS).unref()

  app.addHook('preClose', async () => {
    closing = true
    clearInterval(heartbeat)
    opening.clear()
    for (const record of sessions.values()) record.terminal.close('shutdown')
  })

  app.post<{ Body: unknown }>('/v1/terminal/tickets', {
    config: { authenticatedOnly: true }, bodyLimit: 32 * 1024,
  }, async (request, reply): Promise<TerminalTicket> => {
    const owner = requestOwner(request)
    const origin = requireStreamOrigin(request, deps.allowedOrigins)
    const body = request.body
    sweep()
    let record: SessionRecord
    let grid: Grant['grid']
    if (body && typeof body === 'object' && Object.hasOwn(body, 'terminalId')) {
      if (!objectWithFields(body, resumeFields) || !validAccess(body) ||
          typeof body.cols !== 'number' || typeof body.rows !== 'number' || !validTerminalSize(body.cols, body.rows) ||
          typeof body.afterSeq !== 'number' || !Number.isSafeInteger(body.afterSeq) || body.afterSeq < 0) {
        refuse('INVALID_ARGUMENTS', '终端恢复参数无效')
      }
      const existing = getRecord(body, origin, owner)
      if (!existing) refuse('TERMINAL_SESSION_ENDED')
      await verifyTarget(existing)
      requireAuthorized(owner)
      if (!existing.terminal.available()) refuse('TERMINAL_SESSION_ENDED')
      if (body.afterSeq > existing.terminal.lastSeq) refuse('INVALID_ARGUMENTS', '终端输出序号无效')
      record = existing
      grid = { afterSeq: body.afterSeq, cols: body.cols, rows: body.rows }
    } else {
      if (sessions.size - exited.size + opening.size >= MAX_TERMINALS) {
        refuse('TERMINAL_LIMIT')
      }
      const input = body as TerminalOpenInput
      opening.add(owner)
      let target: Target
      try {
        target = await resolveTarget(deps, input, owner.principal)
        if (!opening.has(owner)) refuse('GATEWAY_AUTH_INVALID')
        requireAuthorized(owner)
      } finally { opening.delete(owner) }
      const access = { terminalId: randomBytes(16).toString('base64url'), resumeToken: randomBytes(32).toString('base64url') }
      const terminal = new WorkspaceTerminalSession(target.directory, {
        checkAuthorization: () => authorize(owner).code,
        onClose() {
          dropGrant(record)
          exited.delete(record)
          sessions.delete(access.terminalId)
        },
        onExit() {
          exited.add(record)
          if (exited.size > MAX_EXITED) exited.values().next().value?.terminal.close('expired')
        },
        log(reason, connectionId, durationMs) {
          try {
            deps.logger?.log('info', 'Terminal', 'terminal.lifecycle', { terminalId: access.terminalId, connectionId, durationMs, reason })
          } catch { /* 日志故障不妨碍回收。 */ }
        },
      }, Date.now() + FIRST_ATTACH_TTL)
      record = { access, origin, owner, input, target, terminal }
      sessions.set(access.terminalId, record)
      grid = { cols: input.cols, rows: input.rows, afterSeq: 0 }
    }
    dropGrant(record)
    const key = randomBytes(32).toString('base64url')
    const grant: Grant = { key, expires: Date.now() + TICKET_TTL, grid, record }
    record.grant = grant
    pending.set(key, grant)
    reply.header('Cache-Control', 'no-store')
    return { ...record.access, ticket: key }
  })

  app.post<{ Body: unknown }>('/v1/terminal/close', {
    config: { authenticatedOnly: true }, bodyLimit: 1024,
  }, async (request, reply) => {
    const owner = requestOwner(request)
    const origin = requireStreamOrigin(request, deps.allowedOrigins)
    if (!objectWithFields(request.body, closeFields) || !validAccess(request.body)) refuse('INVALID_ARGUMENTS')
    getRecord(request.body, origin, owner)?.terminal.close('closed')
    return reply.header('Cache-Control', 'no-store').send(gatewaySuccess(null))
  })

  app.get('/v1/streams/terminal', {
    websocket: true,
    config: { ticketUpgrade: true, authenticatedOnly: true },
    preHandler: async request => {
      if (!request.ws) return
      const origin = requireStreamOrigin(request, deps.allowedOrigins)
      const offered = request.headers['sec-websocket-protocol']?.split(',').map(item => item.trim())
      if (offered?.length !== 2 || offered[0] !== TERMINAL_PROTOCOL || !offered[1]?.startsWith(TERMINAL_TICKET_PREFIX)) {
        refuse('TERMINAL_TICKET_INVALID')
      }
      const key = offered[1].slice(TERMINAL_TICKET_PREFIX.length)
      const grant = pending.get(key)
      if (!grant || grant.expires <= Date.now() || grant.record.origin !== origin || !grant.record.terminal.available()) {
        refuse('TERMINAL_TICKET_INVALID')
      }
      await verifyTarget(grant.record)
      // 最后一次异步读取之后原子消费，阻止票据重放、替换和注销后的升级。
      if (!pending.delete(key) || grant.expires <= Date.now() || !grant.record.terminal.available()) refuse('TERMINAL_TICKET_INVALID')
      requireAuthorized(grant.record.owner)
      upgrades.set(request, grant)
    },
  }, (socket, request) => {
    const grant = upgrades.get(request)
    upgrades.delete(request)
    if (!grant || grant.record.grant !== grant || grant.expires <= Date.now()) return socket.terminate()
    grant.record.grant = undefined
    grant.record.terminal.attach(socket, request.id, grant.grid)
  })

  return {
    /** 仅采用认证路由签发的普通续期凭据，始终绑定到同一次登录。 */
    renew(principal: AuthPrincipal, token: string): void {
      if (!principal.loginId) return
      const fromSameLogin = (owner: Owner) => owner.principal.kind === principal.kind &&
        owner.principal.userId === principal.userId && owner.principal.loginId === principal.loginId
      for (const owner of opening) if (fromSameLogin(owner)) owner.token = token
      for (const { owner } of sessions.values()) if (fromSameLogin(owner)) owner.token = token
    },
    /** 注销同步撤销候连、在线及脱连记录，覆盖同一次登录的续期凭据。 */
    logout(token: string, principal: AuthPrincipal, revokeAll: boolean): void {
      const matches = (owner: Owner) => (revokeAll && principal.kind === 'user' && owner.principal.userId === principal.userId) ||
        sameLogin(owner, principal, token)
      for (const owner of opening) if (matches(owner)) opening.delete(owner)
      for (const record of sessions.values()) if (matches(record.owner)) record.terminal.close('logout', 'GATEWAY_AUTH_INVALID')
    },
  }
}
