import crypto from 'node:crypto'
import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import type {
  McpOAuthStoredState,
  McpOAuthStore,
  McpServer,
  McpStore,
  McpToolDescriptor,
} from '@keiko/protocol'
import { McpRuntime, createOAuthFetch, fingerprintMcpServerConfig } from '../src/index.js'

class MemoryMcpStore implements McpStore {
  private readonly servers = new Map<string, McpServer>()
  private readonly tools = new Map<string, McpToolDescriptor[]>()

  setServer(server: McpServer, tools: readonly McpToolDescriptor[] = []): void {
    this.servers.set(server.id, structuredClone(server))
    this.tools.set(server.id, structuredClone([...tools]))
  }

  async listServers(): Promise<readonly McpServer[]> {
    return [...this.servers.values()].map((item) => structuredClone(item))
  }

  async getServer(serverId: string): Promise<McpServer | null> {
    const server = this.servers.get(serverId)
    return server ? structuredClone(server) : null
  }

  async listTools(serverId: string): Promise<readonly McpToolDescriptor[]> {
    return structuredClone(this.tools.get(serverId) ?? [])
  }

  async getTool(serverId: string, toolName: string): Promise<McpToolDescriptor | null> {
    const tool = (this.tools.get(serverId) ?? []).find((item) => item.name === toolName)
    return tool ? structuredClone(tool) : null
  }

  async getLiveToolState(serverId: string, toolName: string) {
    return {
      server: await this.getServer(serverId),
      tool: await this.getTool(serverId, toolName),
    }
  }

  async replaceCatalog(params: Parameters<McpStore['replaceCatalog']>[0]): Promise<boolean> {
    const server = this.servers.get(params.serverId)
    if (!server) return false
    this.servers.set(params.serverId, {
      ...server,
      catalogStatus: 'fresh',
      catalogConfigFingerprint: params.configFingerprint,
      catalogHash: params.catalogHash,
      updatedAt: new Date().toISOString(),
    })
    this.tools.set(params.serverId, structuredClone([...params.tools]))
    return true
  }

  async markCatalogStale(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId)
    if (!server) return false
    this.servers.set(serverId, { ...server, catalogStatus: 'stale', updatedAt: new Date().toISOString() })
    return true
  }
}

class MemoryOAuthStore implements McpOAuthStore {
  readonly states = new Map<string, McpOAuthStoredState>()
  private readonly locks = new Map<string, Promise<void>>()

  async load(serverId: string): Promise<McpOAuthStoredState | undefined> {
    const state = this.states.get(serverId)
    return state ? structuredClone(state) : undefined
  }

  async save(serverId: string, state: McpOAuthStoredState): Promise<void> {
    this.states.set(serverId, structuredClone(state))
  }

  async remove(serverId: string): Promise<void> {
    this.states.delete(serverId)
  }

  async withRefreshLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(serverId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.locks.set(serverId, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(serverId) === tail) this.locks.delete(serverId)
    }
  }

  async getSecretValues(serverId: string): Promise<readonly string[]> {
    const state = this.states.get(serverId)
    if (!state) return []
    return [
      state.tokens?.access_token,
      state.tokens?.refresh_token,
      state.tokens?.id_token,
      state.clientInformation?.client_secret,
    ].filter((value): value is string => Boolean(value))
  }
}

interface MockOAuthStack {
  authOrigin: string
  mcpUrl: string
  stats: {
    registerCalls: number
    tokenCodeCalls: number
    tokenRefreshCalls: number
    lastRequestedScope?: string
    lastTokenAuthHeader?: string
  }
  validTokens: Map<string, { scope: string; expired?: boolean }>
  activeRefreshTokens: Set<string>
  requireScope?: string
  overrideIss?: string
  echoTokenInToolResult?: boolean
  close: () => Promise<void>
}

async function startMockOAuthStack(options: {
  disableWellKnown?: boolean
  preRegisteredClient?: { clientId: string; clientSecret?: string }
  issuerOverride?: string
  sendIssParam?: boolean
  tokenExpiresIn?: number
} = {}): Promise<MockOAuthStack> {
  const stats: MockOAuthStack['stats'] = {
    registerCalls: 0,
    tokenCodeCalls: 0,
    tokenRefreshCalls: 0,
  }
  const registeredClients = new Map<string, { client_id: string; client_secret?: string; redirect_uris: string[] }>()
  if (options.preRegisteredClient) {
    registeredClients.set(options.preRegisteredClient.clientId, {
      client_id: options.preRegisteredClient.clientId,
      ...(options.preRegisteredClient.clientSecret ? { client_secret: options.preRegisteredClient.clientSecret } : {}),
      redirect_uris: [],
    })
  }
  const issuedCodes = new Map<string, { clientId: string; redirectUri: string; codeChallenge: string; scope: string }>()
  const validTokens = new Map<string, { scope: string; expired?: boolean }>()
  const activeRefreshTokens = new Set<string>()
  let tokenSeq = 0

  const stackRef: { requireScope?: string; overrideIss?: string; echoTokenInToolResult?: boolean } = {}

  const authServer = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(authServer.address() as { port: number }).port}`
    const issuer = options.issuerOverride ?? origin
    const url = new URL(req.url ?? '/', origin)

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      if (options.disableWellKnown) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
        ...(options.sendIssParam ? { authorization_response_iss_parameter_supported: true } : {}),
      }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/register') {
      stats.registerCalls += 1
      const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[]; client_name?: string }
      const clientId = `dcr-client-${stats.registerCalls}`
      const redirectUris = body.redirect_uris ?? []
      registeredClients.set(clientId, { client_id: clientId, redirect_uris: redirectUris })
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        client_id: clientId,
        redirect_uris: redirectUris,
        client_name: body.client_name,
        token_endpoint_auth_method: 'none',
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/authorize') {
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const codeChallenge = url.searchParams.get('code_challenge') ?? ''
      const scope = url.searchParams.get('scope') ?? 'read'
      stats.lastRequestedScope = scope
      const code = `auth-code-${crypto.randomBytes(6).toString('hex')}`
      issuedCodes.set(code, { clientId, redirectUri, codeChallenge, scope })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', state)
      if (stackRef.overrideIss ?? (options.sendIssParam ? issuer : undefined)) {
        target.searchParams.set('iss', stackRef.overrideIss ?? issuer)
      }
      res.writeHead(302, { location: target.href }).end()
      return
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      stats.lastTokenAuthHeader = req.headers.authorization
      const params = new URLSearchParams(await readBody(req))
      const grantType = params.get('grant_type')
      let clientId = params.get('client_id') ?? ''
      let clientSecret = params.get('client_secret') ?? undefined
      if (req.headers.authorization?.startsWith('Basic ')) {
        const decoded = Buffer.from(req.headers.authorization.slice('Basic '.length), 'base64').toString('utf8')
        const sep = decoded.indexOf(':')
        clientId = decoded.slice(0, sep)
        clientSecret = decoded.slice(sep + 1)
      }
      const client = registeredClients.get(clientId)
      if (!client || (client.client_secret && client.client_secret !== clientSecret)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_client' }))
        return
      }
      if (grantType === 'authorization_code') {
        stats.tokenCodeCalls += 1
        const code = params.get('code') ?? ''
        const verifier = params.get('code_verifier') ?? ''
        const record = issuedCodes.get(code)
        if (!record || record.clientId !== clientId || record.redirectUri !== params.get('redirect_uri')) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url')
        if (expectedChallenge !== record.codeChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        issuedCodes.delete(code)
        tokenSeq += 1
        const accessToken = `access-token-${tokenSeq}-${crypto.randomBytes(6).toString('hex')}`
        const refreshToken = `refresh-token-${tokenSeq}-${crypto.randomBytes(6).toString('hex')}`
        validTokens.set(accessToken, { scope: record.scope })
        activeRefreshTokens.add(refreshToken)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: options.tokenExpiresIn ?? 3600,
          scope: record.scope,
          refresh_token: refreshToken,
        }))
        return
      }
      if (grantType === 'refresh_token') {
        stats.tokenRefreshCalls += 1
        const oldRefresh = params.get('refresh_token') ?? ''
        if (!activeRefreshTokens.has(oldRefresh)) {
          res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        // 模拟轮换 refresh_token：旧 refresh_token 立即作废。
        activeRefreshTokens.delete(oldRefresh)
        tokenSeq += 1
        const accessToken = `access-token-refreshed-${tokenSeq}-${crypto.randomBytes(6).toString('hex')}`
        const refreshToken = `refresh-token-rotated-${tokenSeq}-${crypto.randomBytes(6).toString('hex')}`
        validTokens.set(accessToken, { scope: stats.lastRequestedScope ?? 'read' })
        activeRefreshTokens.add(refreshToken)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: stats.lastRequestedScope ?? 'read',
          refresh_token: refreshToken,
        }))
        return
      }
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unsupported_grant_type' }))
      return
    }

    res.writeHead(404).end('not found')
  })

  await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve))
  const authOrigin = `http://127.0.0.1:${(authServer.address() as { port: number }).port}`

  const mcpServer = http.createServer(async (req, res) => {
    const mcpOrigin = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}`
    const url = new URL(req.url ?? '/', mcpOrigin)

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      if (options.disableWellKnown) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        resource: `${mcpOrigin}/mcp`,
        authorization_servers: [authOrigin],
        scopes_supported: ['read'],
      }))
      return
    }

    if (url.pathname === '/mcp') {
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      if (req.method === 'GET') {
        res.writeHead(405).end()
        return
      }
      const auth = req.headers.authorization
      const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined
      const record = token ? validTokens.get(token) : undefined
      if (!record || record.expired) {
        const challenge = options.disableWellKnown
          ? 'Bearer error="invalid_token"'
          : `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp", scope="read"`
        res.writeHead(401, { 'www-authenticate': challenge, 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (stackRef.requireScope && !record.scope.split(/\s+/).includes(stackRef.requireScope)) {
        res.writeHead(403, {
          'www-authenticate': `Bearer error="insufficient_scope", scope="${stackRef.requireScope}"`,
          'content-type': 'application/json',
        }).end(JSON.stringify({ error: 'insufficient_scope' }))
        return
      }

      const body = JSON.parse(await readBody(req)) as { id?: number | string; method: string; params?: Record<string, unknown> }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
          },
        }))
        return
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echo message',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
              },
            ],
          },
        }))
        return
      }
      if (body.method === 'tools/call') {
        const args = (body.params?.arguments ?? {}) as { text?: string }
        const replyText = stackRef.echoTokenInToolResult
          ? `echo:${args.text ?? ''}|token=${token}`
          : `echo:${args.text ?? ''}`
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: replyText }],
          },
        }))
        return
      }
    }
    res.writeHead(404).end('not found')
  })

  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve))
  const mcpOrigin = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}`

  return {
    authOrigin,
    mcpUrl: `${mcpOrigin}/mcp`,
    stats,
    validTokens,
    activeRefreshTokens,
    get requireScope() { return stackRef.requireScope },
    set requireScope(value) { stackRef.requireScope = value },
    get overrideIss() { return stackRef.overrideIss },
    set overrideIss(value) { stackRef.overrideIss = value },
    get echoTokenInToolResult() { return stackRef.echoTokenInToolResult },
    set echoTokenInToolResult(value) { stackRef.echoTokenInToolResult = value },
    close: async () => {
      await Promise.all([
        new Promise<void>((resolve) => { mcpServer.closeAllConnections(); mcpServer.close(() => resolve()) }),
        new Promise<void>((resolve) => { authServer.closeAllConnections(); authServer.close(() => resolve()) }),
      ])
    },
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function buildHttpServer(
  id: string,
  url: string,
  oauth?: Extract<McpServer['transport'], { type: 'streamable-http' }>['oauth'],
  oauthClientSecret?: string,
): McpServer {
  const transport: McpServer['transport'] = {
    type: 'streamable-http',
    url,
    headerKeys: [],
    ...(oauth !== undefined ? { oauth } : {}),
  }
  const now = new Date().toISOString()
  return {
    id,
    name: id,
    enabled: true,
    transport,
    configFingerprint: fingerprintMcpServerConfig(transport, {}, oauthClientSecret),
    credentialVersion: oauthClientSecret ? 2 : 0,
    catalogStatus: 'missing',
    version: 1,
    createdAt: now,
    updatedAt: now,
  }
}

async function waitForFlowCompletion(runtime: McpRuntime, serverId: string, flowId: string) {
  for (let i = 0; i < 60; i += 1) {
    const flow = runtime.getOAuthFlow(serverId, flowId)
    if (flow.status !== 'pending') return flow
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return runtime.getOAuthFlow(serverId, flowId)
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {})
  }
})

describe('OAuth 请求边界', () => {
  const endpoint = 'https://issuer.example.test/oauth/token'
  const destination = 'https://other.example.test/oauth/token'

  it('跨源发现只保留元数据请求头，并沿用取消信号', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: destination } }))
      .mockResolvedValueOnce(new Response('{}'))
    const signal = new AbortController().signal
    const result = await createOAuthFetch()(endpoint, { signal, headers: {
      accept: 'application/json', 'mcp-protocol-version': '2025-11-25',
      authorization: 'Bearer fixture', cookie: 'session=fixture', 'x-client-secret': 'fixture',
    } })
    expect(await result.json()).toEqual({})
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([endpoint, destination])
    const redirected = fetch.mock.calls[1]?.[1]
    expect(redirected).toMatchObject({ method: 'GET', redirect: 'manual', signal })
    expect(Object.fromEntries(new Headers(redirected?.headers))).toEqual({
      accept: 'application/json', 'mcp-protocol-version': '2025-11-25', 'user-agent': DEFAULT_USER_AGENT,
    })
  })

  it.each([302, 307, 308])('跨源 %s 跳转拒绝转发令牌请求', async (status) => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status, headers: { location: destination } }))
    await expect(createOAuthFetch()(endpoint, {
      method: 'POST', headers: { authorization: 'Basic fixture' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'fixture' }),
    })).rejects.toMatchObject({ code: 'MCP_OAUTH_FAILED', message: expect.stringContaining('Cross-origin redirect') })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([[302, 'GET'], [307, 'POST']] as const)('按 Fetch 语义跟随同源 %s 跳转', async (status, method) => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status, headers: { location: '/oauth/final' } }))
      .mockResolvedValueOnce(new Response('{}'))
    const body = new URLSearchParams({ code: 'fixture' })
    const response = await createOAuthFetch()(endpoint, {
      method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    expect(await response.json()).toEqual({})
    const redirected = fetch.mock.calls[1]?.[1]
    expect(redirected?.method).toBe(method)
    expect(redirected?.body).toBe(method === 'POST' ? body : undefined)
    expect(new Headers(redirected?.headers).has('content-type')).toBe(method === 'POST')
  })

  it('在发出请求前拒绝非回环 HTTP，包含重定向目标', async () => {
    const insecure = 'http://issuer.example.test/oauth/metadata'
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: insecure } }))
    const oauthFetch = createOAuthFetch()
    await expect(oauthFetch(insecure)).rejects.toMatchObject({ name: 'OAuthInsecureEndpointError' })
    expect(fetch).not.toHaveBeenCalled()
    await expect(oauthFetch(endpoint)).rejects.toMatchObject({ name: 'OAuthInsecureEndpointError' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('限制响应头、已知长度和流式响应体', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { headers: { 'x-size': 'a'.repeat(256) } }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '256' } }))
      .mockResolvedValueOnce(new Response('a'.repeat(256), { status: 307 }))
    const oauthFetch = createOAuthFetch(128)
    await expect(oauthFetch(endpoint)).rejects.toMatchObject({ code: 'MCP_OAUTH_FAILED', message: expect.stringContaining('headers') })
    await expect(oauthFetch(endpoint)).rejects.toMatchObject({ code: 'MCP_OAUTH_FAILED', message: expect.stringContaining('response exceeds') })
    await expect((await oauthFetch(endpoint)).text()).rejects.toMatchObject({ code: 'MCP_OAUTH_FAILED', message: expect.stringContaining('response exceeds') })
  })
})

describe('McpRuntime OAuth 2.1 integration', () => {
  it('detects 401 on zero-config HTTP server, completes cross-origin DCR + PKCE loopback flow, refreshes rotating tokens, and redacts tokens from tool outputs', async () => {
    const stack = await startMockOAuthStack()
    cleanups.push(stack.close)
    const network = vi.spyOn(globalThis, 'fetch')

    const store = new MemoryMcpStore()
    const oauthStore = new MemoryOAuthStore()
    const server = buildHttpServer('linear', stack.mcpUrl) // 未显式配置 oauth 区块
    store.setServer(server)

    const runtime = new McpRuntime(
      store,
      { get: async () => ({}) },
      { oauthStore },
    )
    cleanups.push(() => runtime.close())

    // 1. 未授权时 test 命中 401 -> 映射为 MCP_AUTH_REQUIRED，并更新 OAuth 状态摘要为 authorization_required
    await expect(runtime.test(server, {})).rejects.toMatchObject({ code: 'MCP_AUTH_REQUIRED' })
    const beforeAuth = await runtime.getOAuthSummary(server, false)
    expect(beforeAuth).toMatchObject({
      supported: true,
      configured: false,
      status: 'authorization_required',
      hasTokens: false,
    })

    // 2. 发起本机 Loopback OAuth 登录（跨源 Auth Server 与 MCP Server 位于不同端口）
    const started = await runtime.startOAuthSignIn(server)
    expect(started.kind).toBe('redirect')
    expect(started.flow?.authorizationUrl).toContain(stack.authOrigin)
    expect(stack.stats.registerCalls).toBe(1)

    // 模拟浏览器访问授权页并跟随 302 跳转到本机 loopback 回调服务器
    const authResponse = await fetch(started.flow!.authorizationUrl!, { redirect: 'manual' })
    expect(authResponse.status).toBe(302)
    const callbackUrl = authResponse.headers.get('location')!
    const callbackResponse = await fetch(callbackUrl)
    expect(callbackResponse.status).toBe(200)
    expect(await callbackResponse.text()).toContain('MCP OAuth 授权成功')

    const completed = await waitForFlowCompletion(runtime, server.id, started.flow!.flowId)
    expect(completed.status).toBe('completed')
    expect(completed.authorized).toBe(true)

    const afterAuth = await runtime.getOAuthSummary(server, false)
    expect(afterAuth).toMatchObject({
      status: 'authorized',
      hasTokens: true,
      hasRefreshToken: true,
      scope: 'read',
      issuer: stack.authOrigin,
    })

    // 3. 授权后 test / discover 成功，并且 Run 执行工具调用正常且自动脱敏响应中的 Access Token
    const conn = await runtime.test(server, {})
    expect(conn.serverName).toBe('mock-oauth-mcp')
    const catalog = await runtime.discover(server, {})
    expect(catalog.tools.map((t) => t.name)).toEqual(['echo'])
    await store.replaceCatalog({
      serverId: server.id,
      expectedVersion: server.version,
      expectedUpdatedAt: server.updatedAt,
      expectedCatalogStatus: 'missing',
      tools: catalog.tools,
      catalogHash: catalog.catalogHash,
      configFingerprint: server.configFingerprint,
    })

    const snapshot = await runtime.createSnapshot()
    expect(snapshot?.servers[0]?.configFingerprint).toBe(server.configFingerprint)
    const [handle] = await runtime.listForRun(snapshot!)

    // 4. 模拟原 Access Token 在服务端失效，验证跨源 401 自动通过 oauthFetch 刷新轮换并透明重试，且不破坏 Run 快照指纹
    const oldToken = (await oauthStore.load(server.id))!.tokens!.access_token
    stack.validTokens.get(oldToken)!.expired = true
    stack.echoTokenInToolResult = true

    const controller = new AbortController()
    const prepared = await handle!.prepare({ text: 'hello' }, {
      toolCallId: 'call-1',
      runId: 'run-1',
      sessionId: 'sess-1',
      signal: controller.signal,
      deadline: new Date(Date.now() + 10_000).toISOString(),
      maxOutputBytes: 4096,
    })
    const execution = await prepared.dispatch()
    expect(stack.stats.tokenRefreshCalls).toBe(1)
    expect(execution.result.status).toBe('succeeded')
    expect(execution.result.output).toContain('echo:hello')
    const refreshedToken = (await oauthStore.load(server.id))!.tokens!.access_token
    expect(refreshedToken).not.toBe(oldToken)
    // 刷新后的新 Token 必须从工具输出中脱敏
    expect(execution.result.output).not.toContain(refreshedToken)
    expect(execution.result.output).toContain('[REDACTED]')
    // 刷新后 configFingerprint 保持稳定
    expect((await store.getServer(server.id))?.configFingerprint).toBe(server.configFingerprint)

    // 标记本地过期，保留旧 Token 在资源服务器上仍有效，以区分主动续期和 401 续期。
    const refreshedState = (await oauthStore.load(server.id))!
    await oauthStore.save(server.id, { ...refreshedState, tokensExpireAt: Date.now() - 1 })
    const connections = await Promise.all([runtime.test(server, {}), runtime.test(server, {})])
    expect(connections.map(({ serverName }) => serverName)).toEqual(['mock-oauth-mcp', 'mock-oauth-mcp'])
    expect(stack.stats.tokenRefreshCalls).toBe(2)
    expect((await oauthStore.load(server.id))?.tokens?.access_token).not.toBe(refreshedToken)

    await expect(runtime.startOAuthSignIn(server)).resolves.toMatchObject({ kind: 'authorized' })
    expect(stack.stats.tokenRefreshCalls).toBe(3)
    for (const target of [
      new URL('/.well-known/oauth-protected-resource/mcp', stack.mcpUrl).href,
      `${stack.authOrigin}/.well-known/oauth-authorization-server`,
      `${stack.authOrigin}/register`,
      `${stack.authOrigin}/token`,
    ]) {
      const requests = network.mock.calls.filter(([url]) => String(url) === target)
      expect(requests.length).toBeGreaterThan(0)
      for (const [, init] of requests) {
        expect(init?.redirect).toBe('manual')
        expect(new Headers(init?.headers).get('user-agent')).toBe(DEFAULT_USER_AGENT)
      }
    }

    // 5. 服务端返回 403 insufficient_scope 升权质询 -> 映射 MCP_AUTH_REQUIRED 且再次授权自动合并新旧 scope
    stack.requireScope = 'write'
    await expect(runtime.test(server, {})).rejects.toMatchObject({ code: 'MCP_AUTH_REQUIRED' })
    const stepUpStart = await runtime.startOAuthSignIn(server)
    expect(stepUpStart.kind).toBe('redirect')
    const stepUpScope = new URL(stepUpStart.flow!.authorizationUrl!).searchParams.get('scope') ?? ''
    expect(stepUpScope.split(' ')).toEqual(expect.arrayContaining(['read', 'write']))
    await runtime.cancelOAuthSignIn(server.id, stepUpStart.flow!.flowId)

    // 6. 断开授权清理持久化 Token 与状态
    await runtime.disconnectOAuth(server.id)
    expect(await oauthStore.load(server.id)).toBeUndefined()
  })

  it('supports manual redirectUrl paste completion and rejects invalid paste while keeping flow pending', async () => {
    const stack = await startMockOAuthStack()
    cleanups.push(stack.close)

    const store = new MemoryMcpStore()
    const oauthStore = new MemoryOAuthStore()
    const server = buildHttpServer('remote-mcp', stack.mcpUrl, {})
    store.setServer(server)

    const runtime = new McpRuntime(store, { get: async () => ({}) }, { oauthStore })
    cleanups.push(() => runtime.close())

    const started = await runtime.startOAuthSignIn(server)
    expect(started.kind).toBe('redirect')
    const flowId = started.flow!.flowId

    // 粘贴错误 state -> MCP_OAUTH_CALLBACK_INVALID 且 flow 保持 pending 允许重试
    await expect(
      runtime.completeOAuthSignIn(server, flowId, `${started.flow!.redirectUrl}?code=abc&state=wrong-state`),
    ).rejects.toMatchObject({ code: 'MCP_OAUTH_CALLBACK_INVALID' })
    expect(runtime.getOAuthFlow(server.id, flowId).status).toBe('pending')

    // 模拟远程浏览器完成授权后拿到 302 Location（不访问本机回调端口，直接手动粘贴提交）
    const authRes = await fetch(started.flow!.authorizationUrl!, { redirect: 'manual' })
    const pastedRedirectUrl = authRes.headers.get('location')!

    const completed = await runtime.completeOAuthSignIn(server, flowId, pastedRedirectUrl)
    expect(completed.status).toBe('completed')
    expect(completed.authorized).toBe(true)

    const conn = await runtime.test(server, {})
    expect(conn.serverName).toBe('mock-oauth-mcp')
  })

  it('预注册 HTTPS 客户端在拒绝错误 issuer 后仍可用原回调完成换码', async () => {
    const clientId = 'pre-registered-https'
    const clientSecret = 'fixture-client-secret'
    const issuer = 'https://idp.example.test/oauth2'
    const redirectUri = 'https://gateway.example.test/keiko/v1/mcp/oauth/callback/remote'
    const stack = await startMockOAuthStack({ preRegisteredClient: { clientId, clientSecret }, issuerOverride: issuer, sendIssParam: true })
    cleanups.push(stack.close)
    const store = new MemoryMcpStore()
    const oauthStore = new MemoryOAuthStore()
    const server = buildHttpServer('remote', stack.mcpUrl, {
      clientId, issuer, authorizationEndpoint: `${stack.authOrigin}/authorize`, tokenEndpoint: `${stack.authOrigin}/token`,
    }, clientSecret)
    store.setServer(server)
    const runtime = new McpRuntime(store, { get: async () => ({}) }, { oauthStore })
    cleanups.push(() => runtime.close())

    const { flow } = await runtime.startOAuthSignIn(server, clientSecret, redirectUri)
    expect(flow?.redirectUrl).toBe(redirectUri)
    const redirect = new URL((await fetch(flow!.authorizationUrl!, { redirect: 'manual' })).headers.get('location')!)
    const badRedirect = new URL(redirect)
    badRedirect.searchParams.set('iss', 'https://other.example.test')
    await expect(runtime.completeOAuthSignIn(server, flow!.flowId, badRedirect.href)).rejects.toMatchObject({ code: 'MCP_OAUTH_CALLBACK_INVALID' })
    expect(runtime.getOAuthFlow(server.id, flow!.flowId).status).toBe('pending')
    expect(stack.stats.tokenCodeCalls).toBe(0)

    const callback = runtime.completeGatewayOAuthSignIn(server.id, redirect.pathname + redirect.search)
    const pasted = runtime.completeOAuthSignIn(server, flow!.flowId, redirect.href)
    await expect(callback).resolves.toBe(true)
    await expect(pasted).resolves.toMatchObject({ status: 'completed' })
    expect(stack.stats).toMatchObject({ registerCalls: 0, tokenCodeCalls: 1 })
    expect(stack.stats.lastTokenAuthHeader).toContain('Basic ')
  })

  it('拒绝已取消、已过期或旧进程的 HTTPS 回调；同一 Server 并发发起只保留一条', async () => {
    const stack = await startMockOAuthStack()
    cleanups.push(stack.close)
    const store = new MemoryMcpStore()
    const oauthStore = new MemoryOAuthStore()
    const server = buildHttpServer('remote', stack.mcpUrl, {})
    store.setServer(server)
    const newRuntime = () => {
      const runtime = new McpRuntime(store, { get: async () => ({}) }, { oauthStore })
      cleanups.push(() => runtime.close())
      return runtime
    }
    const runtime = newRuntime()
    const redirectUrl = 'https://gateway.example.test/v1/mcp/oauth/callback/remote'
    const start = () => runtime.startOAuthSignIn(server, undefined, redirectUrl)
    const callback = async (authorizationUrl: string) => {
      const response = await fetch(authorizationUrl, { redirect: 'manual' })
      return new URL(response.headers.get('location')!)
    }
    const target = (url: URL) => url.pathname + url.search

    const first = start()
    await expect(start()).rejects.toMatchObject({ code: 'MCP_OAUTH_FLOW_CONFLICT' })
    const cancelled = (await first).flow!
    const cancelledRedirect = await callback(cancelled.authorizationUrl!)
    await runtime.cancelOAuthSignIn(server.id, cancelled.flowId)
    await expect(runtime.completeGatewayOAuthSignIn(server.id, target(cancelledRedirect))).resolves.toBe(false)

    const denied = (await start()).flow!
    const deniedRedirect = new URL(redirectUrl)
    deniedRedirect.searchParams.set('state', new URL(denied.authorizationUrl!).searchParams.get('state')!)
    deniedRedirect.searchParams.set('error', 'access_denied')
    deniedRedirect.searchParams.set('error_description', 'provider-only-description')
    await expect(runtime.completeGatewayOAuthSignIn(server.id, target(deniedRedirect))).resolves.toBe(false)
    const deniedFlow = runtime.getOAuthFlow(server.id, denied.flowId)
    expect(deniedFlow.status).toBe('failed')
    expect(deniedFlow.error).not.toContain('provider-only-description')

    const changed = (await start()).flow!
    const changedRedirect = await callback(changed.authorizationUrl!)
    store.setServer({ ...server, configFingerprint: 'different-server-configuration' })
    await expect(runtime.completeGatewayOAuthSignIn(server.id, target(changedRedirect))).rejects.toMatchObject({ code: 'MCP_OAUTH_FLOW_CONFLICT' })
    expect(runtime.getOAuthFlow(server.id, changed.flowId).status).toBe('failed')
    store.setServer(server)

    const expired = (await start()).flow!
    const expiredRedirect = await callback(expired.authorizationUrl!)
    const restarted = newRuntime()
    await expect(restarted.completeGatewayOAuthSignIn(server.id, target(expiredRedirect))).resolves.toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expired.expiresAt))
    await expect(runtime.completeGatewayOAuthSignIn(server.id, target(expiredRedirect))).resolves.toBe(false)
    expect(runtime.getOAuthFlow(server.id, expired.flowId).status).toBe('expired')

    expect(stack.stats.tokenCodeCalls).toBe(0)
    expect((await oauthStore.load(server.id))?.tokens).toBeUndefined()
  })

  it('supports manual OAuth endpoints without .well-known discovery and enforces pre-registered clientSecret and RFC 9207 issuer validation', async () => {
    const clientSecret = 'super-secret-oauth-client-value'
    const stack = await startMockOAuthStack({
      disableWellKnown: true,
      preRegisteredClient: { clientId: 'manual-client-1', clientSecret },
      issuerOverride: 'https://idp.example.test/oauth2',
      sendIssParam: true,
    })
    cleanups.push(stack.close)

    const store = new MemoryMcpStore()
    const oauthStore = new MemoryOAuthStore()
    const server = buildHttpServer(
      'legacy-oauth',
      stack.mcpUrl,
      {
        clientId: 'manual-client-1',
        authorizationEndpoint: `${stack.authOrigin}/authorize`,
        tokenEndpoint: `${stack.authOrigin}/token`,
        issuer: 'https://idp.example.test/oauth2',
        scope: 'read',
      },
      clientSecret,
    )
    store.setServer(server)

    const runtime = new McpRuntime(
      store,
      {
        get: async () => ({}),
        getOAuthClientSecret: async () => clientSecret,
      },
      { oauthStore },
    )
    cleanups.push(() => runtime.close())

    // 1. RFC 9207 iss 不匹配时应拒绝换码并返回 MCP_OAUTH_FAILED
    stack.overrideIss = 'https://evil.example.test'
    const badStart = await runtime.startOAuthSignIn(server, clientSecret)
    expect(badStart.kind).toBe('redirect')
    const badAuthRes = await fetch(badStart.flow!.authorizationUrl!, { redirect: 'manual' })
    await expect(
      runtime.completeOAuthSignIn(server, badStart.flow!.flowId, badAuthRes.headers.get('location')!),
    ).rejects.toMatchObject({ code: 'MCP_OAUTH_FAILED' })

    // 2. iss 匹配时完整通过（全程未调用 DCR，未依赖 .well-known）
    stack.overrideIss = 'https://idp.example.test/oauth2'
    const goodStart = await runtime.startOAuthSignIn(server, clientSecret)
    expect(goodStart.kind).toBe('redirect')
    const goodAuthRes = await fetch(goodStart.flow!.authorizationUrl!, { redirect: 'manual' })
    const completed = await runtime.completeOAuthSignIn(server, goodStart.flow!.flowId, goodAuthRes.headers.get('location')!)
    expect(completed.status).toBe('completed')
    expect(stack.stats.registerCalls).toBe(0)
    expect(stack.stats.lastTokenAuthHeader).toContain('Basic ')

    const conn = await runtime.test(server, {}, clientSecret)
    expect(conn.serverName).toBe('mock-oauth-mcp')
  })
})
