import type { FastifyInstance, FastifyRequest } from 'fastify'
import { principalHasPermission } from '../../../infrastructure/rbac/auth-service.js'
import type { VaultService } from '../../../infrastructure/vault-service.js'

/** 设置中心只管理保险库状态和口令；记录 CRUD 与秘密输入仅通过模型工具审批链完成。 */
export function registerVaultRoutes(app: FastifyInstance, vault: VaultService): void {
  const manage = { config: { requiredPermission: 'vault:manage' as const } }

  // 保险库初始化/解锁状态对已认证用户可读（支撑 chat:approve 审批区）；条目清单仍仅限 vault:manage 可见。
  app.get('/v1/vault', { config: { authenticatedOnly: true } }, async (request: FastifyRequest) => {
    const view = vault.getView()
    const canManageVault = Boolean(request.authPrincipal && principalHasPermission(request.authPrincipal, 'vault:manage'))
    return {
      vault: canManageVault ? view : { initialized: view.initialized, unlocked: view.unlocked, items: [] },
    }
  })

  app.post('/v1/vault/initialize', manage, async (request: FastifyRequest) => ({
    vault: await vault.initialize(passwordBody(request).password),
  }))

  app.post('/v1/vault/unlock', manage, async (request: FastifyRequest) => ({
    vault: await vault.unlock(passwordBody(request).password),
  }))

  app.post('/v1/vault/lock', manage, async () => ({ vault: vault.lock() }))

  app.post('/v1/vault/password', manage, async (request: FastifyRequest) => {
    const body = request.body as unknown
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidPasswordInput()
    const input = body as Record<string, unknown>
    if (typeof input.currentPassword !== 'string' || typeof input.newPassword !== 'string') throw invalidPasswordInput()
    return { vault: await vault.changePassword(input.currentPassword, input.newPassword) }
  })
}

function passwordBody(request: FastifyRequest): { password: string } {
  const body = request.body as unknown
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as Record<string, unknown>).password !== 'string') {
    throw invalidPasswordInput()
  }
  return { password: (body as Record<string, unknown>).password as string }
}

function invalidPasswordInput(): Error {
  return Object.assign(new Error('Vault password input is invalid'), { code: 'INVALID_ARGUMENTS' })
}
