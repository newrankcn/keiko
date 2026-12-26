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
  redirectUrl: string
  publicCallback: boolean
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
 * 以及支持 Gateway HTTPS、本机回环及手动粘贴的两段式授权会话。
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
  private readonly starting = new Map<string, { abortController: AbortController; promise: Promise<StartOAuthSignInOutcome> }>()
  private readonly disconnecting = new Map<string, Promise<void>>()
  private closed = false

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

  /** 使用宿主确认的 HTTPS 回调或临时本机回环发起授权；已有 Refresh Token 可用时优先续期。 */
  async startSignIn(
    server: McpServer,
    oauthClientSecret?: string,
    publicRedirectUrl?: string,
  ): Promise<StartOAuthSignInOutcome> {
    const transport = server.transport
    if (transport.type !== 'streamable-http') {
      throw oauthRuntimeError('MCP_CONFIG_INVALID', 'Only Streamable HTTP MCP servers support OAuth')
    }
    if (hasStaticAuthorizationHeader(transport.headerKeys)) {
      throw oauthRuntimeError('MCP_CONFIG_INVALID', 'Cannot start OAuth when a static Authorization header is configured')
    }
    this.pruneFlows()
    const active = [...this.flows.values()].filter((flow) => flow.status === 'pending' || flow.completingPromise)
    if (this.closed || this.starting.has(server.id) || this.disconnecting.has(server.id) ||
        active.some((flow) => flow.serverId === server.id && flow.completingPromise)) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP OAuth sign-in is busy')
    }
    const occupied = new Set([...this.starting.keys(), ...active.map((flow) => flow.serverId)])
    if (!occupied.has(server.id) && occupied.size >= MAX_ACTIVE_OAUTH_FLOWS) {
      throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'Too many pending MCP OAuth sign-in sessions')
    }

    // 在第一个异步步骤前预留 Server 槽位，防止启动竞态覆盖 Pi 保存的 state 和 verifier。
    const abortController = new AbortController()
    const promise = this.prepareSignIn(server, transport, abortController, oauthClientSecret, publicRedirectUrl)
    this.starting.set(server.id, { abortController, promise })
    try { return await promise }
    finally { this.starting.delete(server.id) }
  }

  private async prepareSignIn(
    server: McpServer,
    transport: Extract<McpServer['transport'], { type: 'streamable-http' }>,
    abortController: AbortController,
    oauthClientSecret?: string,
    publicRedirectUrl?: string,
  ): Promise<StartOAuthSignInOutcome> {
    // 先结束旧流程，释放回环端口；公网模式本身不启动临时监听。
    await this.cancelServerPendingFlows(server.id)
    const serverUrl = new URL(transport.url).toString()
    const settings = toPiOAuthSettings(transport.oauth, oauthClientSecret)
    const manualDiscovery = buildManualDiscovery(transport.oauth, oauthClientSecret)
    const serverStore = this.createServerStore(server.id, serverUrl, manualDiscovery)
    const challenge = this.challenges.get(server.id)?.challenge
    const secrets = await this.getSecretValues(server.id, oauthClientSecret)

    let loopback: McpLoopbackCallback | undefined
    let redirectUrl: string
    let started: Awaited<ReturnType<typeof startMcpSignIn>>
    try {
      if (abortController.signal.aborted) throw new McpSignInCancelledError()
      if (publicRedirectUrl !== undefined) redirectUrl = publicRedirectUrl
      else {
        loopback = await listenForLoopbackSignIn({ serverUrl, store: serverStore, settings, renderPage: renderOAuthCallbackPage })
        redirectUrl = loopback.redirectUrl
      }
      started = await startMcpSignIn({
        serverUrl, store: serverStore, settings, clientName: this.clientName, redirectUrl, challenge,
        fetch: this.oauthFetch, signal: abortController.signal,
      })
      if (abortController.signal.aborted) throw new McpSignInCancelledError()
      if (publicRedirectUrl !== undefined && started.kind === 'redirect' && started.redirectUrl !== redirectUrl) {
        throw oauthRuntimeError('MCP_OAUTH_FAILED', 'OAuth authorization used an unexpected HTTPS redirect URI')
      }
    } catch (error) {
      await loopback?.callback.close().catch(() => {})
      throw normalizeOAuthError(error, 'MCP_OAUTH_FAILED', secrets)
    }

    if (started.kind === 'authorized') {
      await loopback?.callback.close().catch(() => {})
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
      redirectUrl,
      publicCallback: publicRedirectUrl !== undefined,
      callback: loopback?.callback,
      abortController,
      status: 'pending',
      expiresAt: Date.now() + OAUTH_FLOW_TIMEOUT_MS,
    }
    this.flows.set(flow.flowId, flow)
    if (loopback) this.waitForLoopbackCallback(flow, loopback.callback)
    return { kind: 'redirect', flow: toFlowView(flow) }
  }

  private waitForLoopbackCallback(flow: PendingOAuthFlow, callback: McpLoopbackCallback['callback']): void {
    const callbackPath = new URL(flow.authorization.redirectUrl).pathname
    void callback.waitForCallback(flow.authorization.state, callbackPath).then(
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
          const secrets = await this.getSecretValues(flow.serverId, flow.settings.clientSecret)
          if (flow.status !== 'pending' || flow.completingPromise) return
          const normalized = normalizeOAuthError(error, 'MCP_OAUTH_FAILED', [...secrets, flow.authorization.state])
          flow.status = 'failed'
          flow.error = normalized.message
          flow.errorCode = normalized.code
        }
        flow.finishedAt = Date.now()
        await this.closeFlowCallback(flow)
      },
    )
  }

  /** 接收 Gateway 回跳；仅匹配当前 HTTPS 流程的原始路径和 state，不从请求确定 Origin 或令牌端点。 */
  async completeByGatewayCallback(serverId: string, requestTarget: string): Promise<boolean> {
    this.pruneFlows()
    const queryStart = requestTarget.indexOf('?')
    if (queryStart < 0 || requestTarget.length > 8192) return false
    const response = parseGatewayCallbackQuery(requestTarget.slice(queryStart + 1))
    if (!response) return false
    const path = requestTarget.slice(0, queryStart)
    const flow = [...this.flows.values()].find((candidate) =>
      candidate.publicCallback && candidate.serverId === serverId && candidate.status === 'pending' &&
      candidate.authorization.state === response.state && new URL(candidate.authorization.redirectUrl).pathname === path)
    if (!flow || flow.completingPromise) return false
    if ('denied' in response) {
      flow.status = 'failed'
      flow.errorCode = 'MCP_OAUTH_FAILED'
      flow.error = '授权服务拒绝了本次授权，请重新发起授权。'
      flow.finishedAt = Date.now()
      return false
    }
    await this.completeFlowWithResponse(flow, response)
    return true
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
      response = flow.publicCallback ? responseFromGatewayRedirectUrl(redirectUrl, flow.authorization)
        : responseFromRedirectUrl(redirectUrl, flow.authorization)
    } catch (error) {
      const secrets = await this.getSecretValues(server.id, flow.settings.clientSecret)
      const message = flow.publicCallback ? '回调 URL 无效或与当前授权会话不匹配。'
        : redactSecretText(error instanceof Error ? error.message : String(error), [...secrets, flow.authorization.state])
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
    if (flow.status === 'pending') await this.cancelFlows([flow])
    return toFlowView(flow)
  }

  /** 断开 OAuth 授权：等待发起、换码与在途刷新结束后，在刷新锁内删除持久化状态。 */
  async disconnect(serverId: string): Promise<void> {
    const existing = this.disconnecting.get(serverId)
    if (existing) return existing
    const operation = this.disconnectServer(serverId)
    this.disconnecting.set(serverId, operation)
    try { await operation }
    finally { this.disconnecting.delete(serverId) }
  }

  private async disconnectServer(serverId: string): Promise<void> {
    const starting = this.starting.get(serverId)
    starting?.abortController.abort()
    await this.cancelServerPendingFlows(serverId)
    await starting?.promise.catch(() => {})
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

  /** Gateway 停机时停止新授权、关闭回环监听，等待已发起的换码与刷新收口。 */
  async close(): Promise<void> {
    this.closed = true
    const starting = [...this.starting.values()]
    for (const { abortController } of starting) abortController.abort()
    await Promise.allSettled([
      this.cancelFlows([...this.flows.values()]),
      ...starting.map(({ promise }) => promise),
      ...this.disconnecting.values(),
    ])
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
      const { signal } = flow.abortController
      const assertContext = async () => {
        if (signal.aborted) throw new McpSignInCancelledError()
        const valid = await this.verifyServerContext?.(flow.serverId, flow.configFingerprint)
        if (signal.aborted) throw new McpSignInCancelledError()
        if (valid === false) throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP server changed or was removed during OAuth sign-in')
      }
      await this.closeFlowCallback(flow)
      const secretsBefore = flow.publicCallback ? [] : await this.getSecretValues(flow.serverId, flow.settings.clientSecret)
      try {
        await assertContext()
        await completeMcpSignIn({
          serverUrl: flow.serverUrl,
          // 上游已响应也不能越过取消或配置变更后再落盘。
          store: this.createServerStore(flow.serverId, flow.serverUrl, flow.manualDiscovery, assertContext),
          settings: flow.settings,
          clientName: this.clientName,
          redirectUrl: flow.redirectUrl,
          challenge: flow.challenge,
          authorization: flow.authorization,
          response,
          fetch: this.oauthFetch,
          signal,
        })
        if (signal.aborted) throw new McpSignInCancelledError()
      } catch (error) {
        if (signal.aborted) throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP OAuth 授权已取消')
        // Pi 在访问换码端点前验证 issuer；错误回跳不能消费合法 HTTPS 会话。
        if (flow.publicCallback && error instanceof OAuthIssuerMismatchError) {
          throw oauthRuntimeError('MCP_OAUTH_CALLBACK_INVALID', 'OAuth 回调的签发方不匹配。')
        }
        const secretsAfter = flow.publicCallback ? [] : await this.getSecretValues(flow.serverId, flow.settings.clientSecret)
        if (signal.aborted) throw oauthRuntimeError('MCP_OAUTH_FLOW_CONFLICT', 'MCP OAuth 授权已取消')
        const normalized = normalizeOAuthError(error, 'MCP_OAUTH_FAILED', [...secretsBefore, ...secretsAfter, response.code, response.state])
        if (flow.publicCallback) normalized.message = '未能完成 OAuth 授权，请检查服务配置后重新授权。'
        flow.status = 'failed'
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

  private cancelServerPendingFlows(serverId: string): Promise<void> {
    return this.cancelFlows([...this.flows.values()].filter((flow) => flow.serverId === serverId))
  }

  private async cancelFlows(flows: PendingOAuthFlow[]): Promise<void> {
    for (const flow of flows) {
      if (flow.status !== 'pending') continue
      flow.status = 'cancelled'
      flow.finishedAt = Date.now()
      flow.abortController.abort()
    }
    await Promise.allSettled(flows.flatMap((flow) => [this.closeFlowCallback(flow), flow.completingPromise]))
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
      if (flow.completingPromise) continue
      if (flow.status === 'pending' && now >= flow.expiresAt) {
        flow.status = 'expired'
        flow.error = 'OAuth 授权回调已超时，请重新发起授权'
        flow.errorCode = 'MCP_TIMEOUT'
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
      if (flow.status !== 'pending' && !flow.completingPromise) this.flows.delete(id)
    }
  }

  private createServerStore(
    serverId: string,
    serverUrl: string,
    manualDiscovery?: OAuthDiscoveryState,
    beforeSave?: () => Promise<void>,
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
        if (beforeSave) await beforeSave()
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

// URLSearchParams 会容忍非法转义；在匹配会话前先拒绝这些输入及多义响应。
function parseGatewayCallbackQuery(query: string): McpAuthorizationResponse | { state: string; denied: true } | undefined {
  try {
    if (query.includes('#') || /[\u0000-\u001f\u007f]/u.test(decodeURIComponent(query))) return undefined
  } catch { return undefined }
  const params = new URLSearchParams(query)
  if (['state', 'code', 'iss', 'error', 'error_description', 'error_uri'].some((key) => params.getAll(key).length > 1)) return undefined
  const state = params.get('state')
  const code = params.get('code')
  const iss = params.get('iss')
  const error = params.get('error')
  if (!state?.trim() || (iss !== null && !iss.trim())) return undefined
  if (error !== null) return error.trim() && code === null ? { state, denied: true } : undefined
  if (!code?.trim() || params.has('error_description') || params.has('error_uri')) return undefined
  return { state, code, ...(iss !== null ? { iss } : {}) }
}

function responseFromGatewayRedirectUrl(input: string, authorization: McpSignInRedirect): McpAuthorizationResponse {
  const url = new URL(input.trim())
  const redirect = new URL(authorization.redirectUrl)
  const response = parseGatewayCallbackQuery(url.search.slice(1))
  if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password || url.href.includes('#') ||
      !response || 'denied' in response || response.state !== authorization.state) {
    throw oauthRuntimeError('MCP_OAUTH_CALLBACK_INVALID', '回调 URL 无效或与当前授权会话不匹配。')
  }
  return response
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
