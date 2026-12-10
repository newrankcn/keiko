import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { isMcpProtocolMode, type McpCredentialStore, type McpProtocolMode, type McpTransportConfig } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

/** mcp.json 中单个 Server 的规范化结果；文件本身使用扁平传输结构。 */
export interface McpJsonServerConfig {
  name: string
  enabled: boolean
  transport: McpTransportConfig
  credentials: Readonly<Record<string, string>>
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

  /** 首次读取并校验 v1 配置，之后返回已加载快照；手工修改文件需重启生效。 */
  read(): McpJsonDocument {
    if (this.document) return cloneDocument(this.document)
    if (!fs.existsSync(this.filePath)) {
      this.document = emptyDocument()
      return cloneDocument(this.document)
    }
    try {
      const stat = fs.lstatSync(this.filePath)
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw configError('MCP config path is not a private regular file')
      }
      const directoryStat = fs.lstatSync(path.dirname(this.filePath))
      if (!directoryStat.isDirectory() || (process.platform !== 'win32' && (directoryStat.mode & 0o077) !== 0)) {
        throw configError('MCP config directory is not private')
      }
      this.document = parseMcpJsonDocument(JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown)
      return cloneDocument(this.document)
    } catch (error) {
      if ((error as { code?: string }).code === GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID) throw error
      throw configError('MCP config file is corrupted or cannot be read', undefined, error)
    }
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

  /** 写入 Server 配置，并按新 Transport 键集合保留已有凭据值。 */
  writeServer(serverId: string, config: Omit<McpJsonServerConfig, 'credentials'> & { credentials?: Readonly<Record<string, string>> }): void {
    validateServerId(serverId)
    const document = this.read()
    const current = document.mcpServers[serverId]
    const keys = credentialKeys(config.transport)
    const source = { ...(current?.credentials ?? {}), ...(config.credentials ?? {}) }
    const credentials = Object.fromEntries(keys.map((key) => [key, source[key] ?? '']))
    const next: McpJsonServerConfig = {
      name: config.name,
      enabled: config.enabled,
      transport: cloneTransport(config.transport),
      credentials,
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
      assertOnlyKeys(raw, ['name', 'enabled', 'type', 'url', 'headers', 'protocol'], serverId)
      if (raw.type !== undefined && raw.type !== 'streamable_http') throw configError(`MCP Server ${serverId} type must be streamable_http`)
      if (raw.protocol !== undefined && !isMcpProtocolMode(raw.protocol)) throw configError(`MCP Server ${serverId} protocol is invalid`)
      const headers = validateStringMap(raw.headers ?? {}, `headers for ${serverId}`)
      const transport: McpTransportConfig = {
        type: 'streamable-http',
        url: raw.url as string,
        headerKeys: Object.keys(headers),
        ...(raw.protocol === '2026-07-28' ? { protocol: raw.protocol as McpProtocolMode } : {}),
      }
      validateTransport(transport)
      servers[serverId] = { name: name.trim(), enabled, transport, credentials: headers }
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
      return [serverId, server.transport.type === 'stdio'
        ? { ...common, command: server.transport.command, args: [...server.transport.args], env: { ...server.credentials } }
        : { ...common, type: 'streamable_http', url: server.transport.url, headers: { ...server.credentials } }]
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
  return { name: server.name, enabled: server.enabled, transport: cloneTransport(server.transport), credentials: { ...server.credentials } }
}

function cloneTransport(transport: McpTransportConfig): McpTransportConfig {
  return transport.type === 'stdio'
    ? { ...transport, args: [...transport.args], environmentKeys: [...transport.environmentKeys] }
    : { ...transport, headerKeys: [...transport.headerKeys] }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function configError(message: string, code: string = GATEWAY_ERROR_CODES.MCP_CONFIG_INVALID, cause?: unknown): Error & { code: string } {
  const error = new Error(message, cause instanceof Error ? { cause } : undefined) as Error & { code: string }
  error.code = code
  return error
}
