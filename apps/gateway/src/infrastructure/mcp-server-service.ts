import net from 'node:net'
import { isMcpProtocolMode, type McpServer, type McpToolDescriptor, type McpTransportConfig } from '@keiko/protocol'
import type { CreateMcpServerInput, McpServerView, UpdateMcpServerInput } from '@keiko/protocol/gateway'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type { McpServerRegistry } from './mcp-server-registry.js'

/** 管理面按需连接 MCP Server 的运行时边界。 */
export interface McpManagementRuntime {
  test(server: McpServer, credentials: Readonly<Record<string, string>>): Promise<{ protocolVersion: string; serverName?: string }>
  discover(server: McpServer, credentials: Readonly<Record<string, string>>): Promise<{
    tools: readonly McpToolDescriptor[]
    catalogHash: string
    warnings: readonly string[]
  }>
  retire(serverId: string): Promise<void>
  getConnectionStatus?(serverId: string): 'disconnected' | 'connected'
}

/** 配置与凭据只提交 mcp.json，Catalog 和连接状态由当前进程管理。 */
export class McpServerService {
  constructor(
    private readonly registry: McpServerRegistry,
    private readonly runtime?: McpManagementRuntime,
  ) {}

  /** 每次启动重新发现已启用 Server；单个失败仅保留 missing/stale，不阻塞其他 Server。 */
  async refreshEnabledCatalogs(): Promise<readonly { serverId: string; error: string }[]> {
    if (!this.runtime) return []
    const failures: Array<{ serverId: string; error: string }> = []
    for (const server of await this.registry.listServers()) {
      if (!server.enabled || server.catalogStatus === 'fresh') continue
      try {
        await this.discoverServer(server.id)
      } catch (error) {
        failures.push({ serverId: server.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return failures
  }

  /** 返回不含凭据正文的当前进程管理视图。 */
  async listServers(): Promise<McpServerView[]> {
    return Promise.all((await this.registry.listServers()).map((server) => this.toView(server)))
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
    assertObjectKeys(input, ['expectedVersion', 'name', 'enabled', 'transport', 'credentials'])
    const current = await this.requireServer(serverId)
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
      throw serviceError(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, 'MCP server version conflict')
    }
    const credentialRequest = Object.hasOwn(input, 'credentials')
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
    const transport = input.transport ?? current.transport
    const configured = this.registry.getConfiguration(serverId)
    if (!configured) throw serviceError(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
    let credentials = configured.credentials
    if (credentialRequest) {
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
    const updated = await this.registry.commitServer(serverId, {
      name: input.name?.trim() ?? current.name,
      enabled: input.enabled ?? current.enabled,
      transport: cloneTransport(transport),
      credentials,
    }, current.version)
    if (current.configFingerprint !== updated.configFingerprint || input.enabled === false) {
      await this.runtime?.retire(serverId)
    }
    if (updated.enabled && this.runtime && input.credentials !== null && updated.catalogStatus !== 'fresh') {
      await this.discoverServer(serverId)
      return this.toView(await this.requireServer(serverId))
    }
    return this.toView(updated)
  }

  /** 共享 Run 准入内检查活动引用后删除文件条目，随后退役连接与内存目录。 */
  async deleteServer(serverId: string, expectedVersion: number): Promise<void> {
    await this.registry.removeServer(serverId, expectedVersion)
    await this.runtime?.retire(serverId)
  }

  /** 临时建立连接并初始化协议，不修改内存 Catalog。 */
  async testServer(serverId: string): Promise<{ protocolVersion: string; serverName?: string }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONNECTION_FAILED, 'MCP runtime is not configured')
    return this.runtime.test(server, await this.requireCredentials(server))
  }

  /** 网络发现不持有准入锁；结果只在配置与目录代际仍匹配时提交。 */
  async discoverServer(serverId: string): Promise<{ tools: readonly McpToolDescriptor[]; warnings: readonly string[] }> {
    const server = await this.requireServer(serverId)
    if (!this.runtime) throw serviceError(GATEWAY_ERROR_CODES.MCP_DISCOVERY_FAILED, 'MCP runtime is not configured')
    const result = await this.runtime.discover(server, await this.requireCredentials(server))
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

  private async toView(server: McpServer): Promise<McpServerView> {
    const values = await this.registry.get(server.id, server.configFingerprint)
    return {
      ...server,
      transport: cloneTransport(server.transport),
      hasCredentials: Boolean(values && Object.keys(values).length > 0),
      connectionStatus: this.runtime?.getConnectionStatus?.(server.id) ?? 'disconnected',
      ...(server.transport.type === 'stdio' ? { environmentKeys: [...server.transport.environmentKeys] } : { headerKeys: [...server.transport.headerKeys] }),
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
  assertObjectKeys(transport, ['type', 'url', 'headerKeys', 'protocol'])
  let url: URL
  try { url = new URL(transport.url) } catch { throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL is invalid') }
  if (url.username || url.password || url.hash) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL must not contain credentials or a fragment')
  const loopback = url.hostname === 'localhost' || net.isIP(url.hostname) === 4 && url.hostname.startsWith('127.') || url.hostname === '::1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw serviceError(GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, 'MCP HTTP URL must use HTTPS unless it targets loopback')
  assertCredentialKeys(transport.headerKeys, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, true)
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
  return transport.type === 'stdio'
    ? { type: 'stdio', command: transport.command, args: [...transport.args], environmentKeys: [...transport.environmentKeys], ...protocol }
    : { type: 'streamable-http', url: transport.url, headerKeys: [...transport.headerKeys], ...protocol }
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
