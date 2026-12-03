import type { FastifyInstance } from 'fastify'
import {
  gatewaySuccess,
  PERMISSION_GROUPS,
  PERMISSIONS,
  type CreateRoleInput,
  type CreateUserInput,
  type PermissionCatalogResponse,
  type ResetUserPasswordInput,
  type UpdateRoleInput,
  type UpdateUserInput,
} from '@keiko/protocol/gateway'
import type { AuthService } from '../../../infrastructure/rbac/auth-service.js'
import { parseIfMatch, setEntityTag } from '../concurrency.js'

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

/**
 * 注册用户管理、自定义角色管理与权限点目录路由：
 * - 角色与权限目录受 `role:manage` 保护（其中 `GET /v1/roles` 同时放行 `user:manage` 以支持用户分配角色）；
 * - 用户生命周期管理受 `user:manage` 保护。
 */
export function registerRbacRoutes(app: FastifyInstance, authService: AuthService): void {
  const roleManageConfig = { config: { requiredPermission: 'role:manage' as const } }
  const roleListConfig = { config: { requiredPermission: ['role:manage', 'user:manage'] as const } }
  const userManageConfig = { config: { requiredPermission: 'user:manage' as const } }

  app.get('/v1/permissions', roleManageConfig, async (): Promise<PermissionCatalogResponse> => ({
    groups: PERMISSION_GROUPS,
    permissions: PERMISSIONS,
  }))

  // ---- 角色管理 ----

  app.get('/v1/roles', roleListConfig, async () => ({
    roles: authService.listRoles(),
  }))

  app.get<{ Params: { roleId: string } }>('/v1/roles/:roleId', roleManageConfig, async (request, reply) => {
    const role = authService.getRole(request.params.roleId)
    setEntityTag(reply, role.revision)
    return { role }
  })

  app.post<{ Body: CreateRoleInput }>('/v1/roles', roleManageConfig, async (request, reply) => {
    const body = requireJsonObject<Partial<CreateRoleInput>>(request.body, ['id', 'name', 'description', 'permissions'])
    const role = authService.createRole(
      {
        id: body.id,
        name: body.name as string,
        description: body.description,
        permissions: body.permissions as CreateRoleInput['permissions'],
      },
      request.authPrincipal!.userId,
    )
    setEntityTag(reply, role.revision)
    return reply.status(201).send({ role })
  })

  app.put<{ Params: { roleId: string }; Body: UpdateRoleInput }>('/v1/roles/:roleId', roleManageConfig, async (request, reply) => {
    const body = requireJsonObject<Partial<UpdateRoleInput>>(request.body, ['name', 'description', 'permissions'])
    const role = authService.updateRole(
      request.params.roleId,
      body,
      parseIfMatch(request),
      request.authPrincipal!.userId,
    )
    setEntityTag(reply, role.revision)
    return { role }
  })

  app.delete<{ Params: { roleId: string } }>('/v1/roles/:roleId', roleManageConfig, async (request, reply) => {
    authService.deleteRole(request.params.roleId, parseIfMatch(request), request.authPrincipal!.userId)
    return reply.status(200).send(gatewaySuccess(null))
  })

  // ---- 用户管理 ----

  app.get('/v1/users', userManageConfig, async () => ({
    users: authService.listUsers(),
  }))

  app.get<{ Params: { userId: string } }>('/v1/users/:userId', userManageConfig, async (request, reply) => {
    const user = authService.getUser(request.params.userId)
    setEntityTag(reply, user.revision)
    return { user }
  })

  app.post<{ Body: CreateUserInput }>('/v1/users', userManageConfig, async (request, reply) => {
    const body = requireJsonObject<Partial<CreateUserInput>>(request.body, [
      'username',
      'nickname',
      'password',
      'roleIds',
      'status',
    ])
    const user = await authService.createUser(
      {
        username: body.username as string,
        nickname: body.nickname as string,
        password: body.password as string,
        roleIds: body.roleIds as readonly string[],
        status: body.status,
      },
      request.authPrincipal!.userId,
    )
    setEntityTag(reply, user.revision)
    return reply.status(201).send({ user })
  })

  app.patch<{ Params: { userId: string }; Body: UpdateUserInput }>('/v1/users/:userId', userManageConfig, async (request, reply) => {
    const body = requireJsonObject<Partial<UpdateUserInput>>(request.body, ['username', 'nickname', 'status', 'roleIds'])
    const user = authService.updateUser(
      request.params.userId,
      body,
      parseIfMatch(request),
      request.authPrincipal!.userId,
    )
    setEntityTag(reply, user.revision)
    return { user }
  })

  app.post<{ Params: { userId: string }; Body: ResetUserPasswordInput }>(
    '/v1/users/:userId/reset-password',
    userManageConfig,
    async (request, reply) => {
      const body = requireJsonObject<Partial<ResetUserPasswordInput>>(request.body, ['newPassword'])
      const user = await authService.resetUserPassword(
        request.params.userId,
        body.newPassword,
        request.authPrincipal!.userId,
      )
      setEntityTag(reply, user.revision)
      return { user }
    },
  )

  app.post<{ Params: { userId: string } }>(
    '/v1/users/:userId/revoke-sessions',
    userManageConfig,
    async (request, reply) => {
      const user = authService.revokeUserSessions(request.params.userId, request.authPrincipal!.userId)
      setEntityTag(reply, user.revision)
      return { user }
    },
  )

  app.delete<{ Params: { userId: string } }>('/v1/users/:userId', userManageConfig, async (request, reply) => {
    authService.deleteUser(request.params.userId, parseIfMatch(request), request.authPrincipal!.userId)
    return reply.status(200).send(gatewaySuccess(null))
  })
}
