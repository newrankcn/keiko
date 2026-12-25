import crypto from 'node:crypto'
import net from 'node:net'
import { keikoFetch } from '@keiko/protocol/http'
import {
  McpAuthRequiredError,
  type McpFetch,
} from '@earendil-works/pi-mcp'
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  McpSignInCancelledError,
  OAuthError,
  OAuthInsecureEndpointError,
  OAuthIssuerMismatchError,
  OAuthRegistrationError,
  parseWwwAuthenticate,
  responseFromRedirectUrl,
  startMcpSignIn,
  type AuthorizationServerMetadata,
  type McpAuthProvider,
  type McpAuthorizationResponse,
  type McpLoopbackCallback,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type McpSignInRedirect,
  type OAuthCallbackPage,
  type OAuthChallenge,
  type OAuthDiscoveryState,
} from '@earendil-works/pi-mcp/oauth'
import type {
  McpOAuthStateSummary,
  McpOAuthStoredState,
  McpOAuthStore,
  McpOAuthTransportConfig,
  McpServer,
} from '@keiko/protocol'
import {
  hasStaticAuthorizationHeader,
  redactSecretText,
} from '@keiko/protocol'
import type { McpOAuthFlowStatus, McpOAuthFlowView } from '@keiko/protocol/gateway'

const DEFAULT_OAUTH_CLIENT_NAME = 'Keiko'
const OAUTH_FLOW_TIMEOUT_MS = 5 * 60_000
const FINISHED_FLOW_RETENTION_MS = 5 * 60_000
const MAX_ACTIVE_OAUTH_FLOWS = 16
const MAX_RETAINED_OAUTH_FLOWS = 64
const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024

interface CachedAuthProvider {
  configFingerprint: string
  provider: McpAuthProvider
}

interface LastAuthChallenge {
  challenge?: OAuthChallenge
  message?: string
  detectedAt: string
}

interface PendingOAuthFlow {
  flowId: string
  serverId: string
  serverUrl: string
  configFingerprint: string
  settings: McpOAuthSettings
  manualDiscovery?: OAuthDiscoveryState
  challenge?: OAuthChallenge
  authorization: McpSignInRedirect
  loopbackRedirectUrl: string
  callback?: McpLoopbackCallback['callback']
  abortController: AbortController
  status: McpOAuthFlowStatus
  expiresAt: number
  finishedAt?: number
  error?: string
  errorCode?: string
  completingPromise?: Promise<void>
}

export interface McpOAuthControllerOptions {
  store: McpOAuthStore
  clientName?: string
  maxResponseBytes?: number
  /** 授权回调或手动换码前复核 Server 仍存在且配置指纹未变更，防止向旧配置写入 Token。 */
  verifyServerContext?: (serverId: string, expectedFingerprint: string) => Promise<boolean>
  /** 授权完成后通知 Runtime 退役旧的未认证连接。 */
  onAuthorized?: (serverId: string) => Promise<void>
}

export interface StartOAuthSignInOutcome {
  kind: 'authorized' | 'redirect'
  flow?: McpOAuthFlowView
}

/**
 * 封装 `@earendil-works/pi-mcp/oauth` 的运行时控制器：
 * 管理每 Server 共享的 `McpAuthProvider`、受控跨源 `oauthFetch`、401/403 质询追踪，
 * 以及基于临时本机 loopback 回调 + 手动粘贴 URL 兜底的两段式授权会话。
 */
export class McpOAuthController {
  private readonly store: McpOAuthStore
  private readonly clientName: string
  private readonly oauthFetch: McpFetch
  private readonly verifyServerContext?: McpOAuthControllerOptions['verifyServerContext']
  private readonly onAuthorized?: McpOAuthControllerOptions['onAuthorized']
  private readonly providers = new Map<string, CachedAuthProvider>()
  private readonly challenges = new Map<string, LastAuthChallenge>()
  private readonly flows = new Map<string, PendingOAuthFlow>()

  constructor(options: McpOAuthControllerOptions) {
    this.store = options.store
    this.clientName = options.clientName?.trim() || DEFAULT_OAUTH_CLIENT_NAME
    this.oauthFetch = createOAuthFetch(Math.min(options.maxResponseBytes ?? MAX_OAUTH_RESPONSE_BYTES, MAX_OAUTH_RESPONSE_BYTES))
    this.verifyServerContext = options.verifyServerContext
    this.onAuthorized = options.onAuthorized
  }

  /** 判断该 Server 是否允许走 OAuth（仅 streamable-http 且未声明静态 Authorization Header）。 */
  isSupported(server: Pick<McpServer, 'transport'>): boolean {
    return server.transport.type === 'streamable-http' && !hasStaticAuthorizationHeader(server.transport.headerKeys)
  }

  /** 共用同一 AuthProvider 和刷新锁，主动刷新与 401 后刷新使用同一受控请求。 */
  getAuthProvider(
    server: McpServer,
    getClientSecret: () => string | undefined,
  ): McpAuthProvider | undefined {
    if (!this.isSupported(server) || server.transport.type !== 'streamable-http') return undefined
    const cached = this.providers.get(server.id)
    if (cached && cached.configFingerprint === server.configFingerprint) {
      return cached.provider
    }
    const serverUrl = new URL(server.transport.url).toString()
    const oauthConfig = server.transport.oauth
    const manualDiscovery = buildManualDiscovery(oauthConfig, getClientSecret())
    const serverStore = this.createServerStore(server.id, serverUrl, manualDiscovery)
    const inner = createMcpAuthProvider({
      serverUrl,
      store: serverStore,
      clientName: this.clientName,
      fetch: this.oauthFetch,
      settings: () => toPiOAuthSettings(oauthConfig, getClientSecret()),
      onChallenge: (challenge) => {
        this.recordChallenge(server.id, challenge, describeChallenge(challenge))
      },
    })
    const wrapped: McpAuthProvider = {
      token: () => inner.token(),
      onUnauthorized: inner.onUnauthorized
        ? (context) => inner.onUnauthorized!({ ...context, fetch: this.oauthFetch })
        : undefined,
      settled: () => inner.settled(),
    }
    this.providers.set(server.id, { configFingerprint: server.configFingerprint, provider: wrapped })
    return wrapped
  }

  /** 记录最近一次 401 / 403 insufficient_scope 质询，供状态视图与后续授权复用。 */
  recordAuthFailure(serverId: string, error: unknown): void {
    if (error instanceof McpAuthRequiredError) {
      const challenge = parseWwwAuthenticate(error.wwwAuthenticate)
      const hasChallenge = Boolean(challenge.error || challenge.errorDescription || challenge.scope || challenge.resourceMetadataUrl)
      this.recordChallenge(
        serverId,
        hasChallenge ? challenge : undefined,
        describeChallenge(challenge) ?? 'MCP Server 返回 401，需要认证或 OAuth 登录授权',
      )
      return
    }
    if (error instanceof McpOAuthAuthorizationRequiredError) {
      const existing = this.challenges.get(serverId)
      if (!existing) {
        this.recordChallenge(serverId, undefined, 'MCP Server 需要 OAuth 登录授权')
      }
    }
  }

  /** 连接或授权成功后清除旧的质询告警。 */
  clearChallenge(serverId: string): void {
    this.challenges.delete(serverId)
  }

  /** 读取当前 Server 的全部 OAuth 敏感值，用于输出与异常脱敏。 */
  async getSecretValues(serverId: string, oauthClientSecret?: string): Promise<readonly string[]> {
    const stored = await this.store.getSecretValues(serverId).catch(() => [])
    if (!oauthClientSecret) return stored
    return [...stored, oauthClientSecret]
  }

  /** 等待指定 Server 在途 Token 刷新完成并清理缓存的 AuthProvider。 */
  async settleProvider(serverId: string): Promise<void> {
    const cached = this.providers.get(serverId)
    if (!cached) return
    await cached.provider.settled()
    if (this.providers.get(serverId) === cached) {
      this.providers.delete(serverId)
    }
  }

  /** 发起两段式本机 loopback OAuth 授权流程；若可凭借已有 refresh_token 直接续签则无需浏览器交互。 */
  async startSignIn(
    server: McpServer,
    oauthClientSecret?: string,
  ): Promise<StartOAuthSignInOutcome> {
    if (server.transport.type !== 'streamable-http') {
      throw oauthRuntimeError('MCP_CONFIG_INVALID', 'Only Streamable HTTP MCP servers support OAuth')
    }
    if (hasStaticAuthorizationHeader(server.transport.headerKeys)) {
      throw oauthRuntimeError('MCP_CONFIG_INVALID', 'Cannot start OAuth when a static Authorization header is configured')
    }
    this.pruneFlows()
    // 同一 Server 同时只保留一个活跃流程；先关闭旧 loopback 服务器以释放固定端口。
    await this.cancelServerPendingFlows(server.id)
    const activeCount = [...this.flows.values()].filter((flow) => flow.status === 'pending').length
    if (activeCount >= MAX_ACTIVE_OAUTH_FLOWS) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'Too many pending MCP OAuth sign-in sessions')
    }

    const serverUrl = new URL(server.transport.url).toString()
    const oauthConfig = server.transport.oauth
    const settings = toPiOAuthSettings(oauthConfig, oauthClientSecret)
    const manualDiscovery = buildManualDiscovery(oauthConfig, oauthClientSecret)
    const serverStore = this.createServerStore(server.id, serverUrl, manualDiscovery)
    const challenge = this.challenges.get(server.id)?.challenge
    const secrets = await this.getSecretValues(server.id, oauthClientSecret)

    let loopback: McpLoopbackCallback
    try {
      loopback = await listenForLoopbackSignIn({
        serverUrl,
        store: serverStore,
        settings,
        renderPage: renderOAuthCallbackPage,
      })
    } catch (error) {
      throw normalizeOAuthError(error, 'MCP_OAUTH_FAILED', secrets)
    }

    const abortController = new AbortController()
    let started: Awaited<ReturnType<typeof startMcpSignIn>>
    try {
      started = await startMcpSignIn({
        serverUrl,
        store: serverStore,
        settings,
        clientName: this.clientName,
        redirectUrl: loopback.redirectUrl,
        challenge,
        fetch: this.oauthFetch,
        signal: abortController.signal,
      })
    } catch (error) {
      await loopback.callback.close().catch(() => {})
      throw normalizeOAuthError(error, 'MCP_OAUTH_FAILED', secrets)
    }

    if (started.kind === 'authorized') {
      await loopback.callback.close().catch(() => {})
      this.challenges.delete(server.id)
      this.providers.delete(server.id)
      await this.onAuthorized?.(server.id).catch(() => {})
      return { kind: 'authorized' }
    }

    const flow: PendingOAuthFlow = {
      flowId: crypto.randomUUID(),
      serverId: server.id,
      serverUrl,
      configFingerprint: server.configFingerprint,
      settings,
      manualDiscovery,
      challenge,
      authorization: started,
      loopbackRedirectUrl: loopback.redirectUrl,
      callback: loopback.callback,
      abortController,
      status: 'pending',
      expiresAt: Date.now() + OAUTH_FLOW_TIMEOUT_MS,
    }
    this.flows.set(flow.flowId, flow)

    // 后台等待浏览器访问本机 loopback 回调，与手动粘贴共用单飞换码锁。
    const callbackPath = new URL(started.redirectUrl).pathname
    void loopback.callback.waitForCallback(started.state, callbackPath).then(
      async (response) => {
        try {
          await this.completeFlowWithResponse(flow, response)
        } catch {
          // 错误已记录在 flow.error / flow.errorCode，供前端轮询读取。
        }
      },
      async (error: unknown) => {
        if (flow.status !== 'pending' || flow.completingPromise) return
        const message = error instanceof Error ? error.message : String(error)
        if (/timed?\s*out/i.test(message)) {
          flow.status = 'expired'
          flow.error = 'OAuth 授权回调已超时，请重新发起授权'
          flow.errorCode = 'MCP_TIMEOUT'
        } else {
          const normalized = normalizeOAuthError(error, 'MCP_OAUTH_FAILED', await this.getSecretValues(server.id, settings.clientSecret))
          flow.status = 'failed'
          flow.error = normalized.message
          flow.errorCode = normalized.code
        }
        flow.finishedAt = Date.now()
        await this.closeFlowCallback(flow)
      },
    )

    return { kind: 'redirect', flow: toFlowView(flow) }
  }

  /** 查询指定授权会话当前视图（不含 codeVerifier、state 或 Token）。 */
  getFlow(serverId: string, flowId: string): McpOAuthFlowView {
    this.pruneFlows()
    const flow = this.flows.get(flowId)
    if (!flow || flow.serverId !== serverId) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_NOT_FOUND', 'MCP OAuth sign-in session not found or expired')
    }
    return toFlowView(flow)
  }

  /** 远程/SSH 场景：提交用户从浏览器地址栏复制的完整回调 URL 完成换码。 */
  async completeByRedirectUrl(
    server: McpServer,
    flowId: string,
    redirectUrl: string,
  ): Promise<McpOAuthFlowView> {
    this.pruneFlows()
    const flow = this.flows.get(flowId)
    if (!flow || flow.serverId !== server.id) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_NOT_FOUND', 'MCP OAuth sign-in session not found or expired')
    }
    if (flow.completingPromise) {
      await flow.completingPromise.catch(() => {})
      if (flow.status === 'completed') return toFlowView(flow)
      throw oauthRuntimeError(flow.errorCode ?? 'MCP_OAUTH_FAILED', flow.error ?? 'MCP OAuth sign-in failed')
    }
    if (flow.status === 'completed') return toFlowView(flow)
    if (flow.status !== 'pending') {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', `MCP OAuth sign-in session is already ${flow.status}`)
    }
    if (Date.now() > flow.expiresAt) {
      flow.status = 'expired'
      flow.finishedAt = Date.now()
      await this.closeFlowCallback(flow)
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP OAuth sign-in session has expired')
    }
    if (server.configFingerprint !== flow.configFingerprint) {
      flow.status = 'failed'
      flow.errorCode = 'MCP_OAUTH_FLOW_CONFLICT'
      flow.error = 'MCP server configuration changed during OAuth sign-in'
      flow.finishedAt = Date.now()
      await this.closeFlowCallback(flow)
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', flow.error)
    }

    let response: McpAuthorizationResponse
    try {
      response = responseFromRedirectUrl(redirectUrl, flow.authorization)
    } catch (error) {
      const secrets = await this.getSecretValues(server.id, flow.settings.clientSecret)
      const message = redactSecretText(error instanceof Error ? error.message : String(error), secrets)
      // 粘贴内容校验失败时保持会话为 pending，允许用户修正回调链接后重试。
      throw oauthRuntimeError('MCP_OAUTH_CALLBACK_INVALID', message)
    }

    await this.completeFlowWithResponse(flow, response)
    return toFlowView(flow)
  }

  /** 取消进行中的授权会话并关闭其临时 loopback 服务器。 */
  async cancelSignIn(serverId: string, flowId: string): Promise<McpOAuthFlowView> {
    this.pruneFlows()
    const flow = this.flows.get(flowId)
    if (!flow || flow.serverId !== serverId) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_NOT_FOUND', 'MCP OAuth sign-in session not found or expired')
    }
    if (flow.status === 'pending') {
      flow.status = 'cancelled'
      flow.finishedAt = Date.now()
      flow.abortController.abort()
      await this.closeFlowCallback(flow)
    }
    return toFlowView(flow)
  }

  /** 断开 OAuth 授权：取消挂起流程、等待在途刷新结束、在刷新锁内删除持久化状态并清理缓存。 */
  async disconnect(serverId: string): Promise<void> {
    await this.cancelServerPendingFlows(serverId)
    await this.settleProvider(serverId)
    await this.store.withRefreshLock(serverId, async () => {
      await this.store.remove(serverId)
    })
    this.challenges.delete(serverId)
    this.providers.delete(serverId)
  }

  /** 生成 Server 的非敏感 OAuth 状态摘要，供 `McpServerView.oauth` 返回。 */
  async getSummary(server: McpServer, hasClientSecret: boolean): Promise<McpOAuthStateSummary | undefined> {
    if (server.transport.type !== 'streamable-http') return undefined
    this.pruneFlows()
    const supported = this.isSupported(server)
    const configured = server.transport.oauth !== undefined
    if (!supported) {
      return {
        supported: false,
        configured: false,
        status: 'not_configured',
        hasClientSecret: false,
        hasTokens: false,
        hasRefreshToken: false,
      }
    }
    const serverUrl = new URL(server.transport.url).toString()
    const rawState = await this.store.load(server.id).catch(() => undefined)
    const state = rawState?.serverUrl === serverUrl ? rawState : undefined
    const hasTokens = Boolean(state?.tokens?.access_token)
    const hasRefreshToken = Boolean(state?.tokens?.refresh_token)
    const expiredWithoutRefresh = hasTokens &&
      !hasRefreshToken &&
      state?.tokensExpireAt !== undefined &&
      state.tokensExpireAt <= Date.now()
    const activeFlow = [...this.flows.values()].find((flow) => flow.serverId === server.id && flow.status === 'pending')
    const lastChallenge = this.challenges.get(server.id)

    let status: McpOAuthStateSummary['status']
    if (activeFlow) {
      status = 'authorizing'
    } else if (lastChallenge || expiredWithoutRefresh) {
      status = 'authorization_required'
    } else if (hasTokens) {
      status = 'authorized'
    } else if (configured) {
      status = 'authorization_required'
    } else {
      status = 'not_configured'
    }

    const issuer = state?.discovery?.authorizationServerMetadata &&
      typeof state.discovery.authorizationServerMetadata.issuer === 'string'
      ? state.discovery.authorizationServerMetadata.issuer
      : state?.discovery?.authorizationServerUrl ??
        server.transport.oauth?.issuer ??
        (server.transport.oauth?.authorizationEndpoint ? new URL(server.transport.oauth.authorizationEndpoint).origin : undefined)

    return {
      supported: true,
      configured,
      status,
      hasClientSecret,
      hasTokens,
      hasRefreshToken,
      ...(state?.tokensExpireAt !== undefined ? { expiresAt: new Date(state.tokensExpireAt).toISOString() } : {}),
      ...(state?.tokens?.scope ? { scope: state.tokens.scope } : {}),
      ...(issuer ? { issuer } : {}),
      ...(lastChallenge?.message ? { lastError: lastChallenge.message } : {}),
    }
  }

  /** Gateway 停机时取消所有挂起授权流程、关闭全部 loopback 回调端口并等待在途刷新落盘。 */
  async close(): Promise<void> {
    const pending = [...this.flows.values()].filter((flow) => flow.status === 'pending')
    for (const flow of pending) {
      flow.status = 'cancelled'
      flow.finishedAt = Date.now()
      flow.abortController.abort()
    }
    await Promise.allSettled(pending.map((flow) => this.closeFlowCallback(flow)))
    const providers = [...this.providers.values()]
    this.providers.clear()
    await Promise.allSettled(providers.map(({ provider }) => provider.settled()))
  }

  private async completeFlowWithResponse(
    flow: PendingOAuthFlow,
    response: McpAuthorizationResponse,
  ): Promise<void> {
    if (flow.completingPromise) {
      await flow.completingPromise
      return
    }
    if (flow.status !== 'pending') {
      if (flow.status === 'completed') return
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', `MCP OAuth sign-in session is already ${flow.status}`)
    }
    const run = (async () => {
      await this.closeFlowCallback(flow)
      if (this.verifyServerContext) {
        const stillValid = await this.verifyServerContext(flow.serverId, flow.configFingerprint)
        if (!stillValid) {
          flow.status = 'failed'
          flow.errorCode = 'MCP_OAUTH_FLOW_CONFLICT'
          flow.error = 'MCP server changed or was removed during OAuth sign-in'
          flow.finishedAt = Date.now()
          throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', flow.error)
        }
      }
      const serverStore = this.createServerStore(flow.serverId, flow.serverUrl, flow.manualDiscovery)
      const secretsBefore = await this.getSecretValues(flow.serverId, flow.settings.clientSecret)
      try {
        await completeMcpSignIn({
          serverUrl: flow.serverUrl,
          store: serverStore,
          settings: flow.settings,
          clientName: this.clientName,
          redirectUrl: flow.loopbackRedirectUrl,
          challenge: flow.challenge,
          authorization: flow.authorization,
          response,
          fetch: this.oauthFetch,
          signal: flow.abortController.signal,
        })
      } catch (error) {
        const secretsAfter = await this.getSecretValues(flow.serverId, flow.settings.clientSecret)
        const normalized = normalizeOAuthError(error, 'MCP_OAUTH_FAILED', [...secretsBefore, ...secretsAfter])
        flow.status = error instanceof McpSignInCancelledError ? 'cancelled' : 'failed'
        flow.errorCode = normalized.code
        flow.error = normalized.message
        flow.finishedAt = Date.now()
        throw normalized
      }
      flow.status = 'completed'
      flow.error = undefined
      flow.errorCode = undefined
      flow.finishedAt = Date.now()
      this.challenges.delete(flow.serverId)
      this.providers.delete(flow.serverId)
      await this.onAuthorized?.(flow.serverId).catch(() => {})
    })()

    flow.completingPromise = run
    try {
      await run
    } finally {
      flow.completingPromise = undefined
    }
  }

  private async cancelServerPendingFlows(serverId: string): Promise<void> {
    const pending = [...this.flows.values()].filter((flow) => flow.serverId === serverId && flow.status === 'pending')
    for (const flow of pending) {
      flow.status = 'cancelled'
      flow.finishedAt = Date.now()
      flow.abortController.abort()
    }
    await Promise.allSettled(pending.map((flow) => this.closeFlowCallback(flow)))
  }

  private async closeFlowCallback(flow: PendingOAuthFlow): Promise<void> {
    const callback = flow.callback
    if (!callback) return
    flow.callback = undefined
    await callback.close().catch(() => {})
  }

  private recordChallenge(serverId: string, challenge: OAuthChallenge | undefined, message?: string): void {
    this.challenges.set(serverId, {
      ...(challenge ? { challenge } : {}),
      ...(message ? { message } : {}),
      detectedAt: new Date().toISOString(),
    })
  }

  private pruneFlows(): void {
    const now = Date.now()
    for (const [id, flow] of this.flows) {
      if (flow.status === 'pending' && now > flow.expiresAt) {
        flow.status = 'expired'
        flow.finishedAt = now
        void this.closeFlowCallback(flow)
      }
      if (flow.status !== 'pending' && flow.finishedAt !== undefined && now - flow.finishedAt > FINISHED_FLOW_RETENTION_MS) {
        this.flows.delete(id)
      }
    }
    if (this.flows.size <= MAX_RETAINED_OAUTH_FLOWS) return
    for (const [id, flow] of this.flows) {
      if (this.flows.size <= MAX_RETAINED_OAUTH_FLOWS) break
      if (flow.status !== 'pending') this.flows.delete(id)
    }
  }

  private createServerStore(
    serverId: string,
    serverUrl: string,
    manualDiscovery?: OAuthDiscoveryState,
  ): McpOAuthServerStore {
    return {
      load: async (): Promise<McpOAuthState | undefined> => {
        const stored = await this.store.load(serverId)
        if (!manualDiscovery) return stored as McpOAuthState | undefined
        const own = stored?.serverUrl === serverUrl ? stored : { serverUrl }
        return {
          ...(own as McpOAuthState),
          serverUrl,
          discovery: manualDiscovery,
        }
      },
      save: async (state: McpOAuthState): Promise<void> => {
        await this.store.save(serverId, state as unknown as McpOAuthStoredState)
      },
      withRefreshLock: <T>(fn: () => Promise<T>): Promise<T> => this.store.withRefreshLock(serverId, fn),
    }
  }
}

/** OAuth 可直接访问独立授权服务器。跨源跳转仅跟随无请求体的 GET/HEAD，仅保留发现协议使用的头。 */
export function createOAuthFetch(maxBytes = MAX_OAUTH_RESPONSE_BYTES): McpFetch {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    let current = new URL(input)
    const headers = new Headers(init?.headers)
    let method = (init?.method ?? 'GET').toUpperCase()
    let body = init?.body
    const canRedirectAcrossOrigins = (method === 'GET' || method === 'HEAD') && body == null
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      assertSecureOAuthUrl(current)
      const response = await keikoFetch(current, { ...init, method, body, headers, redirect: 'manual' })
      const headerBytes = [...response.headers].reduce(
        (total, [name, value]) => total + Buffer.byteLength(`${name}:${value}\r\n`),
        0,
      )
      if (headerBytes > maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw oauthRuntimeError('MCP_OAUTH_FAILED', 'OAuth server response headers exceed the size limit')
      }
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null
      if (location) {
        await response.body?.cancel().catch(() => {})
        const next = new URL(location, current)
        if (next.origin !== current.origin) {
          if (!canRedirectAcrossOrigins) {
            throw oauthRuntimeError('MCP_OAUTH_FAILED', 'Cross-origin redirect for OAuth requests with a body or a non-read method is forbidden')
          }
          for (const name of [...headers.keys()]) {
            if (name !== 'accept' && name !== 'mcp-protocol-version') headers.delete(name)
          }
        }
        // 同源跳转沿用 Fetch 对 301/302 POST 和 303 的方法切换规则。
        if (([301, 302].includes(response.status) && method === 'POST') ||
            (response.status === 303 && method !== 'GET' && method !== 'HEAD')) {
          method = 'GET'
          body = undefined
          for (const name of ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length']) headers.delete(name)
        }
        current = next
        continue
      }
      const length = Number(response.headers.get('content-length'))
      if (Number.isFinite(length) && length > maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw oauthRuntimeError('MCP_OAUTH_FAILED', 'OAuth server response exceeds the size limit')
      }
      if (!response.body) return response
      let received = 0
      const reader = response.body.getReader()
      const limitedBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read()
          if (chunk.done) {
            controller.close()
            return
          }
          received += chunk.value.byteLength
          if (received > maxBytes) {
            await reader.cancel().catch(() => {})
            controller.error(oauthRuntimeError('MCP_OAUTH_FAILED', 'OAuth server response exceeds the size limit'))
            return
          }
          controller.enqueue(chunk.value)
        },
        async cancel(reason) { await reader.cancel(reason) },
      })
      return new Response(limitedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
    throw oauthRuntimeError('MCP_OAUTH_FAILED', 'OAuth redirect limit exceeded')
  }
}

/** 识别 pi-mcp OAuth 相关错误并映射为 Keiko 稳定错误码。 */
export function mapOAuthRuntimeError(
  error: unknown,
  secrets: readonly string[],
): (Error & { code: string }) | undefined {
  if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError) {
    const rawMessage = error instanceof McpAuthRequiredError
      ? 'MCP Server 返回 401，需要认证或 OAuth 登录授权'
      : 'MCP Server 需要 OAuth 登录授权'
    return oauthRuntimeError('MCP_AUTH_REQUIRED', redactSecretText(rawMessage, secrets))
  }
  if (error instanceof McpSignInCancelledError) {
    return oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP OAuth 授权已取消')
  }
  if (
    error instanceof OAuthError ||
    error instanceof OAuthIssuerMismatchError ||
    error instanceof OAuthInsecureEndpointError ||
    error instanceof OAuthRegistrationError
  ) {
    return oauthRuntimeError(
      'MCP_OAUTH_FAILED',
      redactSecretText(error.message || 'MCP OAuth 授权失败', secrets),
    )
  }
  return undefined
}

function normalizeOAuthError(
  error: unknown,
  fallbackCode: string,
  secrets: readonly string[],
): Error & { code: string } {
  const existingCode = (error as { code?: unknown })?.code
  if (typeof existingCode === 'string' && existingCode.startsWith('MCP_')) {
    return oauthRuntimeError(
      existingCode,
      redactSecretText(error instanceof Error ? error.message : String(error), secrets),
    )
  }
  const mapped = mapOAuthRuntimeError(error, secrets)
  if (mapped) return mapped
  return oauthRuntimeError(
    fallbackCode,
    redactSecretText(error instanceof Error ? error.message : String(error), secrets),
  )
}

function toPiOAuthSettings(
  config: McpOAuthTransportConfig | undefined,
  clientSecret: string | undefined,
): McpOAuthSettings {
  return {
    ...(config?.clientId ? { clientId: config.clientId } : {}),
    ...(config?.clientId && clientSecret ? { clientSecret } : {}),
    ...(config?.callbackPort !== undefined ? { callbackPort: config.callbackPort } : {}),
    ...(config?.callbackUrl ? { callbackUrl: config.callbackUrl } : {}),
    ...(config?.scope ? { scope: config.scope } : {}),
    ...(config?.clientName ? { clientName: config.clientName } : {}),
    ...(config?.authServerMetadataUrl ? { authServerMetadataUrl: new URL(config.authServerMetadataUrl) } : {}),
  }
}

/** 根据手动配置的授权与令牌端点合成标准 OAuthDiscoveryState，使 pi-mcp 跳过 .well-known 自动发现。 */
function buildManualDiscovery(
  config: McpOAuthTransportConfig | undefined,
  clientSecret: string | undefined,
): OAuthDiscoveryState | undefined {
  if (!config?.authorizationEndpoint || !config.tokenEndpoint) return undefined
  const authUrl = new URL(config.authorizationEndpoint)
  const issuer = config.issuer?.trim() || authUrl.origin
  const metadata: AuthorizationServerMetadata = {
    issuer,
    authorization_endpoint: config.authorizationEndpoint,
    token_endpoint: config.tokenEndpoint,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: clientSecret
      ? ['client_secret_basic', 'client_secret_post', 'none']
      : ['none'],
  }
  return {
    authorizationServerUrl: issuer,
    authorizationServerMetadata: metadata,
  }
}

function describeChallenge(challenge: OAuthChallenge): string | undefined {
  if (challenge.error === 'insufficient_scope') {
    const scopeHint = challenge.scope ? `（需要额外权限：${challenge.scope}）` : ''
    return `MCP Server 要求更高 OAuth 权限范围${scopeHint}，请重新授权`
  }
  if (challenge.errorDescription) return challenge.errorDescription
  if (challenge.error) return `OAuth 质询失败：${challenge.error}`
  return undefined
}

function toFlowView(flow: PendingOAuthFlow): McpOAuthFlowView {
  return {
    flowId: flow.flowId,
    serverId: flow.serverId,
    status: flow.status,
    ...(flow.status === 'pending' ? { authorizationUrl: flow.authorization.authorizationUrl } : {}),
    redirectUrl: flow.authorization.redirectUrl,
    ...(flow.authorization.scope ? { scope: flow.authorization.scope } : {}),
    expiresAt: new Date(flow.expiresAt).toISOString(),
    ...(flow.status === 'failed' || flow.status === 'expired' ? { error: flow.error, errorCode: flow.errorCode } : {}),
    ...(flow.status === 'completed' ? { authorized: true } : {}),
  }
}

function assertSecureOAuthUrl(url: URL): void {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const loopback = hostname === 'localhost' ||
    hostname === '::1' ||
    (net.isIP(hostname) === 4 && hostname.startsWith('127.'))
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new OAuthInsecureEndpointError(url.href)
  }
}

function renderOAuthCallbackPage(page: OAuthCallbackPage): string {
  const title = page.ok ? '授权已收到 - Keiko' : '授权失败 - Keiko'
  const heading = page.ok ? 'MCP OAuth 授权成功' : 'MCP OAuth 授权未完成'
  const body = page.ok
    ? 'Keiko 正在完成令牌交换，您可以关闭此标签页并返回控制台。'
    : escapeHtml(page.message)
  const details = !page.ok && page.details ? `<p class="detail">${escapeHtml(page.details)}</p>` : ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7f7f8; color: #18181b; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
    main { max-width: 460px; width: 100%; background: #ffffff; border: 1px solid #e4e4e7; border-radius: 12px; padding: 24px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.06); }
    h1 { font-size: 18px; margin: 0 0 12px; }
    p { font-size: 14px; line-height: 1.6; color: #52525b; margin: 0; }
    .detail { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: #fef2f2; color: #b91c1c; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; word-break: break-word; }
  </style>
</head>
<body>
  <main>
    <h1>${heading}</h1>
    <p>${body}</p>
    ${details}
  </main>
</body>
</html>`
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function oauthRuntimeError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}
