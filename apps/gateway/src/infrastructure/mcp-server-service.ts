import net from 'node:net'
import {
  hasStaticAuthorizationHeader,
  isMcpProtocolMode,
  type McpOAuthStateSummary,
  type McpServer,
  type McpToolDescriptor,
  type McpTransportConfig,
} from '@keiko/protocol'
import type {
  CompleteMcpOAuthInput,
  CompleteMcpOAuthResult,
  CreateMcpServerInput,
  DisconnectMcpOAuthResult,
  McpOAuthFlowView,
  McpServerView,
  ReloadMcpServersFailure,
  ReloadMcpServersResult,
  StartMcpOAuthResult,
  UpdateMcpServerInput,
} from '@keiko/protocol/gateway'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { normalizeMcpOAuthTransportConfig } from './mcp-config-store.js'
import { shouldInvalidateMcpOAuthState, type McpServerRegistry } from './mcp-server-registry.js'

/** OAuth 回跳的固定路由前缀，生成登记 URI 和注册 HTTP 路由共用。 */
export const MCP_OAUTH_CALLBACK_PREFIX = '/v1/mcp/oauth/callback'

/** 管理面按需连接 MCP Server 与驱动 OAuth 授权流程的运行时边界。 */
export interface McpManagementRuntime {
  test(
    server: McpServer,
    credentials: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
  ): Promise<{ protocolVersion: string; serverName?: string }>
  discover(
    server: McpServer,
    credentials: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
  ): Promise<{
    tools: readonly McpToolDescriptor[]
    catalogHash: string
    warnings: readonly string[]
  }>
  retire(serverId: string): Promise<void>
  /** 读取现有目录中支持原生直调的服务，不连接远端。 */
  listDirectServerIds?(): Promise<ReadonlySet<string>>
  getConnectionStatus?(serverId: string): 'disconnected' | 'connected'
  startOAuthSignIn?(server: McpServer, oauthClientSecret?: string, publicRedirectUrl?: string): Promise<{ kind: 'authorized' | 'redirect'; flow?: McpOAuthFlowView }>
  completeGatewayOAuthSignIn?(serverId: string, requestTarget: string): Promise<boolean>
  getOAuthFlow?(serverId: string, flowId: string): McpOAuthFlowView
  completeOAuthSignIn?(server: McpServer, flowId: string, redirectUrl: string): Promise<McpOAuthFlowView>
  cancelOAuthSignIn?(serverId: string, flowId: string): Promise<McpOAuthFlowView>
  disconnectOAuth?(serverId: string): Promise<void>
  getOAuthSummary?(server: McpServer, hasClientSecret: boolean): Promise<McpOAuthStateSummary | undefined>
}

/** 配置与凭据只提交 mcp.json，Catalog 和连接状态由当前进程管理。 */
export class McpServerService {
  constructor(
    private readonly registry: McpServerRegistry,
    private readonly runtime?: McpManagementRuntime,
    private readonly publicUrl?: string,
  ) {}

  /** 仅当启动快照提供 HTTPS 对外地址且支持两段式授权时开放回调。 */
  get supportsGatewayOAuthCallback(): boolean {
    return Boolean(this.publicUrl?.startsWith('https://') && this.runtime?.startOAuthSignIn && this.runtime?.completeGatewayOAuthSignIn)
  }

  /** 每次启动或显式重载时重新发现已启用 Server；单个失败仅保留 missing/stale，不阻塞其他 Server。 */
  async refreshEnabledCatalogs(): Promise<readonly ReloadMcpServersFailure[]> {
    if (!this.runtime) return []
    const failures: ReloadMcpServersFailure[] = []
    for (const server of await this.registry.listServers()) {
      if (!server.enabled || server.catalogStatus === 'fresh') continue
      try {
        await this.discoverServer(server.id)
      } catch (error) {
        failures.push(toReloadFailure(server.id, error))
      }
    }
    return failures
  }

  /** 显式重载 mcp.json：原子切换内存配置，随后在准入锁外清理连接、OAuth 运行态并发现已启用目录。 */
  async reloadServers(): Promise<ReloadMcpServersResult> {
    const reloaded = await this.registry.reload()
    const failures: ReloadMcpServersFailure[] = []
    for (const serverId of reloaded.invalidateOAuthServerIds) {
      try {
        await this.runtime?.disconnectOAuth?.(serverId)
      } catch (error) {
        failures.push(toReloadFailure(serverId, error))
      }
    }
    const invalidated = new Set(reloaded.invalidateOAuthServerIds)
    for (const serverId of reloaded.retireServerIds) {
      if (invalidated.has(serverId)) continue
      try {
        await this.runtime?.retire(serverId)
      } catch (error) {
        failures.push(toReloadFailure(serverId, error))
      }
    }
    failures.push(...await this.refreshEnabledCatalogs())
    const servers = await this.listServers()
    return {
      servers,
      added: [...reloaded.added],
      updated: [...reloaded.updated],
      removed: [...reloaded.removed],
      failures,
    }
  }

  /** 返回不含凭据正文的摘要；沙盒候选必须有当前可直调的工具。 */
  async listServers(directOnly = false): Promise<McpServerView[]> {
    const direct = directOnly ? await this.runtime?.listDirectServerIds?.() : undefined
    const servers = (await this.registry.listServers()).filter((server) => !directOnly ||
      server.enabled && server.catalogStatus === 'fresh' && direct?.has(server.id) === true)
    return Promise.all(servers.map((server) => this.toView(server)))
  }

  /** 查询已加载的 Server 与本次进程的工具目录，不读取凭据正文到响应。 */
  async getServer(serverId: string): Promise<{ server: McpServerView; tools: readonly McpToolDescriptor[] }> {
    const server = await this.requireServer(serverId)
    return { server: await this.toView(server), tools: await this.registry.listTools(serverId) }
  }

  /** 创建默认禁用的 Server，文件提交成功前不发布配置，不建立外部连接。 */
  async createServer(input: CreateMcpServerInput): Promise<McpServerView> {
    assertObjectKeys(input, ['id', 'name', 'transport'])
    assertServerId(input.id)
    assertName(input.name)
    assertTransport(input.transport)
    const server = await this.registry.commitServer(input.id, {
      name: input.name.trim(), enabled: false, transport: cloneTransport(input.transport), credentials: {},
    })
    return this.toView(server)
  }

  /** 配置或凭据在一次文件替换中提交；失败不留下 updating 状态或双存储回滚。 */
  async updateServer(serverId: string, input: UpdateMcpServerInput): Promise<McpServerView> {
    assertObjectKeys(input, ['expectedVersion', 'name', 'enabled', 'transport', 'credentials', 'oauthClientSecret'])
    const current = await this.requireServer(serverId)
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, 'MCP server version conflict')
    }
    const hasCredentialsField = Object.hasOwn(input, 'credentials')
    const hasOAuthSecretField = Object.hasOwn(input, 'oauthClientSecret')
    const credentialRequest = hasCredentialsField || hasOAuthSecretField
    const configRequest = input.name !== undefined || input.enabled !== undefined || input.transport !== undefined
    if (!credentialRequest && !configRequest) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP server update does not contain any changes')
    }
    if (credentialRequest && configRequest) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'Credential updates cannot include other MCP server changes')
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP enabled must be a boolean')
    }
    if (input.name !== undefined) assertName(input.name)
    if (input.transport !== undefined) assertTransport(input.transport)
    const transport = input.transport ? cloneTransport(input.transport) : cloneTransport(current.transport)
    const configured = this.registry.getConfiguration(serverId)
    if (!configured) throw serviceError(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
    let credentials = configured.credentials
    let oauthClientSecret = configured.oauthClientSecret
    if (hasCredentialsField) {
      if (input.credentials === null) {
        credentials = {}
      } else {
        if (!input.credentials || typeof input.credentials !== 'object' || Array.isArray(input.credentials)) {
          throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credentials must be an object')
        }
        const keys = transport.type === 'stdio' ? transport.environmentKeys : transport.headerKeys
        if (Object.keys(input.credentials).some((key) => !keys.includes(key))) {
          throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credential values must match the configured field names')
        }
        credentials = { ...credentials, ...input.credentials }
        assertCredentials(transport, credentials)
      }
    }
    if (hasOAuthSecretField) {
      if (input.oauthClientSecret === null) {
        oauthClientSecret = undefined
      } else if (
        typeof input.oauthClientSecret !== 'string' ||
        !input.oauthClientSecret ||
        input.oauthClientSecret.length > 4096
      ) {
        throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP oauthClientSecret must be a non-empty string up to 4096 characters or null')
      } else {
        if (transport.type !== 'streamable-http' || !transport.oauth?.clientId) {
          throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP oauthClientSecret requires a Streamable HTTP server with oauth.clientId')
        }
        oauthClientSecret = input.oauthClientSecret
      }
    }
    if (transport.type !== 'streamable-http' || !transport.oauth?.clientId) {
      oauthClientSecret = undefined
    }
    const invalidateOAuth = shouldInvalidateMcpOAuthState(current.transport, transport) || input.oauthClientSecret === null
    const updated = await this.registry.commitServer(serverId, {
      name: input.name?.trim() ?? current.name,
      enabled: input.enabled ?? current.enabled,
      transport,
      credentials,
      oauthClientSecret,
    }, current.version)
    if (invalidateOAuth) {
      await this.runtime?.disconnectOAuth?.(serverId)
    }
    if (current.configFingerprint !== updated.configFingerprint || input.enabled === false) {
      await this.runtime?.retire(serverId)
    }
    const clearedSecrets = input.credentials === null || input.oauthClientSecret === null
    if (updated.enabled && this.runtime && !clearedSecrets && updated.catalogStatus !== 'fresh') {
      try {
        await this.discoverServer(serverId)
      } catch (error) {
        const isAuthRequired = (error as { code?: string }).code === GATEWAY_ERROR_CODES.MCP_AUTH_REQUIRED
        // 已启用服务仅修改 OAuth 配置（尚未重新授权）时保留已提交配置，引导前端继续完成 OAuth 登录。
        if (!(isAuthRequired && input.enabled !== true && (invalidateOAuth || hasOAuthSecretField || isOAuthChanged(current.transport, transport)))) {
          throw error
        }
      }
      return this.toView(await this.requireServer(serverId))
    }
    return this.toView(updated)
  }

  /** 共享 Run 准入内检查活动引用后删除文件条目，随后退役连接、清理 OAuth 运行态与内存目录。 */
  async deleteServer(serverId: string, expectedVersion: number): Promise<void> {
    await this.registry.removeServer(serverId, expectedVersion)
    await this.runtime?.disconnectOAuth?.(serverId)
    await this.runtime?.retire(serverId)
  }

  /** 临时建立连接并初始化协议，不修改内存 Catalog。 */
  async testServer(serverId: string): Promise<{ protocolVersion: string; serverName?: string }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONNECTION_FAILED, 'MCP runtime is not configured')
    const [credentials, oauthClientSecret] = await Promise.all([
      this.requireCredentials(server),
      this.registry.getOAuthClientSecret(server.id, server.configFingerprint),
    ])
    return this.runtime.test(server, credentials, oauthClientSecret)
  }

  /** 网络发现不持有准入锁；结果只在配置与目录代际仍匹配时提交。 */
  async discoverServer(serverId: string): Promise<{ tools: readonly McpToolDescriptor[]; warnings: readonly string[] }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime) throw serviceError(GATEWAY_ERROR_CODES.MCP_DISCOVERY_FAILED, 'MCP runtime is not configured')
    const [credentials, oauthClientSecret] = await Promise.all([
      this.requireCredentials(server),
      this.registry.getOAuthClientSecret(server.id, server.configFingerprint),
    ])
    const result = await this.runtime.discover(server, credentials, oauthClientSecret)
    const discoveredAt = new Date().toISOString()
    const tools = result.tools.map((tool) => ({ ...tool, serverId, discoveredAt }))
    const replaced = await this.registry.replaceCatalog({
      serverId, expectedVersion: server.version, expectedUpdatedAt: server.updatedAt,
      expectedCatalogStatus: server.catalogStatus, tools, catalogHash: result.catalogHash,
      configFingerprint: server.configFingerprint,
    })
    if (!replaced) throw serviceError(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, 'MCP server changed during discovery')
    return { tools, warnings: result.warnings }
  }

  /** 为指定 Streamable HTTP Server 发起生效模式的 OAuth 授权流程。 */
  async startOAuth(serverId: string): Promise<StartMcpOAuthResult> {
    const server = await this.requireServer(serverId)
    if (!this.runtime?.startOAuthSignIn) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_OAUTH_FAILED, 'MCP OAuth runtime is not configured')
    }
    const oauthClientSecret = await this.registry.getOAuthClientSecret(server.id, server.configFingerprint)
    const outcome = await this.runtime.startOAuthSignIn(server, oauthClientSecret, this.getGatewayOAuthRedirectUrl(server))
    return {
      kind: outcome.kind,
      server: await this.toView(await this.requireServer(serverId)),
      ...(outcome.flow ? { flow: outcome.flow } : {}),
    }
  }

  /** 公开回调只交给现有内存会话处理，不返回 Server、流程详情或凭据。 */
  async completeGatewayOAuthCallback(serverId: string, requestTarget: string): Promise<boolean> {
    if (!this.supportsGatewayOAuthCallback) return false
    return await this.runtime?.completeGatewayOAuthSignIn?.(serverId, requestTarget) ?? false
  }

  /** 查询进行中或刚结束的 OAuth 授权会话状态，同时返回最新脱敏 Server 视图。 */
  async getOAuthFlow(serverId: string, flowId: string): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime?.getOAuthFlow) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_OAUTH_FLOW_NOT_FOUND, 'MCP OAuth runtime is not configured')
    }
    const flow = this.runtime.getOAuthFlow(server.id, flowId)
    return { flow, server: await this.toView(server) }
  }

  /** 远程/SSH 场景提交浏览器地址栏粘贴的完整回调 URL 完成 OAuth 换码。 */
  async completeOAuth(serverId: string, flowId: string, input: CompleteMcpOAuthInput): Promise<CompleteMcpOAuthResult> {
    assertObjectKeys(input, ['redirectUrl'])
    if (typeof input.redirectUrl !== 'string' || !input.redirectUrl.trim() || input.redirectUrl.length > 8192) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_OAUTH_CALLBACK_INVALID, 'redirectUrl must be a non-empty callback URL')
    }
    const server = await this.requireServer(serverId)
    if (!this.runtime?.completeOAuthSignIn) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_OAUTH_FAILED, 'MCP OAuth runtime is not configured')
    }
    const flow = await this.runtime.completeOAuthSignIn(server, flowId, input.redirectUrl)
    return {
      flow,
      server: await this.toView(await this.requireServer(serverId)),
    }
  }

  /** 取消挂起的 OAuth 授权会话并释放本机回调监听端口。 */
  async cancelOAuth(serverId: string, flowId: string): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime?.cancelOAuthSignIn) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_OAUTH_FLOW_NOT_FOUND, 'MCP OAuth runtime is not configured')
    }
    const flow = await this.runtime.cancelOAuthSignIn(server.id, flowId)
    return { flow, server: await this.toView(await this.requireServer(serverId)) }
  }

  /** 断开指定 Server 的 OAuth 授权，清理本地运行态并将已就绪目录置为 stale。 */
  async disconnectOAuth(serverId: string): Promise<DisconnectMcpOAuthResult> {
    const server = await this.requireServer(serverId)
    if (server.transport.type !== 'streamable-http') {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'Only Streamable HTTP MCP servers support OAuth')
    }
    await this.runtime?.disconnectOAuth?.(server.id)
    if (server.catalogStatus === 'fresh') {
      await this.registry.markCatalogStale(server.id, {
        catalogConfigFingerprint: server.catalogConfigFingerprint,
        catalogHash: server.catalogHash,
      })
    }
    return { server: await this.toView(await this.requireServer(serverId)) }
  }

  /** 返回当前进程已发现的目录；进程重启不恢复上一次工具缓存。 */
  async listTools(serverId: string): Promise<{ catalogStatus: McpServer['catalogStatus']; tools: readonly McpToolDescriptor[] }> {
    const server = await this.requireServer(serverId)
    return { catalogStatus: server.catalogStatus, tools: await this.registry.listTools(serverId) }
  }

  private async requireServer(serverId: string): Promise<McpServer> {
    const server = await this.registry.getServer(serverId)
    if (!server) throw serviceError(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
    return server
  }

  private async requireCredentials(server: McpServer): Promise<Readonly<Record<string, string>>> {
    const values = await this.registry.get(server.id, server.configFingerprint) ?? {}
    assertCredentials(server.transport, values)
    return values
  }

  private getGatewayOAuthRedirectUrl(server: McpServer): string | undefined {
    if (!this.supportsGatewayOAuthCallback || server.transport.type !== 'streamable-http' ||
        hasStaticAuthorizationHeader(server.transport.headerKeys) ||
        server.transport.oauth?.callbackUrl !== undefined || server.transport.oauth?.callbackPort !== undefined) return undefined
    return `${this.publicUrl}${MCP_OAUTH_CALLBACK_PREFIX}/${encodeURIComponent(server.id)}`
  }

  private async toView(server: McpServer): Promise<McpServerView> {
    const [values, oauthClientSecret] = await Promise.all([
      this.registry.get(server.id, server.configFingerprint),
      this.registry.getOAuthClientSecret(server.id, server.configFingerprint),
    ])
    const hasClientSecret = Boolean(oauthClientSecret)
    const oauth = server.transport.type === 'streamable-http'
      ? (await this.runtime?.getOAuthSummary?.(server, hasClientSecret) ?? fallbackOAuthSummary(server, hasClientSecret))
      : undefined
    const publicOAuthRedirectUrl = this.getGatewayOAuthRedirectUrl(server)
    return {
      ...server,
      ...(publicOAuthRedirectUrl ? { publicOAuthRedirectUrl } : {}),
      transport: cloneTransport(server.transport),
      hasCredentials: Boolean(values && Object.keys(values).length > 0),
      connectionStatus: this.runtime?.getConnectionStatus?.(server.id) ?? 'disconnected',
      ...(server.transport.type === 'stdio' ? { environmentKeys: [...server.transport.environmentKeys] } : { headerKeys: [...server.transport.headerKeys] }),
      ...(oauth ? { oauth } : {}),
    }
  }
}

function assertServerId(id: string): void {
  if (typeof id !== 'string' || !/^[\p{L}\p{N}_-]{1,32}$/u.test(id)) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP server id must use letters, numbers, hyphen or underscore and be at most 32 characters')
}

function assertName(name: string): void {
  if (typeof name !== 'string' || !name.trim()) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP server name must be non-empty')
}

function assertTransport(transport: McpTransportConfig): void {
  if (!transport || typeof transport !== 'object') throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP transport is invalid')
  if (transport.protocol !== undefined && !isMcpProtocolMode(transport.protocol)) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP protocol must be auto or 2026-07-28')
  }
  if (transport.type === 'stdio') {
    assertObjectKeys(transport, ['type', 'command', 'args', 'environmentKeys', 'protocol'])
    if (typeof transport.command !== 'string' || !transport.command.trim() || !Array.isArray(transport.args) || transport.args.some((arg) => typeof arg !== 'string') || !Array.isArray(transport.environmentKeys)) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP stdio command or arguments are invalid')
    assertCredentialKeys(transport.environmentKeys, /^[A-Za-z_][A-Za-z0-9_]*$/)
    return
  }
  if (transport.type !== 'streamable-http' || typeof transport.url !== 'string' || !Array.isArray(transport.headerKeys)) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP transport is invalid')
  }
  assertObjectKeys(transport, ['type', 'url', 'headerKeys', 'protocol', 'oauth'])
  let url: URL
  try { url = new URL(transport.url) } catch { throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL is invalid') }
  if (url.username || url.password || url.hash) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL must not contain credentials or a fragment')
  const loopback = url.hostname === 'localhost' || net.isIP(url.hostname) === 4 && url.hostname.startsWith('127.') || url.hostname === '::1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL must use HTTPS unless it targets loopback')
  assertCredentialKeys(transport.headerKeys, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, true)
  if (transport.oauth !== undefined) {
    if (hasStaticAuthorizationHeader(transport.headerKeys)) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'Cannot combine static Authorization header with OAuth configuration')
    }
    normalizeMcpOAuthTransportConfig(transport.oauth)
  }
}

function assertCredentialKeys(keys: readonly string[], pattern: RegExp, caseInsensitive = false): void {
  if (keys.some((key) => typeof key !== 'string')) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credential field names are invalid or duplicated')
  }
  const normalized = caseInsensitive ? keys.map((key) => key.toLowerCase()) : keys
  if (new Set(normalized).size !== keys.length || keys.some((key) => !pattern.test(key))) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credential field names are invalid or duplicated')
}

function assertCredentials(transport: McpTransportConfig, values: Readonly<Record<string, string>>): void {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credentials must be an object')
  }
  const keys = transport.type === 'stdio' ? transport.environmentKeys : transport.headerKeys
  if (
    Object.keys(values).some((key) => !keys.includes(key)) ||
    keys.some((key) => !Object.hasOwn(values, key) || typeof values[key] !== 'string' || !values[key])
  ) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP credential values must exactly match the configured field names')
  }
}

function cloneTransport(transport: McpTransportConfig): McpTransportConfig {
  const protocol = transport.protocol === '2026-07-28' ? { protocol: transport.protocol } : {}
  if (transport.type === 'stdio') {
    return { type: 'stdio', command: transport.command, args: [...transport.args], environmentKeys: [...transport.environmentKeys], ...protocol }
  }
  const oauth = transport.oauth !== undefined ? { oauth: normalizeMcpOAuthTransportConfig(transport.oauth) } : {}
  return { type: 'streamable-http', url: transport.url, headerKeys: [...transport.headerKeys], ...protocol, ...oauth }
}

function isOAuthChanged(previous: McpTransportConfig, next: McpTransportConfig): boolean {
  const prevOAuth = previous.type === 'streamable-http' ? previous.oauth : undefined
  const nextOAuth = next.type === 'streamable-http' ? next.oauth : undefined
  return JSON.stringify(prevOAuth ?? null) !== JSON.stringify(nextOAuth ?? null)
}

function fallbackOAuthSummary(server: McpServer, hasClientSecret: boolean): McpOAuthStateSummary {
  if (server.transport.type !== 'streamable-http' || hasStaticAuthorizationHeader(server.transport.headerKeys)) {
    return {
      supported: false,
      configured: false,
      status: 'not_configured',
      hasClientSecret: false,
      hasTokens: false,
      hasRefreshToken: false,
    }
  }
  const configured = server.transport.oauth !== undefined
  return {
    supported: true,
    configured,
    status: configured ? 'authorization_required' : 'not_configured',
    hasClientSecret,
    hasTokens: false,
    hasRefreshToken: false,
  }
}

function assertObjectKeys(value: object, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP request contains an unknown field')
  }
}

function serviceError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

/** 将运行时清理或发现异常转换为响应中的脱敏失败条目。 */
function toReloadFailure(serverId: string, error: unknown): ReloadMcpServersFailure {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0
    ? { serverId, error: message, code }
    : { serverId, error: message }
}
