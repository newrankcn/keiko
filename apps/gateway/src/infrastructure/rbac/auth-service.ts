import crypto from 'node:crypto'
import {
  ADMIN_ROLE_ID,
  ALL_PERMISSION_CODES,
  GATEWAY_ERROR_CODES,
  isValidPassword,
  type AuthModeResponse,
  type AuthPrincipalView,
  type BootstrapAdminInput,
  type ChangeMyPasswordResponse,
  type CreateRoleInput,
  type CreateUserInput,
  type LoginResponse,
  type PermissionCode,
  type RoleView,
  type UpdateRoleInput,
  type UpdateUserInput,
  type UserView,
} from '@keiko/protocol/gateway'
import type { FileLogger } from '../file-logger.js'
import { deriveJwtSecret, hashPassword, signJwt, verifyJwt, verifyPassword } from './jwt.js'
import type { RbacStore } from './rbac-store.js'

const DEFAULT_SESSION_TTL_HOURS = 168
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000
const LOGIN_RATE_MAX_ACCOUNT_FAILURES = 10
const LOGIN_RATE_MAX_IP_FAILURES = 30
const LOGIN_RATE_MAX_BUCKETS = 4096

/**
 * 登录限流策略覆写项（基于 TCP 对端地址 `socket.remoteAddress`，不信任未配置代理的转发头）。
 * 默认 15 分钟滑动窗口内：单 IP+单账号组合键 10 次失败锁定（避免跨 IP 恶意锁死合法账号，但不限制多 IP 分布式撞库）、
 * 单 IP 聚合 30 次失败锁定（防单源密码喷洒；多用户共享同一反向代理 IP 时会共享该阈值）。
 */
export interface LoginRateLimitOptions {
  windowMs?: number
  /** 单来源 IP + 单账号组合键在窗口内的最大失败次数（默认 10）。 */
  maxAccountFailures?: number
  /** 单来源 IP 对任意账号在窗口内的最大聚合失败次数（默认 30）。 */
  maxIpFailures?: number
  maxBuckets?: number
}

/**
 * 双表防洪泛限流器：未锁定计数桶与已锁定桶分离存放，
 * 未达阈值的噪声请求无法淘汰仍在锁定期的锁定桶，并按最近活动维护 LRU 淘汰。
 */
class SlidingWindowRateLimiter {
  private readonly active = new Map<string, number[]>()
  private readonly locked = new Map<string, number>()

  constructor(
    private readonly windowMs: number,
    private readonly maxFailures: number,
    private readonly maxBuckets: number,
  ) {}

  isLimited(key: string, now = Date.now()): boolean {
    const lockedUntil = this.locked.get(key)
    if (lockedUntil !== undefined) {
      if (lockedUntil > now) return true
      this.locked.delete(key)
    }
    return false
  }

  recordFailure(key: string, now = Date.now()): void {
    const lockedUntil = this.locked.get(key)
    if (lockedUntil !== undefined) {
      if (lockedUntil > now) return
      this.locked.delete(key)
    }
    const cutoff = now - this.windowMs
    const recent = (this.active.get(key) ?? []).filter((ts) => ts > cutoff)
    recent.push(now)
    if (recent.length >= this.maxFailures) {
      this.active.delete(key)
      this.setLocked(key, now + this.windowMs, now)
      return
    }
    this.active.delete(key)
    if (this.active.size >= this.maxBuckets) {
      this.evictActive(cutoff)
    }
    this.active.set(key, recent)
  }

  clear(key: string): void {
    this.active.delete(key)
    this.locked.delete(key)
  }

  private setLocked(key: string, until: number, now: number): void {
    this.locked.delete(key)
    if (this.locked.size >= this.maxBuckets) {
      for (const [k, exp] of this.locked) {
        if (exp <= now) this.locked.delete(k)
      }
      if (this.locked.size >= this.maxBuckets) {
        const oldestKey = this.locked.keys().next().value
        if (oldestKey !== undefined) this.locked.delete(oldestKey)
      }
    }
    this.locked.set(key, until)
  }

  private evictActive(cutoff: number): void {
    for (const [k, timestamps] of this.active) {
      const latest = timestamps[timestamps.length - 1]
      if (latest === undefined || latest <= cutoff) {
        this.active.delete(k)
      }
    }
    while (this.active.size >= this.maxBuckets) {
      const oldestKey = this.active.keys().next().value
      if (oldestKey === undefined) break
      this.active.delete(oldestKey)
    }
  }
}

/** 认证服务装配参数。 */
export interface AuthServiceOptions {
  store: RbacStore
  instanceId: string
  gatewayToken?: string
  allowGatewayTokenWebLogin?: boolean
  /** 在线关闭 Web 端 Gateway Token 登录时同步写入 keiko.json 的回调；失败将中断切换以保证内存与磁盘一致。 */
  persistDisableGatewayTokenWebLogin?: () => void
  sessionTtlHours?: number
  rateLimit?: LoginRateLimitOptions
  logger?: Pick<FileLogger, 'log'>
}

/** 请求级已认证主体；用于路由鉴权与审计日志。 */
export interface AuthPrincipal extends AuthPrincipalView {
  /** 只用于宿主绑定一次用户登录及其续期凭据，不列入公开主体视图。 */
  readonly loginId?: string
  readonly permissionSet: ReadonlySet<PermissionCode>
}

/** 解析 Bearer 凭据时的请求来源上下文。 */
export interface AuthRequestContext {
  remoteAddress?: string
  clientId?: string
}

function safeTokenEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes)
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1'
}

function authError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/** 构造基于 gateway-token 的内置超级管理员主体。 */
export function createGatewayTokenPrincipal(): AuthPrincipal {
  return {
    kind: 'gateway-token',
    userId: 'system:gateway',
    username: 'gateway-token',
    nickname: 'Gateway Token',
    isAdmin: true,
    roles: [{ id: ADMIN_ROLE_ID, name: '管理员' }],
    permissions: [...ALL_PERMISSION_CODES],
    permissionSet: new Set<PermissionCode>(ALL_PERMISSION_CODES),
  }
}

/** 判断主体是否满足指定权限点或权限点数组（数组为任一满足）。 */
export function principalHasPermission(
  principal: AuthPrincipal,
  required: PermissionCode | readonly PermissionCode[],
): boolean {
  if (principal.isAdmin) return true
  if (typeof required === 'string') return principal.permissionSet.has(required)
  return required.some((code) => principal.permissionSet.has(code))
}

/**
 * RBAC 认证、标准 HS256 JWT 签发校验与用户/角色管理服务。
 * 默认关闭 Web 端 Gateway Token 登录，仅在 `keiko.json` 显式配置为 true 并重启后作为应急入口开放；
 * 本机回环 CLI 与内部探测仍保留底层 `gateway-token` 兼容。
 */
export class AuthService {
  private readonly jwtSecret: Buffer
  private allowGatewayTokenWebLogin: boolean
  private readonly sessionTtlSeconds: number
  private readonly accountLimiter: SlidingWindowRateLimiter
  private readonly ipLimiter: SlidingWindowRateLimiter

  constructor(private readonly options: AuthServiceOptions) {
    this.jwtSecret = deriveJwtSecret(options.gatewayToken, options.instanceId)
    this.allowGatewayTokenWebLogin = options.allowGatewayTokenWebLogin ?? false
    this.sessionTtlSeconds = (options.sessionTtlHours ?? DEFAULT_SESSION_TTL_HOURS) * 3600
    const windowMs = options.rateLimit?.windowMs ?? LOGIN_RATE_WINDOW_MS
    const maxBuckets = options.rateLimit?.maxBuckets ?? LOGIN_RATE_MAX_BUCKETS
    this.accountLimiter = new SlidingWindowRateLimiter(
      windowMs,
      options.rateLimit?.maxAccountFailures ?? LOGIN_RATE_MAX_ACCOUNT_FAILURES,
      maxBuckets,
    )
    this.ipLimiter = new SlidingWindowRateLimiter(
      windowMs,
      options.rateLimit?.maxIpFailures ?? LOGIN_RATE_MAX_IP_FAILURES,
      maxBuckets,
    )
  }

  /** 返回免鉴权认证模式快照（含持久 instanceId），不暴露用户名单或内部状态。 */
  getAuthMode(): AuthModeResponse {
    const initialized = this.options.store.hasUsers()
    return {
      initialized,
      allowGatewayTokenWebLogin: this.allowGatewayTokenWebLogin,
      instanceId: this.options.instanceId,
    }
  }

  /**
   * 在线单向关闭 Web 端 Gateway Token 应急登录入口并立即生效。
   * 前置要求已初始化且至少存在一名活跃管理员，先落盘至 keiko.json 再更新内存状态；
   * 应急重新开启需由宿主机管理员在 keiko.json 中显式设置 gateway.auth.allowGatewayTokenWebLogin 为 true 并重启 Gateway。
   */
  disableGatewayTokenWebLogin(actorId: string): AuthModeResponse {
    if (!this.options.store.hasUsers() || !this.options.store.hasActiveAdmin()) {
      throw authError(
        GATEWAY_ERROR_CODES.LAST_ADMIN_PROTECTED,
        '请先创建至少一名启用状态的管理员账号，再关闭 Web 端 Gateway Token 登录',
      )
    }
    if (!this.allowGatewayTokenWebLogin) {
      return this.getAuthMode()
    }
    this.options.persistDisableGatewayTokenWebLogin?.()
    this.allowGatewayTokenWebLogin = false
    this.audit('auth.gateway_token_web_login.disabled', actorId)
    return this.getAuthMode()
  }

  /**
   * 续期当前用户 JWT：重新校验原凭据签名、用户启用状态与 token_version 后签发完整有效期的新 JWT。
   * 已过期、被禁用、已改密/重置或主动吊销的凭据均拒绝续期；Gateway Token 不参与续期。
   */
  renewSession(presentedToken: string): { token: string; expiresAt: string } {
    const payload = verifyJwt(presentedToken.trim(), this.jwtSecret)
    const record = payload ? this.options.store.getAuthRecordById(payload.sub) : undefined
    if (!payload || !record || record.status !== 'active' || record.tokenVersion !== payload.ver) {
      throw authError(GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID, '登录凭据已失效，请重新登录')
    }
    // 校验与签发保持同步，沿用同一次登录的标识。
    return signJwt({ sub: record.id, ver: record.tokenVersion, loginId: payload.loginId },
      this.jwtSecret, this.sessionTtlSeconds)
  }

  /** 校验 Bearer Token（支持 gateway-token 与标准 HS256 JWT）；无效或被禁用返回 null。 */
  authenticateBearerToken(token: string, context: AuthRequestContext = {}): AuthPrincipal | null {
    const trimmed = token.trim()
    if (!trimmed) return null

    // 1. 核对实例 gateway-token（本机回环 CLI/内部探测，以及显式开启时的 Web 应急入口）
    if (this.options.gatewayToken && safeTokenEqual(trimmed, this.options.gatewayToken)) {
      const initialized = this.options.store.hasUsers()
      if (initialized && !this.allowGatewayTokenWebLogin) {
        const isWebClient = context.clientId === 'web'
        if (isWebClient || !isLoopbackAddress(context.remoteAddress)) {
          return null
        }
      }
      return createGatewayTokenPrincipal()
    }

    // 2. 校验标准 HS256 JWT 并实时核对用户启用状态、token_version 与角色权限并集
    const payload = verifyJwt(trimmed, this.jwtSecret)
    if (!payload) return null
    const record = this.options.store.getAuthRecordById(payload.sub)
    if (!record || record.status !== 'active' || record.tokenVersion !== payload.ver) {
      return null
    }
    const view = this.options.store.getActivePrincipal(record.id)
    if (!view) return null
    return {
      ...view,
      loginId: payload.loginId,
      permissionSet: new Set<PermissionCode>(view.permissions),
    }
  }

  /** 经本机或 Gateway Token 授权后创建首个管理员并签发 JWT；用户 ID 由系统自动生成。 */
  async bootstrapAdmin(input: BootstrapAdminInput, actorId: string): Promise<LoginResponse> {
    // 已初始化时避免重复计算密码哈希；并发请求仍由存储事务中的二次检查裁决。
    if (this.options.store.hasUsers()) {
      throw authError(GATEWAY_ERROR_CODES.AUTH_ALREADY_INITIALIZED, '用户管理已经初始化，无法重复初始化')
    }
    if (!isValidPassword(input.password)) {
      throw authError(GATEWAY_ERROR_CODES.PASSWORD_POLICY_VIOLATION, '密码长度需在 8 到 128 个字符之间且不能包含控制字符')
    }
    const passwordHash = await hashPassword(input.password)
    const { user, tokenVersion } = this.options.store.bootstrapAdmin(
      { username: input.username, nickname: input.nickname },
      passwordHash,
    )
    const principal = this.options.store.getActivePrincipal(user.id)!
    const signed = signJwt({ sub: user.id, ver: tokenVersion }, this.jwtSecret, this.sessionTtlSeconds)
    this.audit('rbac.bootstrap', actorId, { targetUserId: user.id })
    return { token: signed.token, expiresAt: signed.expiresAt, principal }
  }

  /**
   * 账号密码登录；仅支持通过用户名登录（自动去空白并转小写匹配）。
   * 附带「单 IP+单账号」与「单 IP 聚合」双维度防爆破限流（来源 IP 取底层 TCP remoteAddress，未解析 X-Forwarded-For）。
   */
  async login(username: unknown, password: unknown, remoteAddress?: string): Promise<LoginResponse> {
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
      throw authError('INVALID_ARGUMENTS', '请填写用户名和密码')
    }
    const normalizedUsername = username.trim().toLowerCase()
    const ipKey = remoteAddress?.trim() || 'unknown'
    const now = Date.now()
    if (this.ipLimiter.isLimited(ipKey, now)) {
      throw authError(GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED, '登录尝试过于频繁，请 15 分钟后再试')
    }

    const record = this.options.store.findAuthRecordByUsername(normalizedUsername)
    // 同一来源 IP 下将已存在账号归一到稳定「IP+userId」限流键：
    // 即使切换大小写或改名仍共享同一失败计数，也避免外部 IP 恶意锁死其他 IP 下的合法用户；
    // 多 IP 分布式撞库与反向代理共享 IP 场景需在网关前置代理层按真实客户端 IP 限流。
    const accountKey = record ? `${ipKey}:user:${record.id}` : `${ipKey}:raw:${normalizedUsername}`
    if (this.accountLimiter.isLimited(accountKey, now)) {
      throw authError(GATEWAY_ERROR_CODES.AUTH_RATE_LIMITED, '登录尝试过于频繁，请 15 分钟后再试')
    }

    if (!record) {
      this.accountLimiter.recordFailure(accountKey, now)
      this.ipLimiter.recordFailure(ipKey, now)
      throw authError(GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS, '用户名或密码不正确')
    }
    const matched = await verifyPassword(password, record.passwordHash)
    if (!matched) {
      this.accountLimiter.recordFailure(accountKey, now)
      this.ipLimiter.recordFailure(ipKey, now)
      this.audit('auth.login.failed', record.id, { remoteAddress: remoteAddress ?? null })
      throw authError(GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS, '用户名或密码不正确')
    }
    if (record.status !== 'active') {
      throw authError(GATEWAY_ERROR_CODES.USER_DISABLED, '当前账号已被禁用，请联系管理员')
    }

    this.accountLimiter.clear(accountKey)
    this.options.store.touchLastLogin(record.id)
    const principal = this.options.store.getActivePrincipal(record.id)
    if (!principal) {
      throw authError(GATEWAY_ERROR_CODES.USER_DISABLED, '当前账号已被禁用，请联系管理员')
    }
    const signed = signJwt({ sub: record.id, ver: record.tokenVersion }, this.jwtSecret, this.sessionTtlSeconds)
    this.audit('auth.login.succeeded', record.id, { remoteAddress: remoteAddress ?? null })
    return { token: signed.token, expiresAt: signed.expiresAt, principal }
  }

  /** 当前用户退出登录；revokeAll 为 true 时递增 token_version 使该用户所有旧 JWT 失效。 */
  logout(principal: AuthPrincipal, revokeAll?: boolean): void {
    if (revokeAll && principal.kind === 'user') {
      this.options.store.revokeUserTokens(principal.userId)
      this.audit('auth.logout.revoke_all', principal.userId)
      return
    }
    this.audit('auth.logout', principal.userId)
  }

  /** 当前真实用户修改本人密码；递增 token_version 使旧 JWT 失效，并返回新 JWT 供当前页无缝续签。 */
  async changeMyPassword(
    principal: AuthPrincipal,
    currentPassword: unknown,
    newPassword: unknown,
  ): Promise<ChangeMyPasswordResponse> {
    if (principal.kind !== 'user') {
      throw authError('INVALID_ARGUMENTS', 'Gateway Token 认证模式不支持修改用户密码')
    }
    if (typeof currentPassword !== 'string' || !currentPassword) {
      throw authError('INVALID_ARGUMENTS', '请提供当前密码')
    }
    if (!isValidPassword(newPassword)) {
      throw authError(GATEWAY_ERROR_CODES.PASSWORD_POLICY_VIOLATION, '新密码长度需在 8 到 128 个字符之间且不能包含控制字符')
    }
    const record = this.options.store.getAuthRecordById(principal.userId)
    if (!record || record.status !== 'active') {
      throw authError(GATEWAY_ERROR_CODES.USER_DISABLED, '当前账号不可用')
    }
    const matched = await verifyPassword(currentPassword, record.passwordHash)
    if (!matched) {
      throw authError(GATEWAY_ERROR_CODES.AUTH_INVALID_CREDENTIALS, '当前密码不正确')
    }
    const nextHash = await hashPassword(newPassword)
    const { tokenVersion } = this.options.store.updatePassword(principal.userId, nextHash)
    const signed = signJwt({ sub: principal.userId, ver: tokenVersion }, this.jwtSecret, this.sessionTtlSeconds)
    this.audit('auth.password.changed', principal.userId)
    return { token: signed.token, expiresAt: signed.expiresAt }
  }

  // ---- 角色管理 ----

  listRoles(): RoleView[] {
    return this.options.store.listRoles()
  }

  getRole(roleId: string): RoleView {
    const role = this.options.store.getRole(roleId)
    if (!role) throw authError(GATEWAY_ERROR_CODES.ROLE_NOT_FOUND, `角色不存在: ${roleId}`)
    return role
  }

  createRole(input: CreateRoleInput, actorId: string): RoleView {
    const role = this.options.store.createRole(input)
    this.audit('rbac.role.created', actorId, { roleId: role.id })
    return role
  }

  updateRole(roleId: string, input: UpdateRoleInput, expectedRevision: string | undefined, actorId: string): RoleView {
    const role = this.options.store.updateRole(roleId, input, expectedRevision)
    this.audit('rbac.role.updated', actorId, { roleId: role.id })
    return role
  }

  deleteRole(roleId: string, expectedRevision: string | undefined, actorId: string): void {
    this.options.store.deleteRole(roleId, expectedRevision)
    this.audit('rbac.role.deleted', actorId, { roleId })
  }

  // ---- 用户管理 ----

  listUsers(): UserView[] {
    return this.options.store.listUsers()
  }

  getUser(userId: string): UserView {
    const user = this.options.store.getUser(userId)
    if (!user) throw authError(GATEWAY_ERROR_CODES.USER_NOT_FOUND, `用户不存在: ${userId}`)
    return user
  }

  async createUser(input: CreateUserInput, actorId: string): Promise<UserView> {
    if (!isValidPassword(input.password)) {
      throw authError(GATEWAY_ERROR_CODES.PASSWORD_POLICY_VIOLATION, '密码长度需在 8 到 128 个字符之间且不能包含控制字符')
    }
    const passwordHash = await hashPassword(input.password)
    const user = this.options.store.createUser(
      {
        username: input.username,
        nickname: input.nickname,
        roleIds: input.roleIds,
        status: input.status,
      },
      passwordHash,
    )
    this.audit('rbac.user.created', actorId, { targetUserId: user.id })
    return user
  }

  updateUser(userId: string, input: UpdateUserInput, expectedRevision: string | undefined, actorId: string): UserView {
    const user = this.options.store.updateUser(userId, input, expectedRevision)
    this.audit('rbac.user.updated', actorId, { targetUserId: user.id, status: user.status })
    return user
  }

  async resetUserPassword(userId: string, newPassword: unknown, actorId: string): Promise<UserView> {
    if (!isValidPassword(newPassword)) {
      throw authError(GATEWAY_ERROR_CODES.PASSWORD_POLICY_VIOLATION, '新密码长度需在 8 到 128 个字符之间且不能包含控制字符')
    }
    const passwordHash = await hashPassword(newPassword)
    const { user } = this.options.store.updatePassword(userId, passwordHash)
    this.audit('rbac.user.password_reset', actorId, { targetUserId: user.id })
    return user
  }

  revokeUserSessions(userId: string, actorId: string): UserView {
    const user = this.options.store.revokeUserTokens(userId)
    this.audit('rbac.user.sessions_revoked', actorId, { targetUserId: user.id })
    return user
  }

  deleteUser(userId: string, expectedRevision: string | undefined, actorId: string): void {
    this.options.store.deleteUser(userId, expectedRevision)
    this.audit('rbac.user.deleted', actorId, { targetUserId: userId })
  }

  private audit(event: string, actorId: string, details?: Record<string, unknown>): void {
    try {
      this.options.logger?.log('info', 'RBAC', event, { actorId, ...details })
    } catch {
      // 审计日志回调异常不得阻断主业务。
    }
  }
}
