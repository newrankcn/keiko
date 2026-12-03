import type { FastifyInstance } from 'fastify'
import {
  gatewaySuccess,
  RBAC_PERMISSION_GROUPS,
  RBAC_PERMISSIONS,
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

/** 注册用户管理、自定义角色管理与权限点目录路由；统一受 rbac:manage 权限保护。 */
export function registerRbacRoutes(app: FastifyInstance, authService: AuthService): void {
  const manageConfig = { config: { requiredPermission: 'rbac:manage' as const } }

  app.get('/v1/permissions', manageConfig, async (): Promise<PermissionCatalogResponse> => ({
    groups: RBAC_PERMISSION_GROUPS,
    permissions: RBAC_PERMISSIONS,
  }))

  // ---- 角色管理 ----

  app.get('/v1/roles', manageConfig, async () => ({
    roles: authService.listRoles(),
  }))

  app.get<{ Params: { roleId: string } }>('/v1/roles/:roleId', manageConfig, async (request, reply) => {
    const role = authService.getRole(request.params.roleId)
    setEntityTag(reply, role.revision)
    return { role }
  })

  app.post<{ Body: CreateRoleInput }>('/v1/roles', manageConfig, async (request, reply) => {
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

  app.put<{ Params: { roleId: string }; Body: UpdateRoleInput }>('/v1/roles/:roleId', manageConfig, async (request, reply) => {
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

  app.delete<{ Params: { roleId: string } }>('/v1/roles/:roleId', manageConfig, async (request, reply) => {
    authService.deleteRole(request.params.roleId, parseIfMatch(request), request.authPrincipal!.userId)
    return reply.status(200).send(gatewaySuccess(null))
  })

  // ---- 用户管理 ----

  app.get('/v1/users', manageConfig, async () => ({
    users: authService.listUsers(),
  }))

  app.get<{ Params: { userId: string } }>('/v1/users/:userId', manageConfig, async (request, reply) => {
    const user = authService.getUser(request.params.userId)
    setEntityTag(reply, user.revision)
    return { user }
  })

  app.post<{ Body: CreateUserInput }>('/v1/users', manageConfig, async (request, reply) => {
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

  app.patch<{ Params: { userId: string }; Body: UpdateUserInput }>('/v1/users/:userId', manageConfig, async (request, reply) => {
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
    manageConfig,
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
    manageConfig,
    async (request, reply) => {
      const user = authService.revokeUserSessions(request.params.userId, request.authPrincipal!.userId)
      setEntityTag(reply, user.revision)
      return { user }
    },
  )

  app.delete<{ Params: { userId: string } }>('/v1/users/:userId', manageConfig, async (request, reply) => {
    authService.deleteUser(request.params.userId, parseIfMatch(request), request.authPrincipal!.userId)
    return reply.status(200).send(gatewaySuccess(null))
  })
}
