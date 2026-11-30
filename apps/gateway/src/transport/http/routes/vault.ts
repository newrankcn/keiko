import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { VaultService } from '../../../infrastructure/vault-service.js'

/** 设置中心只管理保险库状态和口令；记录 CRUD 与秘密输入仅通过模型工具审批链完成。 */
export function registerVaultRoutes(app: FastifyInstance, vault: VaultService): void {
  app.get('/v1/vault', async () => ({ vault: vault.getView() }))

  app.post('/v1/vault/initialize', async (request: FastifyRequest) => ({
    vault: await vault.initialize(passwordBody(request).password),
  }))

  app.post('/v1/vault/unlock', async (request: FastifyRequest) => ({
    vault: await vault.unlock(passwordBody(request).password),
  }))

  app.post('/v1/vault/lock', async () => ({ vault: vault.lock() }))

  app.post('/v1/vault/password', async (request: FastifyRequest) => {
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
