import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore, TaskRuntime } from '@keiko/protocol'
import type { WorkspaceService } from '@keiko/workspace'
import { OrcaAuthorization } from '../src/infrastructure/orca-token-plan/authorization.js'
import { OrcaCatalog } from '../src/infrastructure/orca-token-plan/catalog.js'
import { ORCA, ORCA_CALLBACK, ORCA_PREFIX } from '../src/infrastructure/orca-token-plan/config.js'
import { OrcaCredentials } from '../src/infrastructure/orca-token-plan/credentials.js'
import type { AuthPrincipal, AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { orcaCallback } from '../src/transport/http/routes/orca-token-plan.js'
import { buildServer } from '../src/transport/http/server.js'

const cleanup: Array<() => unknown> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

// 使用真实的 Gateway 鉴权钩子和路由；仅替换登录解析和 Orca 上游，不监听端口。
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-routes-'))
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const token = vi.fn<typeof fetch>(async () => Response.json({
    access_token: 'private-token', refresh_token: 'private-refresh', token_type: 'Bearer', expires_in: 900, scope: ORCA.scopes.join(' '),
  }))
  const request = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: 'model-x', name: 'X', endpoints: ['/v1/messages'] }] })
    : Response.json({ page: 1, total: 1, data: [{ packageId: 'pkg00001', name: '研发', enabled: true,
      packageEnabled: true, pointsBalance: '123.45', expireTime: null }] }))
  const orca = new OrcaCatalog(new OrcaAuthorization(new OrcaCredentials(root, 'test-instance'), token), request)
  cleanup.push(() => orca.close())
  const log = vi.fn()
  const authService = {
    authenticateBearerToken(loginId: string): AuthPrincipal {
      const permissions: AuthPrincipal['permissions'] = loginId === 'viewer' ? [] : loginId === 'member' ? ['chat:write'] : ['provider:manage']
      return { kind: 'user', loginId, userId: 'usr_test', username: 'test', nickname: 'Test', roles: [], isAdmin: false,
        permissions, permissionSet: new Set(permissions) }
    },
  } as AuthService
  const app = await buildServer({
    orca, authService, logger: { log }, gatewayAccess: { publicUrl: 'https://team.example/keiko' }, gatewayToken: 'test-gateway',
    store: {} as SessionStore, workspaceService: {} as WorkspaceService, runtime: {} as TaskRuntime,
    agentConfig: { id: 'main', name: 'Main', modelId: '', workspace: root, accessMode: 'auto', systemPrompt: '',
      maxModelTurns: 0, toolTimeoutMs: 30000, approvalTimeoutMs: 60000 },
  })
  cleanup.push(() => app.close())
  const send = (method: 'GET' | 'POST' | 'HEAD', suffix: string, login?: string, proof?: string) => app.inject({
    method, url: `/keiko${ORCA_PREFIX}${suffix}`, headers: login ? { authorization: `Bearer ${login}` } : {},
    ...(proof ? { payload: { proof } } : {}),
  })
  return { send, log, request, token }
}

describe('Orca Token Plan HTTP 边界', () => {
  it('直连回环使用实际端口和挂载路径，转发或异机请求不回退到本机', () => {
    const status = { port: 47580, basePath: '/team' }
    const source = (origin: string, extra = {}, remoteAddress = '127.0.0.1') => ({
      method: 'POST', headers: { origin, ...extra }, raw: { socket: { localAddress: '127.0.0.1', remoteAddress, localPort: status.port } },
    } as unknown as FastifyRequest)
    const origin = 'http://localhost:47580'
    expect(orcaCallback(source(origin), status)).toBe(`http://127.0.0.1:47580/team${ORCA_CALLBACK}`)
    expect(orcaCallback(source(origin, { 'x-forwarded-for': '127.0.0.1' }), status)).toBeNull()
    expect(orcaCallback(source(origin, {}, '192.0.2.2'), status)).toBeNull()
    expect(orcaCallback(source('http://localhost:16369'), status)).toBeNull()
    expect(orcaCallback(source('http://example.org:47580'), status)).toBeNull()
  })

  it('初次同步失败不撤回授权或在读取时重试，管理员可单独恢复目录', async () => {
    const { send, token, request } = await setup()
    const { authorizationUrl, id, proof } = (await send('POST', '/oauth/start', 'manager')).json().data
    const state = new URL(authorizationUrl).searchParams.get('state')!
    const query = new URLSearchParams({ iss: ORCA.issuer, state, code: 'test-code' })
    expect((await send('GET', '/oauth/callback?' + query)).statusCode).toBe(200)
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
    const complete = await send('POST', '/oauth/flows/' + id + '/complete', 'manager', proof)
    expect(complete.json().data.status).toBe('completed')
    expect((await send('GET', '/status', 'manager')).json().data).toMatchObject({
      authorization: 'authorized', syncFailed: true, pointsBalance: null, syncedAt: null,
    })
    expect((await send('GET', '/models', 'member')).json().data.models).toEqual([])
    expect(request).toHaveBeenCalledTimes(1)
    expect((await send('POST', '/sync', 'manager')).json().data).toMatchObject({ syncFailed: false, pointsBalance: '123.45' })
    expect(request).toHaveBeenCalledTimes(3)
    expect(token).toHaveBeenCalledTimes(1)
  })

  it('同一登录完成授权只同步一次；列表、轮询、重复完成和取消均不刷新，只有管理者可主动同步', async () => {
    const { send, log, token, request } = await setup()
    expect((await send('GET', '/status')).statusCode).toBe(401)
    expect((await send('GET', '/models', 'viewer')).statusCode).toBe(403)
    expect((await send('GET', '/status', 'member')).statusCode).toBe(403)
    for (const route of ['/oauth/start', '/sync', '/disconnect']) expect((await send('POST', route, 'member')).statusCode).toBe(403)
    const start = await send('POST', '/oauth/start', 'manager')
    expect(start.statusCode).toBe(200)
    expect(start.headers['cache-control']).toBe('no-store')
    const { authorizationUrl, id, proof } = start.json().data
    const query = new URL(authorizationUrl).searchParams
    expect(query.get('redirect_uri')).toBe(`https://team.example/keiko${ORCA_CALLBACK}`)
    const callback = `/oauth/callback?${new URLSearchParams({ state: query.get('state')!, iss: ORCA.issuer, code: 'private-code' })}`
    expect((await send('HEAD', callback)).statusCode).not.toBe(200)
    const received = await send('GET', callback)
    expect(received.statusCode).toBe(200)
    expect(received.headers['referrer-policy']).toBe('no-referrer')
    expect(received.body).not.toContain('private-code')
    expect((await send('GET', callback)).statusCode).toBe(400)
    const flow = `/oauth/flows/${id}`
    expect((await send('GET', flow, 'manager')).json().data.status).toBe('received')
    expect((await send('POST', `${flow}/complete`, 'other-login', proof)).statusCode).toBe(409)
    expect((await send('POST', `${flow}/complete`, 'member', proof)).statusCode).toBe(403)
    expect(token).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    for (const action of ['complete', 'complete', 'cancel']) {
      const response = await send('POST', `${flow}/${action}`, 'manager', proof)
      expect(response.json().data.status).toBe('completed')
    }
    expect(token).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)
    const status = await send('GET', '/status', 'manager')
    expect(status.json().data).toMatchObject({ authorization: 'authorized', pointsBalance: '123.45' })
    const models = await send('GET', '/models', 'member')
    expect(models.headers['cache-control']).toBe('no-store')
    expect(models.json().data.models).toMatchObject([{ modelId: 'orca-pkg00001/model-x' }])
    expect(models.body).not.toMatch(/pointsBalance|123\.45|generation|authorization|callbackUrl|expireTime/)
    expect(request).toHaveBeenCalledTimes(2)
    expect((await send('POST', '/sync', 'manager')).statusCode).toBe(200)
    expect(request).toHaveBeenCalledTimes(4)
    const disconnected = await send('POST', '/disconnect', 'manager')
    expect(disconnected.json().data.authorization).toBe('disconnected')
    expect((await send('GET', '/models', 'member')).json().data.models).toEqual([])
    expect(request).toHaveBeenCalledTimes(4)
    expect(JSON.stringify([log.mock.calls, status.body, models.body])).not.toMatch(/private-code|private-token|private-refresh/)
  })
})
