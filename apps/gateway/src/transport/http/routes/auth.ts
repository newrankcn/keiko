import type { FastifyInstance } from 'fastify'
import {
  gatewaySuccess,
  type AuthModeResponse,
  type AuthPrincipalView,
  type BootstrapAdminInput,
  type ChangeMyPasswordInput,
  type ChangeMyPasswordResponse,
  type LoginInput,
  type LoginResponse,
  type LogoutInput,
  type RenewSessionResponse,
} from '@keiko/protocol/gateway'
import type { AuthPrincipal, AuthService } from '../../../infrastructure/rbac/auth-service.js'

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}

function requireJsonObject<T>(value: unknown, allowedKeys: readonly string[]): T {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowedKeys.includes(key))
  ) {
    throw invalid('请求体必须是仅含约定字段的 JSON 对象')
  }
  return value as T
}

function toPrincipalView(principal: AuthPrincipal): AuthPrincipalView {
  return {
    kind: principal.kind,
    userId: principal.userId,
    username: principal.username,
    nickname: principal.nickname,
    isAdmin: principal.isAdmin,
    roles: principal.roles,
    permissions: principal.permissions,
  }
}

/** 注册登录、模式探测、首个管理员初始化、当前身份查询、改密与退出登录路由。 */
export function registerAuthRoutes(app: FastifyInstance, authService: AuthService, hooks?: {
  onLogout(token: string, principal: AuthPrincipal, revokeAll: boolean): void
  onRenew(principal: AuthPrincipal, token: string): void
}): void {
  app.get('/v1/auth/mode', { config: { publicAuth: true } }, async (_request, reply): Promise<AuthModeResponse> => {
    reply.header('Cache-Control', 'no-store')
    return authService.getAuthMode()
  })

  app.post<{ Body: LoginInput }>(
    '/v1/auth/login',
    { config: { publicAuth: true }, bodyLimit: 4096 },
    async (request, reply): Promise<LoginResponse> => {
      reply.header('Cache-Control', 'no-store')
      const body = requireJsonObject<Partial<LoginInput>>(request.body, ['username', 'password'])
      return authService.login(body.username, body.password, request.raw.socket.remoteAddress)
    },
  )

  app.post<{ Body: BootstrapAdminInput }>(
    '/v1/auth/bootstrap',
    { config: { authenticatedOnly: true }, bodyLimit: 4096 },
    async (request, reply): Promise<LoginResponse> => {
      reply.header('Cache-Control', 'no-store')
      const principal = request.authPrincipal
      if (!request.bootstrapWithoutCredentials && principal?.kind !== 'gateway-token') {
        throw Object.assign(new Error('初始化首个管理员仅接受免 Token 建号请求或 Gateway Token'), { code: 'PERMISSION_DENIED' })
      }
      const body = requireJsonObject<Partial<BootstrapAdminInput>>(request.body, ['username', 'nickname', 'password'])
      const result = await authService.bootstrapAdmin(
        {
          username: body.username as string,
          nickname: body.nickname as string,
          password: body.password as string,
        },
        principal?.userId ?? 'system:unauthenticated-bootstrap',
      )
      return reply.status(201).send(result)
    },
  )

  app.get('/v1/auth/me', { config: { authenticatedOnly: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const principal = request.authPrincipal
    if (!principal) {
      throw Object.assign(new Error('Gateway authentication token is required'), { code: 'GATEWAY_AUTH_REQUIRED' })
    }
    return { principal: toPrincipalView(principal) }
  })

  app.post<{ Body: LogoutInput }>(
    '/v1/auth/logout',
    { config: { authenticatedOnly: true }, bodyLimit: 1024 },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const raw = request.body === undefined || request.body === null ? {} : request.body
      const body = requireJsonObject<Partial<LogoutInput>>(raw, ['revokeAll'])
      if (body.revokeAll !== undefined && typeof body.revokeAll !== 'boolean') {
        throw invalid('revokeAll 必须为布尔值')
      }
      if (request.authPrincipal) {
        authService.logout(request.authPrincipal, body.revokeAll)
        const bearer = request.headers.authorization
        if (bearer?.startsWith('Bearer ')) hooks?.onLogout(bearer.slice(7).trim(), request.authPrincipal, body.revokeAll === true)
      }
      return reply.status(200).send(gatewaySuccess(null))
    },
  )

  app.post<{ Body: Record<string, never> }>(
    '/v1/auth/session/renew',
    { config: { authenticatedOnly: true }, bodyLimit: 1024 },
    async (request, reply): Promise<RenewSessionResponse> => {
      reply.header('Cache-Control', 'no-store')
      const raw: unknown = request.body
      if (raw !== undefined && raw !== null && raw !== '') {
        requireJsonObject(raw, [])
      }
      const principal = request.authPrincipal
      if (!principal) {
        throw Object.assign(new Error('Gateway authentication token is required'), { code: 'GATEWAY_AUTH_REQUIRED' })
      }
      if (principal.kind !== 'user') {
        throw invalid('仅账号登录凭据支持续期')
      }
      const bearer = request.headers.authorization
      const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length).trim() : ''
      if (!token) {
        throw Object.assign(new Error('Gateway authentication token is required'), { code: 'GATEWAY_AUTH_REQUIRED' })
      }
      const renewed = authService.renewSession(token)
      hooks?.onRenew(principal, renewed.token)
      return renewed
    },
  )

  app.post<{ Body: ChangeMyPasswordInput }>(
    '/v1/auth/password',
    { config: { authenticatedOnly: true }, bodyLimit: 4096 },
    async (request, reply): Promise<ChangeMyPasswordResponse> => {
      reply.header('Cache-Control', 'no-store')
      const principal = request.authPrincipal
      if (!principal) {
        throw Object.assign(new Error('Gateway authentication token is required'), { code: 'GATEWAY_AUTH_REQUIRED' })
      }
      const body = requireJsonObject<Partial<ChangeMyPasswordInput>>(request.body, ['currentPassword', 'newPassword'])
      return authService.changeMyPassword(principal, body.currentPassword, body.newPassword)
    },
  )

  app.post(
    '/v1/auth/gateway-token-web-login/disable',
    { config: { requiredPermission: 'system:manage' }, bodyLimit: 1024 },
    async (request, reply): Promise<AuthModeResponse> => {
      reply.header('Cache-Control', 'no-store')
      if (request.body !== undefined && request.body !== null) {
        requireJsonObject(request.body, [])
      }
      return authService.disableGatewayTokenWebLogin(request.authPrincipal!.userId)
    },
  )
}
