import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_LIMITS, type SessionStore, type TaskRuntime } from '@keiko/protocol'
import type { WorkspaceService } from '@keiko/workspace'
import { OrcaAuthorization } from '../src/infrastructure/orca-token-plan/authorization.js'
import { OrcaCatalog } from '../src/infrastructure/orca-token-plan/catalog.js'
import { ORCA, ORCA_PREFIX } from '../src/infrastructure/orca-token-plan/config.js'
import { OrcaCredentials } from '../src/infrastructure/orca-token-plan/credentials.js'
import type { AuthPrincipal, AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { buildServer } from '../src/transport/http/server.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => { vi.useRealTimers(); while (cleanup.length) await cleanup.pop()!() })

const verificationUri = `${ORCA.origin}/oauth/device`
const verificationUriComplete = `${verificationUri}?user_code=WDJB-MJHT`
const grant = () => Response.json({
  access_token: 'private-token', refresh_token: 'private-refresh', token_type: 'Bearer', expires_in: 900, scope: ORCA.scopes.join(' '),
})

// 使用真实的 Gateway 鉴权钩子和路由；仅替换登录解析和 Orca 上游，不监听端口。
async function setup(basePath = '/keiko') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-routes-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const token = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/device_authorization')) return Response.json({ device_code: 'private-device', user_code: 'WDJB-MJHT',
      verification_uri: verificationUri, verification_uri_complete: verificationUriComplete, interval: 1, expires_in: 600 })
    return String(url).endsWith('/revoke') ? new Response(null) : grant()
  })
  const request = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: 'model-x', name: 'X', endpoints: ['/v1/messages'], thinkingLevels: ['low', 'high'] }] })
    : Response.json({ page: 1, total: 1, data: [{ packageId: 'pkg00001', name: '研发', enabled: true,
      packageEnabled: true, pointsBalance: '123.45', expireTime: null }] }))
  const orca = new OrcaCatalog(new OrcaAuthorization(new OrcaCredentials(root, 'test-instance'), token), request)
  cleanup.push(() => orca.close())
  const log = vi.fn()
  const denied = new Set<string>()
  const authService = {
    authenticateBearerToken(loginId: string): AuthPrincipal {
      const permissions: AuthPrincipal['permissions'] = denied.has(loginId) || loginId === 'viewer' ? []
        : loginId === 'member' ? ['chat:write'] : ['provider:manage']
      return { kind: 'user', loginId, userId: 'usr_test', username: 'test', nickname: 'Test', roles: [], isAdmin: false,
        permissions, permissionSet: new Set(permissions) }
    },
  } as AuthService
  const app = await buildServer({
    orca, authService, logger: { log }, gatewayAccess: { basePath }, gatewayToken: 'test-gateway',
    store: {} as SessionStore, workspaceService: {} as WorkspaceService, runtime: {} as TaskRuntime,
    agentConfig: { id: 'main', name: 'Main', modelId: '', workspace: root, accessMode: 'auto', limits: DEFAULT_AGENT_LIMITS },
  })
  cleanup.push(() => app.close())
  const send = (method: 'GET' | 'POST', suffix: string, login?: string, proof?: string) => app.inject({
    method, url: `${basePath === '/' ? '' : basePath}${ORCA_PREFIX}${suffix}`, headers: login ? { authorization: `Bearer ${login}` } : {},
    ...(proof ? { payload: { proof } } : {}),
  })
  return { send, log, request, token, denied }
}

describe('Orca Token Plan HTTP 边界', () => {
  it.each(['/', '/team/keiko-a'])('无对外地址且挂载路径为 %s 时可授权，进度与取消绑定同一登录', async (basePath) => {
    // 只替换轮询时钟，保留 Fastify 注入有正文请求时使用的 setImmediate。
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { send, log, token, request } = await setup(basePath)
    expect((await send('GET', '/status')).statusCode).toBe(401)
    expect((await send('GET', '/models', 'viewer')).statusCode).toBe(403)
    expect((await send('GET', '/status', 'member')).statusCode).toBe(403)
    for (const route of ['/oauth/start', '/sync', '/disconnect']) expect((await send('POST', route, 'member')).statusCode).toBe(403)
    const start = await send('POST', '/oauth/start', 'manager')
    expect(start.statusCode).toBe(200)
    expect(start.headers['cache-control']).toBe('no-store')
    const { id, proof, expiresAt } = start.json().data
    expect(start.json().data).toEqual({ id, proof, expiresAt, status: 'waiting', userCode: 'WDJB-MJHT', verificationUri, verificationUriComplete })
    const flow = `/oauth/flows/${id}`
    expect((await send('GET', '/oauth/callback', 'manager')).statusCode).toBe(404)
    expect((await send('POST', `${flow}/complete`, 'manager', proof)).statusCode).toBe(404)
    expect((await send('GET', flow, 'other-login')).statusCode).toBe(409)
    expect((await send('POST', `${flow}/cancel`, 'other-login', proof)).statusCode).toBe(409)
    expect((await send('POST', `${flow}/cancel`, 'manager', 'invalid-proof')).statusCode).toBe(409)
    expect((await send('GET', flow, 'manager')).json().data).toEqual({ id, expiresAt, status: 'waiting' })
    expect(token).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    const progress = await send('GET', flow, 'manager')
    expect(progress.json().data.status).toBe('completed')
    expect((await send('POST', `${flow}/cancel`, 'manager', proof)).json().data.status).toBe('completed')
    expect(token).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(2)
    const status = await send('GET', '/status', 'manager')
    expect(status.json().data).toMatchObject({ authorization: 'authorized', pointsBalance: '123.45', authorizing: false })
    expect(status.json().data).not.toHaveProperty('callbackUrl')
    const models = await send('GET', '/models', 'member')
    expect(models.headers['cache-control']).toBe('no-store')
    expect(models.json().data.models).toMatchObject([{ modelId: 'orca-pkg00001/model-x', thinkingLevels: ['low', 'high'] }])
    expect(models.body).not.toMatch(/pointsBalance|123\.45|generation|authorization|expireTime/)
    expect(request).toHaveBeenCalledTimes(2)
    expect((await send('POST', '/sync', 'manager')).statusCode).toBe(200)
    expect(request).toHaveBeenCalledTimes(4)
    expect((await send('POST', '/disconnect', 'manager')).json().data.authorization).toBe('disconnected')
    expect((await send('GET', '/models', 'member')).json().data.models).toEqual([])
    expect(request).toHaveBeenCalledTimes(4)
    expect(JSON.stringify([log.mock.calls, start.body, progress.body, status.body, models.body])).not.toMatch(/private-device|private-token|private-refresh/)
  })

  it('初次同步失败不撤回授权或在读取时重试，管理员可单独恢复目录', async () => {
    vi.useFakeTimers()
    const { send, token, request } = await setup()
    const { id } = (await send('POST', '/oauth/start', 'manager')).json().data
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await vi.advanceTimersByTimeAsync(1000)
    expect((await send('GET', `/oauth/flows/${id}`, 'manager')).json().data.status).toBe('completed')
    expect((await send('GET', '/status', 'manager')).json().data).toMatchObject({
      authorization: 'authorized', syncFailed: true, pointsBalance: null, syncedAt: null,
    })
    expect((await send('GET', '/models', 'member')).json().data.models).toEqual([])
    expect(request).toHaveBeenCalledTimes(1)
    expect((await send('POST', '/sync', 'manager')).json().data).toMatchObject({ syncFailed: false, pointsBalance: '123.45' })
    expect(request).toHaveBeenCalledTimes(3)
    expect(token).toHaveBeenCalledTimes(2)
  })

  it('发起登录失去管理权限时不落盘，在途返回的授权仅用于撤销', async () => {
    vi.useFakeTimers()
    const { send, token, request, denied } = await setup()
    const { id } = (await send('POST', '/oauth/start', 'manager')).json().data
    const pending = Promise.withResolvers<Response>()
    token.mockReturnValueOnce(pending.promise)
    await vi.advanceTimersByTimeAsync(1000)
    expect(token).toHaveBeenCalledTimes(2)
    denied.add('manager')
    pending.resolve(grant())
    await vi.advanceTimersByTimeAsync(10)
    expect(token).toHaveBeenCalledTimes(3)
    expect(token.mock.calls[2][0]).toBe(`${ORCA.issuer}/oauth2/revoke`)
    expect((await send('GET', `/oauth/flows/${id}`, 'manager')).statusCode).toBe(403)
    expect((await send('GET', '/status', 'other-login')).json().data).toMatchObject({ authorization: 'disconnected', authorizing: false })
    expect(request).not.toHaveBeenCalled()
  })
})
