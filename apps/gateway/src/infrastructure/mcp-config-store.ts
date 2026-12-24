import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import {
  hasStaticAuthorizationHeader,
  isMcpProtocolMode,
  type McpCredentialStore,
  type McpOAuthTransportConfig,
  type McpProtocolMode,
  type McpTransportConfig,
} from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

/** mcp.json 中单个 Server 的规范化结果；文件本身使用扁平传输结构。 */
export interface McpJsonServerConfig {
  name: string
  enabled: boolean
  transport: McpTransportConfig
  credentials: Readonly<Record<string, string>>
  /** 仅 streamable-http 且配置了 oauth.clientId 时可保存；严禁进入外部 DTO 或 scoped 备份。 */
  oauthClientSecret?: string
}

/** mcp.json 首版根结构；Catalog、配置修订和运行状态只保存在内存。 */
export interface McpJsonDocument {
  version: 1
  mcpServers: Readonly<Record<string, McpJsonServerConfig>>
}

/** 严格读写 mcp.json v1，并实现 MCP 凭据读取边界；其他格式版本直接拒绝。 */
export class McpJsonConfigStore implements McpCredentialStore {
  private document?: McpJsonDocument

  constructor(readonly filePath: string) {}

  exists(): boolean {
    return fs.existsSync(this.filePath)
  }

  /** 首次读取并校验 v1 配置，之后返回已加载快照；显式重载通过 readFromDisk 重新读取磁盘。 */
  read(): McpJsonDocument {
    if (!this.document) this.document = this.readFromDisk()
    return cloneDocument(this.document)
  }

  /** 直接从磁盘读取并校验 v1 配置，不修改已加载快照；文件不存在时返回空文档。 */
  readFromDisk(): McpJsonDocument {
    if (!fs.existsSync(this.filePath)) return emptyDocument()
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw configError('MCP config path is not a private regular file')
      }
      const directoryStat = fs.lstatSync(path.dirname(this.filePath))
      if (!directoryStat.isDirectory() || (process.platform !== 'win32' && (directoryStat.mode & 0o077) !== 0)) {
        throw configError('MCP config directory is not private')
      }
      return parseMcpJsonDocument(JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown)
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID) throw error
      throw configError('MCP config file is corrupted or cannot be read', undefined, error)
    }
  }

  /** 在准入检查通过后发布已从磁盘读取的文档快照，供显式重载原子提交；校验失败保留原快照。 */
  commitLoadedDocument(document: McpJsonDocument): void {
    this.document = validateNormalizedDocument(document)
  }

  ensure(): void {
    if (!fs.existsSync(this.filePath)) this.write(emptyDocument())
    else this.read()
  }

  getServer(serverId: string): McpJsonServerConfig | null {
    const server = this.read().mcpServers[serverId]
    return server ? cloneServer(server) : null
  }

  listServers(): Readonly<Record<string, McpJsonServerConfig>> {
    return Object.fromEntries(
      Object.entries(this.read().mcpServers).map(([id, server]) => [id, cloneServer(server)]),
    )
  }

  /** 凭据明文只通过此边界交给 MCP Runtime，空值不视为已配置。 */
  async get(serverId: string): Promise<Readonly<Record<string, string>> | null> {
    const values = this.read().mcpServers[serverId]?.credentials
    if (!values) return null
    const configured = Object.fromEntries(Object.entries(values).filter(([, value]) => value.length > 0))
    return Object.keys(configured).length > 0 ? configured : null
  }

  async replace(serverId: string, values: Readonly<Record<string, string>>): Promise<void> {
    const document = this.read()
    const current = document.mcpServers[serverId]
    if (!current) throw configError('MCP server is missing from mcp.json', GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND)
    validateCredentials(current.transport, values)
    this.write({ version: 1, mcpServers: { ...document.mcpServers, [serverId]: { ...current, credentials: { ...values } } } })
  }

  async remove(serverId: string): Promise<void> {
    const document = this.read()
    const current = document.mcpServers[serverId]
    if (!current) return
    const credentials = Object.fromEntries(credentialKeys(current.transport).map((key) => [key, '']))
    this.write({ version: 1, mcpServers: { ...document.mcpServers, [serverId]: { ...current, credentials } } })
  }

  /** 读取预注册 OAuth Client Secret；空值返回 undefined。 */
  async getOAuthClientSecret(serverId: string): Promise<string | undefined> {
    const secret = this.read().mcpServers[serverId]?.oauthClientSecret
    return secret && secret.length > 0 ? secret : undefined
  }

  /** 写入 Server 配置，并按新 Transport 键集合保留已有凭据值与兼容的 OAuth Client Secret。 */
  writeServer(serverId: string, config: Omit<McpJsonServerConfig, 'credentials'> & { credentials?: Readonly<Record<string, string>> }): void {
    validateServerId(serverId)
    const document = this.read()
    const current = document.mcpServers[serverId]
    const keys = credentialKeys(config.transport)
    const source = { ...(current?.credentials ?? {}), ...(config.credentials ?? {}) }
    const credentials = Object.fromEntries(keys.map((key) => [key, source[key] ?? '']))
    const supportsOAuthSecret = config.transport.type === 'streamable-http' && Boolean(config.transport.oauth?.clientId)
    const hasExplicitOAuthSecret = Object.hasOwn(config, 'oauthClientSecret')
    const resolvedOAuthSecret = supportsOAuthSecret
      ? (hasExplicitOAuthSecret ? (config.oauthClientSecret || undefined) : current?.oauthClientSecret)
      : undefined
    const next: McpJsonServerConfig = {
      name: config.name,
      enabled: config.enabled,
      transport: cloneTransport(config.transport),
      credentials,
      ...(resolvedOAuthSecret ? { oauthClientSecret: resolvedOAuthSecret } : {}),
    }
    validateNormalizedServer(serverId, next)
    this.write({ version: 1, mcpServers: { ...document.mcpServers, [serverId]: next } })
  }

  deleteServer(serverId: string): boolean {
    const document = this.read()
    if (!document.mcpServers[serverId]) return false
    const servers = { ...document.mcpServers }
    delete servers[serverId]
    this.write({ version: 1, mcpServers: servers })
    return true
  }

  /** 原子替换文件成功后才发布内存快照，失败保留上一次已提交配置。 */
  private write(document: McpJsonDocument): void {
    const normalized = validateNormalizedDocument(document)
    const directory = path.dirname(this.filePath)
    const temporaryPath = path.join(directory, `.${path.basename(this.filePath)}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`)
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
      fs.writeFileSync(temporaryPath, `${JSON.stringify(serializeMcpJsonDocument(normalized), null, 2)}\n`, {
        encoding: 'utf8', mode: 0o600, flag: 'wx',
      })
      if (process.platform !== 'win32') fs.chmodSync(temporaryPath, 0o600)
      fs.renameSync(temporaryPath, this.filePath)
      this.document = normalized
    } catch (error) {
      throw configError('Unable to write mcp.json', undefined, error)
    } finally {
      fs.rmSync(temporaryPath, { force: true })
    }
  }
}

/** 内存 Gateway 测试使用的凭据边界，避免测试创建配置文件副作用。 */
export class InMemoryMcpCredentialStore implements McpCredentialStore {
  private readonly values = new Map<string, Readonly<Record<string, string>>>()
  async get(serverId: string): Promise<Readonly<Record<string, string>> | null> {
    const values = this.values.get(serverId)
    return values ? { ...values } : null
  }
  async replace(serverId: string, values: Readonly<Record<string, string>>): Promise<void> {
    this.values.set(serverId, { ...values })
  }
  async remove(serverId: string): Promise<void> {
    this.values.delete(serverId)
  }
}

function cloneDocument(document: McpJsonDocument): McpJsonDocument {
  return { version: 1, mcpServers: Object.fromEntries(Object.entries(document.mcpServers).map(([id, server]) => [id, cloneServer(server)])) }
}

function emptyDocument(): McpJsonDocument {
  return { version: 1, mcpServers: Object.create(null) as McpJsonDocument['mcpServers'] }
}

/** 校验 mcp.json 磁盘结构，并转换为运行时分离凭据后的结构。 */
export function parseMcpJsonDocument(value: unknown): McpJsonDocument {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.mcpServers)) {
    throw configError('mcp.json must contain version=1 and an mcpServers object')
  }
  if (Object.keys(value).some((key) => key !== 'version' && key !== 'mcpServers')) throw configError('mcp.json contains an unknown field')
  const servers: Record<string, McpJsonServerConfig> = Object.create(null)
  for (const [serverId, raw] of Object.entries(value.mcpServers)) {
    validateServerId(serverId)
    if (!isPlainObject(raw)) throw configError(`MCP Server ${serverId} must be an object`)
    const hasUrl = Object.hasOwn(raw, 'url')
    const hasCommand = Object.hasOwn(raw, 'command')
    if (hasUrl === hasCommand) throw configError(`MCP Server ${serverId} must define exactly one of url or command`)
    const name = raw.name === undefined ? serverId : raw.name
    const enabled = raw.enabled === undefined ? true : raw.enabled
    if (typeof name !== 'string' || !name.trim() || typeof enabled !== 'boolean') throw configError(`MCP Server ${serverId} name or enabled state is invalid`)
    if (hasUrl) {
      assertOnlyKeys(raw, ['name', 'enabled', 'type', 'url', 'headers', 'protocol', 'oauth'], serverId)
      if (raw.type !== undefined && raw.type !== 'streamable_http') throw configError(`MCP Server ${serverId} type must be streamable_http`)
      if (raw.protocol !== undefined && !isMcpProtocolMode(raw.protocol)) throw configError(`MCP Server ${serverId} protocol is invalid`)
      const headers = validateStringMap(raw.headers ?? {}, `headers for ${serverId}`)
      const parsedOAuth = raw.oauth !== undefined ? parseMcpOAuthJsonEntry(raw.oauth, serverId) : undefined
      const transport: McpTransportConfig = {
        type: 'streamable-http',
        url: raw.url as string,
        headerKeys: Object.keys(headers),
        ...(raw.protocol === '2026-07-28' ? { protocol: raw.protocol as McpProtocolMode } : {}),
        ...(parsedOAuth ? { oauth: parsedOAuth.config } : {}),
      }
      validateTransport(transport)
      servers[serverId] = {
        name: name.trim(),
        enabled,
        transport,
        credentials: headers,
        ...(parsedOAuth?.clientSecret ? { oauthClientSecret: parsedOAuth.clientSecret } : {}),
      }
      continue
    }
    assertOnlyKeys(raw, ['name', 'enabled', 'command', 'args', 'env', 'protocol'], serverId)
    if (raw.protocol !== undefined && !isMcpProtocolMode(raw.protocol)) throw configError(`MCP Server ${serverId} protocol is invalid`)
    const args = raw.args ?? []
    if (typeof raw.command !== 'string' || !raw.command.trim() || !Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw configError(`MCP Server ${serverId} stdio command or args is invalid`)
    }
    const env = validateStringMap(raw.env ?? {}, `env for ${serverId}`)
    const transport: McpTransportConfig = {
      type: 'stdio',
      command: raw.command.trim(),
      args: [...args] as string[],
      environmentKeys: Object.keys(env),
      ...(raw.protocol === '2026-07-28' ? { protocol: raw.protocol as McpProtocolMode } : {}),
    }
    validateTransport(transport)
    servers[serverId] = { name: name.trim(), enabled, transport, credentials: env }
  }
  return { version: 1, mcpServers: servers }
}

function validateNormalizedDocument(document: McpJsonDocument): McpJsonDocument {
  if (document.version !== 1) throw configError('mcp.json version must be 1')
  for (const [serverId, server] of Object.entries(document.mcpServers)) validateNormalizedServer(serverId, server)
  return { version: 1, mcpServers: Object.fromEntries(Object.entries(document.mcpServers).map(([id, server]) => [id, cloneServer(server)])) }
}

function validateNormalizedServer(serverId: string, server: McpJsonServerConfig): void {
  validateServerId(serverId)
  if (!server.name.trim() || typeof server.enabled !== 'boolean') throw configError(`MCP Server ${serverId} state is invalid`)
  validateTransport(server.transport)
  validateCredentials(server.transport, server.credentials, true)
  if (server.oauthClientSecret !== undefined) {
    if (
      typeof server.oauthClientSecret !== 'string' ||
      !server.oauthClientSecret ||
      server.oauthClientSecret.length > 4096 ||
      server.transport.type !== 'streamable-http' ||
      !server.transport.oauth?.clientId
    ) {
      throw configError(`MCP Server ${serverId} oauth.clientSecret requires a Streamable HTTP server with oauth.clientId`)
    }
  }
}

/** 将规范化连接定义编码为 mcp.json 磁盘结构。 */
export function serializeMcpJsonDocument(document: McpJsonDocument): Record<string, unknown> {
  return {
    version: 1,
    mcpServers: Object.fromEntries(Object.entries(document.mcpServers).map(([serverId, server]) => {
      const common = {
        ...(server.name === serverId ? {} : { name: server.name }),
        enabled: server.enabled,
        ...(server.transport.protocol === '2026-07-28' ? { protocol: server.transport.protocol } : {}),
      }
      if (server.transport.type === 'stdio') {
        return [serverId, { ...common, command: server.transport.command, args: [...server.transport.args], env: { ...server.credentials } }]
      }
      const oauth = server.transport.oauth !== undefined
        ? {
            oauth: {
              ...serializeOAuthConfig(server.transport.oauth),
              ...(server.oauthClientSecret ? { clientSecret: server.oauthClientSecret } : {}),
            },
          }
        : {}
      return [serverId, { ...common, type: 'streamable_http', url: server.transport.url, headers: { ...server.credentials }, ...oauth }]
    })),
  }
}

function validateServerId(serverId: string): void {
  if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(serverId)) throw configError(`Invalid MCP Server id: ${serverId}`)
}

function validateTransport(transport: McpTransportConfig): void {
  if (transport.protocol !== undefined && !isMcpProtocolMode(transport.protocol)) {
    throw configError('MCP protocol must be auto or 2026-07-28')
  }
  if (transport.type === 'stdio') {
    if (!transport.command.trim() || transport.args.some((arg) => typeof arg !== 'string')) throw configError('MCP stdio transport is invalid')
    assertUniqueKeys(transport.environmentKeys, /^[A-Za-z_][A-Za-z0-9_]*$/)
    return
  }
  let url: URL
  try { url = new URL(transport.url) } catch { throw configError('MCP HTTP URL is invalid') }
  const loopback = url.hostname === 'localhost' || net.isIP(url.hostname) === 4 && url.hostname.startsWith('127.') || url.hostname === '::1' || url.hostname === '[::1]'
  if (url.username || url.password || url.hash || url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw configError('MCP HTTP URL must use HTTPS unless it targets loopback and must not contain credentials')
  }
  assertUniqueKeys(transport.headerKeys, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, true)
  if (transport.oauth !== undefined) {
    if (hasStaticAuthorizationHeader(transport.headerKeys)) {
      throw configError('Cannot combine static Authorization header with OAuth configuration')
    }
    validateMcpOAuthTransportConfig(transport.oauth)
  }
}

const LOOPBACK_CALLBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const OAUTH_TRANSPORT_KEYS = [
  'clientId',
  'callbackPort',
  'callbackUrl',
  'scope',
  'clientName',
  'authServerMetadataUrl',
  'authorizationEndpoint',
  'tokenEndpoint',
  'issuer',
] as const
const OAUTH_JSON_KEYS = [...OAUTH_TRANSPORT_KEYS, 'clientSecret'] as const

/** 校验并规范化外部 API 与 mcp.json 共用的非敏感 OAuth 配置。 */
export function normalizeMcpOAuthTransportConfig(value: unknown): McpOAuthTransportConfig {
  if (!isPlainObject(value)) throw configError('MCP oauth configuration must be an object')
  if (Object.keys(value).some((key) => !(OAUTH_TRANSPORT_KEYS as readonly string[]).includes(key))) {
    throw configError('MCP oauth configuration contains an unknown field')
  }
  const normalized: McpOAuthTransportConfig = {}
  if (value.clientId !== undefined) {
    if (typeof value.clientId !== 'string' || !value.clientId.trim() || value.clientId.trim().length > 512) {
      throw configError('MCP oauth.clientId must be a non-empty string up to 512 characters')
    }
    normalized.clientId = value.clientId.trim()
  }
  if (value.callbackPort !== undefined) {
    if (typeof value.callbackPort !== 'number' || !Number.isInteger(value.callbackPort) || value.callbackPort < 1 || value.callbackPort > 65535) {
      throw configError('MCP oauth.callbackPort must be an integer between 1 and 65535')
    }
    normalized.callbackPort = value.callbackPort
  }
  if (value.callbackUrl !== undefined) {
    if (typeof value.callbackUrl !== 'string' || !value.callbackUrl.trim()) {
      throw configError('MCP oauth.callbackUrl must be a valid loopback HTTP URL')
    }
    const trimmed = value.callbackUrl.trim()
    let parsed: URL
    try { parsed = new URL(trimmed) } catch { throw configError('MCP oauth.callbackUrl must be a valid loopback HTTP URL') }
    if (
      parsed.protocol !== 'http:' ||
      !LOOPBACK_CALLBACK_HOSTS.has(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw configError('MCP oauth.callbackUrl must be an http URL on localhost, 127.0.0.1, or [::1] without credentials, query, or fragment')
    }
    if (parsed.port && normalized.callbackPort !== undefined && Number(parsed.port) !== normalized.callbackPort) {
      throw configError('MCP oauth.callbackUrl and oauth.callbackPort specify different ports')
    }
    normalized.callbackUrl = trimmed
  }
  if (value.scope !== undefined) {
    if (typeof value.scope !== 'string' || !value.scope.trim() || value.scope.trim().length > 2048) {
      throw configError('MCP oauth.scope must be a non-empty string up to 2048 characters')
    }
    normalized.scope = value.scope.trim().replace(/\s+/g, ' ')
  }
  if (value.clientName !== undefined) {
    if (typeof value.clientName !== 'string' || !value.clientName.trim() || value.clientName.trim().length > 256) {
      throw configError('MCP oauth.clientName must be a non-empty string up to 256 characters')
    }
    normalized.clientName = value.clientName.trim()
  }
  if (value.authServerMetadataUrl !== undefined) {
    normalized.authServerMetadataUrl = validateOAuthEndpointUrl(value.authServerMetadataUrl, 'oauth.authServerMetadataUrl')
  }
  if (value.authorizationEndpoint !== undefined) {
    normalized.authorizationEndpoint = validateOAuthEndpointUrl(value.authorizationEndpoint, 'oauth.authorizationEndpoint')
  }
  if (value.tokenEndpoint !== undefined) {
    normalized.tokenEndpoint = validateOAuthEndpointUrl(value.tokenEndpoint, 'oauth.tokenEndpoint')
  }
  const hasAuthEndpoint = normalized.authorizationEndpoint !== undefined
  const hasTokenEndpoint = normalized.tokenEndpoint !== undefined
  if (hasAuthEndpoint !== hasTokenEndpoint) {
    throw configError('MCP oauth.authorizationEndpoint and oauth.tokenEndpoint must be configured together')
  }
  if (hasAuthEndpoint && normalized.authServerMetadataUrl !== undefined) {
    throw configError('MCP oauth.authServerMetadataUrl cannot be combined with manual oauth.authorizationEndpoint / oauth.tokenEndpoint')
  }
  if (hasAuthEndpoint && !normalized.clientId) {
    throw configError('Manual MCP OAuth endpoints require a pre-registered oauth.clientId')
  }
  if (value.issuer !== undefined) {
    if (!hasAuthEndpoint) {
      throw configError('MCP oauth.issuer is only allowed when manual authorizationEndpoint and tokenEndpoint are configured')
    }
    if (typeof value.issuer !== 'string' || !value.issuer.trim() || value.issuer.trim().length > 1024) {
      throw configError('MCP oauth.issuer must be a non-empty string up to 1024 characters')
    }
    normalized.issuer = value.issuer.trim()
  }
  return normalized
}

export function validateMcpOAuthTransportConfig(value: McpOAuthTransportConfig): void {
  normalizeMcpOAuthTransportConfig(value)
}

function parseMcpOAuthJsonEntry(
  raw: unknown,
  serverId: string,
): { config: McpOAuthTransportConfig; clientSecret?: string } {
  if (!isPlainObject(raw)) throw configError(`MCP Server ${serverId} oauth must be an object`)
  if (Object.keys(raw).some((key) => !(OAUTH_JSON_KEYS as readonly string[]).includes(key))) {
    throw configError(`MCP Server ${serverId} oauth contains an unknown field`)
  }
  const { clientSecret, ...rest } = raw
  const config = normalizeMcpOAuthTransportConfig(rest)
  let secret: string | undefined
  if (clientSecret !== undefined) {
    if (typeof clientSecret !== 'string' || clientSecret.length > 4096) {
      throw configError(`MCP Server ${serverId} oauth.clientSecret must be a string up to 4096 characters`)
    }
    if (clientSecret.length > 0) {
      if (!config.clientId) {
        throw configError(`MCP Server ${serverId} oauth.clientSecret requires oauth.clientId`)
      }
      secret = clientSecret
    }
  }
  return { config, ...(secret ? { clientSecret: secret } : {}) }
}

function validateOAuthEndpointUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw configError(`MCP ${field} must be a valid HTTPS or loopback HTTP URL`)
  }
  const trimmed = value.trim()
  let url: URL
  try { url = new URL(trimmed) } catch { throw configError(`MCP ${field} must be a valid HTTPS or loopback HTTP URL`) }
  const loopback = url.hostname === 'localhost' || (net.isIP(url.hostname) === 4 && url.hostname.startsWith('127.')) || url.hostname === '::1' || url.hostname === '[::1]'
  if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw configError(`MCP ${field} must use HTTPS (or loopback HTTP) and must not contain credentials or a fragment`)
  }
  return trimmed
}

function serializeOAuthConfig(oauth: McpOAuthTransportConfig): Record<string, unknown> {
  return {
    ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
    ...(oauth.callbackPort !== undefined ? { callbackPort: oauth.callbackPort } : {}),
    ...(oauth.callbackUrl ? { callbackUrl: oauth.callbackUrl } : {}),
    ...(oauth.scope ? { scope: oauth.scope } : {}),
    ...(oauth.clientName ? { clientName: oauth.clientName } : {}),
    ...(oauth.authServerMetadataUrl ? { authServerMetadataUrl: oauth.authServerMetadataUrl } : {}),
    ...(oauth.authorizationEndpoint ? { authorizationEndpoint: oauth.authorizationEndpoint } : {}),
    ...(oauth.tokenEndpoint ? { tokenEndpoint: oauth.tokenEndpoint } : {}),
    ...(oauth.issuer ? { issuer: oauth.issuer } : {}),
  }
}

function validateCredentials(transport: McpTransportConfig, value: unknown, allowEmpty = false): void {
  if (!isPlainObject(value) || Object.values(value).some((entry) => typeof entry !== 'string' || (!allowEmpty && !entry))) {
    throw configError('MCP credentials must be a string map')
  }
  const keys = credentialKeys(transport)
  if (Object.keys(value).some((key) => !keys.includes(key)) || (!allowEmpty && keys.some((key) => !value[key]))) {
    throw configError('MCP credential values must exactly match the configured field names')
  }
}

function validateStringMap(value: unknown, label: string): Record<string, string> {
  if (!isPlainObject(value) || Object.values(value).some((entry) => typeof entry !== 'string')) throw configError(`${label} must be a string map`)
  return { ...value } as Record<string, string>
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], serverId: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw configError(`Unknown MCP Server field for ${serverId}`)
}

function assertUniqueKeys(keys: readonly string[], pattern: RegExp, caseInsensitive = false): void {
  const normalized = caseInsensitive ? keys.map((key) => key.toLowerCase()) : keys
  if (new Set(normalized).size !== keys.length || keys.some((key) => !pattern.test(key))) throw configError('MCP credential field names are invalid or duplicated')
}

function credentialKeys(transport: McpTransportConfig): readonly string[] {
  return transport.type === 'stdio' ? transport.environmentKeys : transport.headerKeys
}

function cloneServer(server: McpJsonServerConfig): McpJsonServerConfig {
  return {
    name: server.name,
    enabled: server.enabled,
    transport: cloneTransport(server.transport),
    credentials: { ...server.credentials },
    ...(server.oauthClientSecret ? { oauthClientSecret: server.oauthClientSecret } : {}),
  }
}

function cloneTransport(transport: McpTransportConfig): McpTransportConfig {
  return transport.type === 'stdio'
    ? { ...transport, args: [...transport.args], environmentKeys: [...transport.environmentKeys] }
    : {
        ...transport,
        headerKeys: [...transport.headerKeys],
        ...(transport.oauth !== undefined ? { oauth: normalizeMcpOAuthTransportConfig(transport.oauth) } : {}),
      }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function configError(message: string, code: string = GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, cause?: unknown): Error & { code: string } {
  const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & { code: string }
  error.code = code
  return error
}
