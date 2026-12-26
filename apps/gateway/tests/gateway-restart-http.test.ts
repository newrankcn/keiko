import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, SessionStore, TaskRuntime } from '@keiko/protocol'
import { getGatewayHttpError, type GatewayRestartInput, type GatewayRestartOperation, type GatewayRestartStatus } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import type { BackupService } from '../src/infrastructure/backup/backup-service.js'
import { createGatewayTokenPrincipal, type AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { buildServer } from '../src/transport/http/server.js'

const URL = '/v1/system/restart'
const input: GatewayRestartInput = {
  source: { instanceId: 'keiko-example', pid: 101, startedAt: '2026-12-25T00:00:00.000Z' },
  restoreRevision: null,
  previousOperationId: null,
}
const operation: GatewayRestartOperation = { id: '11111111-1111-4111-8111-111111111111', idempotencyKey: 'request',
  source: input.source, state: 'running', startedAt: input.source.startedAt }
const servers: FastifyInstance[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

async function setup(requireAuth = true) {
  const admin = createGatewayTokenPrincipal()
  const authority = { ...admin, kind: 'user', isAdmin: false, permissions: ['system:manage'], permissionSet: new Set(['system:manage'] as const) } as const
  const ordinary = { ...admin, kind: 'user', isAdmin: false, permissions: ['chat:read'], permissionSet: new Set(['chat:read'] as const) } as const
  const authService = { authenticateBearerToken: (token: string) => token === 'ops' ? authority : token === 'reader' ? ordinary : null }
  const launch = vi.fn()
  const systemRestart = {
    isBlocked: vi.fn(() => false),
    status: vi.fn(async (): Promise<GatewayRestartStatus> => ({ supported: true, confirmation: input, operation: null })),
    operation: vi.fn(async (key?: string) => key === 'request' ? operation : null),
    submit: vi.fn(async (_key: string, _input: GatewayRestartInput) => ({ operation, launch })),
  }
  const backups = { cancelPendingRestore: vi.fn() }
  const app = await buildServer({ requireAuth, gatewayToken: 'test-token', authService: authService as unknown as AuthService,
    store: {} as SessionStore, runtime: {} as TaskRuntime, workspaceService: {} as WorkspaceService,
    agentConfig: {} as AgentConfig, systemRestart, systemBackups: backups as unknown as BackupService })
  servers.push(app)
  return { app, systemRestart, launch, backups }
}

describe('系统重启 HTTP', () => {
  it('仅接受认证且有 system:manage 的主体；不允许指定其他服务或命令', async () => {
    const { app, systemRestart } = await setup()
    for (const method of ['GET', 'POST'] as const) {
      const payload = method === 'POST' ? input : undefined
      const anonymous = await app.inject({ method, url: URL, payload })
      expect(anonymous.statusCode).toBe(401)
      expect(anonymous.headers['cache-control']).toBe('no-store')
      expect((await app.inject({ method, url: URL, payload, headers: { authorization: 'Bearer reader' } })).statusCode).toBe(403)
    }
    const headers = { authorization: 'Bearer ops', 'idempotency-key': 'request' }
    expect((await app.inject({ method: 'POST', url: URL, headers, payload: { ...input, command: 'other' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: URL, headers: { authorization: 'Bearer ops' }, payload: input })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${URL}?key=request&scope=system`, headers })).statusCode).toBe(400)
    expect(systemRestart.submit).not.toHaveBeenCalled()
  })

  it('返回 202 后启动任务，断线后的查询不引发另一次提交', async () => {
    const { app, systemRestart, launch } = await setup()
    const headers = { authorization: 'Bearer ops', 'idempotency-key': 'request' }
    const preflight = await app.inject({ url: URL, headers })
    expect(preflight.headers['cache-control']).toBe('no-store')
    expect(preflight.json().data.confirmation).toEqual(input)
    const response = await app.inject({ method: 'POST', url: URL, headers, payload: input })
    expect(response.statusCode).toBe(202)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json().data).toEqual(operation)
    expect(systemRestart.submit).toHaveBeenCalledWith('request', input)
    expect(app.server.listening).toBe(false)
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce())
    expect((await app.inject({ url: `${URL}?key=request`, headers })).json().data).toEqual(operation)
    expect((await app.inject({ url: `${URL}?key=other`, headers })).json().data).toBeNull()
    expect(systemRestart.submit).toHaveBeenCalledOnce()
  })

  it('已经过请求准入的恢复变更也不能在重启受理后提交', async () => {
    const { app, systemRestart, backups } = await setup()
    systemRestart.isBlocked.mockReturnValueOnce(false).mockReturnValue(true)
    const response = await app.inject({ method: 'DELETE', url: '/v1/system/backups/restore/pending',
      headers: { authorization: 'Bearer ops' } })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe(getGatewayHttpError('GATEWAY_RESTART_BUSY').code)
    expect(backups.cancelPendingRestore).not.toHaveBeenCalled()
  })

  it('关闭鉴权的嵌入式服务不会开放重启操作', async () => {
    const { app, systemRestart } = await setup(false)
    const response = await app.inject({ method: 'POST', url: URL, headers: { 'idempotency-key': 'request' }, payload: input })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe(getGatewayHttpError('GATEWAY_RESTART_UNAVAILABLE').code)
    expect(systemRestart.submit).not.toHaveBeenCalled()
  })
})
