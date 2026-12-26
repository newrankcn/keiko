import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentConfig, SessionStore, TaskRuntime } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES, parseGatewayAccessSettings } from '@keiko/protocol/gateway'
import type { GatewayAccessSettings, GatewayState, McpOAuthFlowView } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import { McpRuntime } from '@keiko/mcp-runtime'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import type { StorageCoordinator } from '../src/infrastructure/database/storage-coordinator.js'
import { McpJsonConfigStore } from '../src/infrastructure/mcp-config-store.js'
import { McpFileOAuthStore } from '../src/infrastructure/mcp-oauth-store.js'
import { McpServerRegistry } from '../src/infrastructure/mcp-server-registry.js'
import { McpServerService } from '../src/infrastructure/mcp-server-service.js'
import { AuthService } from '../src/infrastructure/rbac/auth-service.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'
import type { WebUpdateService } from '../src/infrastructure/web-update-service.js'
import { buildServer } from '../src/transport/http/server.js'

const GATEWAY_TOKEN = 'test-gateway-token-mcp-oauth-123456'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function startSimpleOAuthMcpServer() {
  const codes = new Map<string, { codeChallenge: string; redirectUri: string }>()
  const tokens = new Set<string>()
  const registeredRedirectUris: string[] = []
  const exchangedRedirectUris: Array<string | null> = []
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const url = new URL(req.url ?? '/', origin)

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['tools'],
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
        authorization_response_iss_parameter_supported: true,
      }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[] }
      registeredRedirectUris.push(...(body.redirect_uris ?? []))
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        client_id: 'route-dcr-client',
        redirect_uris: body.redirect_uris ?? [],
        token_endpoint_auth_method: 'none',
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri')!
      const state = url.searchParams.get('state')!
      const code = `code-${crypto.randomBytes(6).toString('hex')}`
      codes.set(code, { codeChallenge: url.searchParams.get('code_challenge') ?? '', redirectUri })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', state)
      target.searchParams.set('iss', origin)
      res.writeHead(302, { location: target.href }).end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const params = new URLSearchParams(await readBody(req))
      const code = params.get('code') ?? ''
      const verifier = params.get('code_verifier') ?? ''
      const record = codes.get(code)
      const redirectUri = params.get('redirect_uri')
      exchangedRedirectUris.push(redirectUri)
      if (!record || redirectUri !== record.redirectUri ||
          crypto.createHash('sha256').update(verifier).digest('base64url') !== record.codeChallenge) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      codes.delete(code)
      const token = `route-access-secret-${crypto.randomBytes(6).toString('hex')}`
      tokens.add(token)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        access_token: token,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: `route-refresh-secret-${crypto.randomBytes(6).toString('hex')}`,
        scope: 'tools',
      }))
      return
    }
    if (url.pathname === '/mcp') {
      if (req.method === 'GET') { res.writeHead(405).end(); return }
      if (req.method === 'DELETE') { res.writeHead(204).end(); return }
      const auth = req.headers.authorization
      const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
      if (!tokens.has(token)) {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        }).end()
        return
      }
      const body = JSON.parse(await readBody(req)) as { id?: number; method: string }
      if (body.method === 'notifications/initialized') { res.writeHead(202).end(); return }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'route-mcp', version: '1.0.0' } },
        }))
        return
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] },
        }))
        return
      }
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
  return { mcpUrl: `${origin}/mcp`, origin, registeredRedirectUris, exchangedRedirectUris }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function createTestApp(gatewayAccess?: GatewayAccessSettings) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-mcp-oauth-routes-')))
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))

  const db = new Database(':memory:')
  migrateStorage(db, 'global')
  cleanups.push(() => db.close())
  const rbacStore = new RbacStore(db)
  const authService = new AuthService({
    store: rbacStore,
    instanceId: 'inst-mcp-oauth-test',
    gatewayToken: GATEWAY_TOKEN,
  })
  const admin = await authService.bootstrapAdmin({
    username: 'admin',
    nickname: 'Admin',
    password: 'Password123!',
  })
  const viewerUser = await authService.createUser({
    username: 'viewer',
    nickname: 'Viewer',
    password: 'Password123!',
    roleIds: ['viewer'],
  })
  const viewerLogin = await authService.login(viewerUser.username, 'Password123!')

  const coordinator = {
    withAdmission: <T>(fn: () => Promise<T>) => fn(),
    assertAdmissionHealthy: () => undefined,
  } as unknown as StorageCoordinator

  const mcpConfigStore = new McpJsonConfigStore(path.join(dir, 'mcp.json'))
  const mcpOAuthStore = new McpFileOAuthStore(path.join(dir, 'config', 'mcp-oauth.json'))
  const mcpRegistry = new McpServerRegistry(mcpConfigStore, coordinator, async () => undefined)
  const mcpRuntime = new McpRuntime(mcpRegistry, mcpRegistry, { oauthStore: mcpOAuthStore })
  const mcpServerService = new McpServerService(mcpRegistry, mcpRuntime, parseGatewayAccessSettings(gatewayAccess).publicUrl)
  cleanups.push(() => mcpRuntime.close())

  const agentConfig: AgentConfig = {
    id: 'main',
    name: 'Main',
    modelId: 'openai/gpt-5',
    workspace: dir,
    accessMode: 'auto',
    systemPrompt: '',
    maxModelTurns: 0,
    toolTimeoutMs: 30_000,
    approvalTimeoutMs: 60_000,
  }

  const log = vi.fn()
  const lifecycle = { state: 'ready' as GatewayState, businessReady: true, updateBlocked: false }
  const app = await buildServer({
    logger: { log },
    gatewayAccess,
    getGatewayStatus: () => ({
      instanceId: 'inst-mcp-oauth-test', pid: process.pid, version: '0.3.5', protocolVersion: 3,
      host: '127.0.0.1', port: 16369, state: lifecycle.state, startedAt: new Date(0).toISOString(),
      executable: 'test', dataRoot: dir, capabilities: [],
    }),
    isBusinessReady: () => lifecycle.businessReady,
    systemUpdates: { isBlocked: () => lifecycle.updateBlocked } as WebUpdateService,
    store: {} as SessionStore,
    workspaceService: {} as WorkspaceService,
    runtime: {} as TaskRuntime,
    agentConfig,
    authService,
    gatewayToken: GATEWAY_TOKEN,
    requireAuth: true,
    mcpServerService,
  })
  cleanups.push(() => app.close())

  return {
    app,
    adminToken: admin.token,
    viewerToken: viewerLogin.token,
    mcpOAuthStore,
    log,
    lifecycle,
  }
}

describe('Gateway MCP OAuth HTTP routes', () => {
  it('enforces mcp:manage RBAC, hides secrets from DTOs, supports full OAuth flow, and clears state on config change/disconnect/delete', async () => {
    const mock = await startSimpleOAuthMcpServer()
    const { app, adminToken, viewerToken, mcpOAuthStore } = await createTestApp()
    const adminAuth = { authorization: `Bearer ${adminToken}` }
    const viewerAuth = { authorization: `Bearer ${viewerToken}` }

    // 1. 创建开启 OAuth 的 MCP Server（含预注册 clientId 测试 clientSecret 单独写入）
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers',
      headers: adminAuth,
      payload: {
        id: 'oauth-demo',
        name: 'OAuth Demo',
        transport: {
          type: 'streamable-http',
          url: mock.mcpUrl,
          headerKeys: [],
          oauth: { clientId: 'pre-client-id' },
        },
      },
    })
    expect(createRes.statusCode).toBe(201)
    const created = createRes.json().data.server
    expect(created.oauth).toMatchObject({
      supported: true,
      configured: true,
      status: 'authorization_required',
      hasClientSecret: false,
      hasTokens: false,
    })

    // 2. 单独写入 oauthClientSecret，验证 DTO 永不暴露明文
    const secretValue = 'very-sensitive-client-secret-999'
    const secretRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo',
      headers: { ...adminAuth, 'if-match': `"${created.version}"` },
      payload: { oauthClientSecret: secretValue },
    })
    expect(secretRes.statusCode).toBe(200)
    expect(secretRes.body).not.toContain(secretValue)
    const afterSecret = secretRes.json().data.server
    expect(afterSecret.oauth.hasClientSecret).toBe(true)

    // 切回零配置 DCR 模式以便和 Mock DCR Server 完成登录
    const switchDcrRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo',
      headers: { ...adminAuth, 'if-match': `"${afterSecret.version}"` },
      payload: {
        transport: {
          type: 'streamable-http',
          url: mock.mcpUrl,
          headerKeys: [],
          oauth: {},
        },
      },
    })
    expect(switchDcrRes.statusCode).toBe(200)
    const dcrServer = switchDcrRes.json().data.server
    expect(dcrServer.oauth.hasClientSecret).toBe(false)

    // 3. RBAC 校验：无 mcp:manage 的 viewer 被拒绝
    const forbiddenStart = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/oauth/start',
      headers: viewerAuth,
    })
    expect(forbiddenStart.statusCode).toBe(403)
    expect(forbiddenStart.json().code).toBe(52301)

    // 4. 发起 OAuth 授权 -> 手动粘贴回调 URL 完成换码 -> 验证无任何秘密泄漏
    const startRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/oauth/start',
      headers: adminAuth,
    })
    expect(startRes.statusCode).toBe(200)
    const startData = startRes.json().data
    expect(startData.kind).toBe('redirect')
    expect(startData.flow.status).toBe('pending')
    expect(startData.server.oauth.status).toBe('authorizing')

    const pollRes = await app.inject({
      method: 'GET',
      url: `/v1/mcp/servers/oauth-demo/oauth/flows/${startData.flow.flowId}`,
      headers: adminAuth,
    })
    expect(pollRes.statusCode).toBe(200)
    expect(pollRes.json().data.flow.status).toBe('pending')

    const authPageRes = await fetch(startData.flow.authorizationUrl, { redirect: 'manual' })
    const pastedUrl = authPageRes.headers.get('location')!

    const completeRes = await app.inject({
      method: 'POST',
      url: `/v1/mcp/servers/oauth-demo/oauth/flows/${startData.flow.flowId}/complete`,
      headers: adminAuth,
      payload: { redirectUrl: pastedUrl },
    })
    expect(completeRes.statusCode).toBe(200)
    const completeData = completeRes.json().data
    expect(completeData.flow.status).toBe('completed')
    expect(completeData.server.oauth).toMatchObject({
      status: 'authorized',
      hasTokens: true,
      hasRefreshToken: true,
      scope: 'tools',
    })
    expect(completeRes.body).not.toContain('route-access-secret')
    expect(completeRes.body).not.toContain('route-refresh-secret')

    // 5. 授权后 discover 成功
    const discoverRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/discover',
      headers: adminAuth,
    })
    expect(discoverRes.statusCode).toBe(200)
    expect(discoverRes.json().data.tools.map((t: { name: string }) => t.name)).toEqual(['ping_tool'])

    // 6. 断开授权 -> 清除 mcp-oauth.json 并标记 Catalog stale
    const disconnectRes = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/oauth/disconnect',
      headers: adminAuth,
    })
    expect(disconnectRes.statusCode).toBe(200)
    expect(disconnectRes.json().data.server.oauth).toMatchObject({
      status: 'authorization_required',
      hasTokens: false,
    })
    expect(disconnectRes.json().data.server.catalogStatus).toBe('stale')
    expect(await mcpOAuthStore.load('oauth-demo')).toBeUndefined()

    // 7. 未授权再次 discover -> 返回数字码 50922 (MCP_AUTH_REQUIRED) 且 HTTP 状态码为 502（非 401）
    const failDiscover = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/discover',
      headers: adminAuth,
    })
    expect(failDiscover.statusCode).toBe(502)
    expect(failDiscover.json().code).toBe(50922)

    // 8. 发起后取消会话，以及删除 Server 时彻底清理
    const start2 = await app.inject({
      method: 'POST',
      url: '/v1/mcp/servers/oauth-demo/oauth/start',
      headers: adminAuth,
    })
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/v1/mcp/servers/oauth-demo/oauth/flows/${start2.json().data.flow.flowId}/cancel`,
      headers: adminAuth,
    })
    expect(cancelRes.statusCode).toBe(200)
    expect(cancelRes.json().data.flow.status).toBe('cancelled')

    const latestRes = await app.inject({
      method: 'GET',
      url: '/v1/mcp/servers/oauth-demo',
      headers: adminAuth,
    })
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/v1/mcp/servers/oauth-demo',
      headers: { ...adminAuth, 'if-match': `"${latestRes.json().data.server.version}"` },
    })
    expect(delRes.statusCode).toBe(200)
    expect(await mcpOAuthStore.load('oauth-demo')).toBeUndefined()

    // 确认错误码常量与文档编号对齐
    expect(GATEWAY_ERROR_CODES.MCP_AUTH_REQUIRED).toBe('MCP_AUTH_REQUIRED')
  })

  it('使用派生前缀和精确的 HTTPS URI，从 DCR 到回跳只完成一次换码', async () => {
    const mock = await startSimpleOAuthMcpServer()
    const publicUrl = 'https://tools.example.test:8443/tools/keiko'
    const { app, adminToken, viewerToken, mcpOAuthStore, log, lifecycle } = await createTestApp({ publicUrl })
    const prefix = '/tools/keiko'
    const serverId = '示例-mcp'
    const encoded = encodeURIComponent(serverId)
    const serversUrl = `${prefix}/v1/mcp/servers`
    const serverUrl = `${serversUrl}/${encoded}`
    const redirectUri = `${publicUrl}/v1/mcp/oauth/callback/${encoded}`
    const authorization = `Bearer ${adminToken}`
    const create = await app.inject({ method: 'POST', url: serversUrl, headers: { authorization }, payload: {
      id: serverId, name: '示例', transport: { type: 'streamable-http', url: mock.mcpUrl, headerKeys: [], oauth: {} },
    } })
    expect(create.statusCode).toBe(201)
    expect(create.json().data.server.publicOAuthRedirectUrl).toBe(redirectUri)

    expect((await app.inject({ method: 'POST', url: `${serverUrl}/oauth/start` })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: `${serverUrl}/oauth/start`, headers: { authorization: `Bearer ${viewerToken}` } })).statusCode).toBe(403)
    const listener = vi.spyOn(http.Server.prototype, 'listen')
    const start = await app.inject({ method: 'POST', url: `${serverUrl}/oauth/start`, headers: {
      authorization, host: 'irrelevant.example.test', 'x-forwarded-host': 'irrelevant.example.test', 'x-forwarded-prefix': '/other',
    } })
    const listened = listener.mock.calls.length
    listener.mockRestore()
    expect(start.statusCode).toBe(200)
    expect(listened).toBe(0)
    const flow = start.json().data.flow as McpOAuthFlowView
    expect(flow.redirectUrl).toBe(redirectUri)
    expect(mock.registeredRedirectUris).toEqual([redirectUri])
    expect(new URL(flow.authorizationUrl!).searchParams.get('redirect_uri')).toBe(redirectUri)

    const redirected = new URL((await fetch(flow.authorizationUrl!, { redirect: 'manual' })).headers.get('location')!)
    const target = `${redirected.pathname}${redirected.search}`
    const flowUrl = `${serverUrl}/oauth/flows/${flow.flowId}`
    const status = async () => (await app.inject({ method: 'GET', url: flowUrl, headers: { authorization } })).json().data.flow.status
    const callback = (url: string = target) => app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:16369' } })
    const code = redirected.searchParams.get('code')!
    const state = redirected.searchParams.get('state')!
    const wrong = (key: string, value: string) => {
      const changed = new URL(target, publicUrl)
      changed.searchParams.set(key, value)
      return changed.pathname + changed.search
    }

    const invalidTargets = [wrong('state', 'not-this-state'), wrong('iss', 'https://wrong-issuer.example.test'),
      `${target}&code=duplicate`, target.replace(encoded, 'other-server'), `${redirected.pathname}/%xx${redirected.search}`]
    for (const url of invalidTargets) {
      const response = await callback(url)
      expect(response.statusCode).toBeGreaterThanOrEqual(400)
      expect(response.body).not.toContain(code)
      expect(response.body).not.toContain(state)
      expect(await status()).toBe('pending')
    }
    expect((await app.inject({ method: 'HEAD', url: target })).statusCode).toBeGreaterThanOrEqual(400)
    expect((await app.inject({ method: 'POST', url: target })).statusCode).toBeGreaterThanOrEqual(400)
    expect((await callback(target.slice(prefix.length))).statusCode).toBe(404)
    lifecycle.businessReady = false
    expect((await callback()).statusCode).toBe(503)
    lifecycle.businessReady = true
    lifecycle.state = 'draining'
    expect((await callback()).statusCode).toBe(503)
    lifecycle.state = 'ready'
    lifecycle.updateBlocked = true
    expect((await callback()).statusCode).toBe(503)
    lifecycle.updateBlocked = false
    expect(await status()).toBe('pending')
    expect(mock.exchangedRedirectUris).toEqual([])
    expect((await mcpOAuthStore.load(serverId))?.tokens).toBeUndefined()

    const completed = await callback()
    expect(completed.statusCode).toBe(200)
    expect(completed.headers['cache-control']).toBe('no-store')
    expect(completed.headers['referrer-policy']).toBe('no-referrer')
    expect(completed.body).toContain('授权已完成')
    expect(completed.body).not.toContain(code)
    expect(completed.body).not.toContain(state)
    expect(await status()).toBe('completed')
    expect((await callback()).statusCode).toBe(400)
    const pasted = await app.inject({ method: 'POST', url: `${flowUrl}/complete`, headers: { authorization }, payload: { redirectUrl: redirected.href } })
    expect(pasted.statusCode).toBe(200)
    expect(mock.exchangedRedirectUris).toEqual([redirectUri])
    expect(JSON.stringify(log.mock.calls)).not.toContain(code)
    expect(JSON.stringify(log.mock.calls)).not.toContain(state)
  })

  it('即使启用 HTTPS 也保留显式的本机回环覆盖', async () => {
    const mock = await startSimpleOAuthMcpServer()
    const { app, adminToken } = await createTestApp({ publicUrl: 'https://tools.example.test' })
    const headers = { authorization: `Bearer ${adminToken}` }
    const created = await app.inject({ method: 'POST', url: '/v1/mcp/servers', headers, payload: {
      id: 'local', name: 'Local', transport: { type: 'streamable-http', url: mock.mcpUrl, headerKeys: [],
        oauth: { callbackUrl: 'http://127.0.0.1/local-callback' } },
    } })
    expect(created.statusCode).toBe(201)
    expect(created.json().data.server).not.toHaveProperty('publicOAuthRedirectUrl')
    const start = await app.inject({ method: 'POST', url: '/v1/mcp/servers/local/oauth/start', headers })
    expect(start.statusCode).toBe(200)
    const redirect = new URL(start.json().data.flow.redirectUrl)
    expect(redirect.protocol).toBe('http:')
    expect(redirect.hostname).toBe('127.0.0.1')
    expect(redirect.pathname).toBe('/local-callback')
  })

  it.each([undefined, 'http://tools.example.test/keiko'])('没有 HTTPS 对外地址时不注册回跳：%s', async (publicUrl) => {
    const { app, adminToken } = await createTestApp(publicUrl ? { publicUrl } : undefined)
    const prefix = publicUrl ? '/keiko' : ''
    expect(app.hasRoute({ method: 'GET', url: `${prefix}/v1/mcp/oauth/callback/:serverId` })).toBe(false)
    const result = await app.inject({ method: 'GET', url: `${prefix}/v1/mcp/oauth/callback/demo`, headers: { authorization: `Bearer ${adminToken}` } })
    expect(result.statusCode).toBe(404)
  })
})
