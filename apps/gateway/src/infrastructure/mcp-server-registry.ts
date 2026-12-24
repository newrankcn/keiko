import { createHash } from 'node:crypto'
import { hasStaticAuthorizationHeader, type McpLiveToolState, type McpRunSnapshot, type McpServer, type McpStore, type McpToolDescriptor, type McpTransportConfig } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { fingerprintMcpServerConfig } from '@keiko/mcp-runtime'
import type { McpJsonConfigStore} from './mcp-config-store.js';
import { type McpJsonServerConfig } from './mcp-config-store.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'

interface RegistryEntry {
  server: McpServer
  tools: readonly McpToolDescriptor[]
}

/** 显式重载 mcp.json 的差异摘要；服务层据此在准入锁外退役连接、清理 OAuth 并发现目录。 */
export interface McpReloadDiff {
  added: readonly string[]
  updated: readonly string[]
  removed: readonly string[]
  /** 需要退役现有连接的 Server：被移除、配置指纹变化或从启用变为禁用。 */
  retireServerIds: readonly string[]
  /** 需要清理 OAuth 运行态的 Server：被移除、OAuth 关键配置失效或清除 clientSecret。 */
  invalidateOAuthServerIds: readonly string[]
}

/** mcp.json 的已加载配置与内存目录；配置修改、目录替换和 Run 准入共享串行边界。 */
export class McpServerRegistry implements McpStore {
  private readonly entries = new Map<string, RegistryEntry>()
  private lastTimestamp = 0

  constructor(
    private readonly config: McpJsonConfigStore,
    private readonly coordinator: StorageCoordinator,
    private readonly assertServerUnused: (serverId: string) => Promise<void>,
  ) {
    config.ensure()
    for (const [id, server] of Object.entries(config.listServers())) {
      this.entries.set(id, this.createEntry(id, server))
    }
  }

  /** 仅供管理与连接装配读取已加载配置，凭据不得交给对外 DTO。 */
  getConfiguration(serverId: string): McpJsonServerConfig | null {
    return this.config.getServer(serverId)
  }

  /** 凭据与执行指纹在同一同步快照内核对，拒绝把新凭据用于旧配置。 */
  async get(serverId: string, configFingerprint?: string): Promise<Readonly<Record<string, string>> | null> {
    const entry = this.entries.get(serverId)
    if (!entry) {
      if (configFingerprint !== undefined) throw failure(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
      return null
    }
    if (configFingerprint !== undefined && entry.server.configFingerprint !== configFingerprint) {
      throw failure(GATEWAY_ERROR_CODES.MCP_TOOL_CHANGED, 'MCP server configuration changed')
    }
    const credentials = this.config.getServer(serverId)?.credentials
    if (!credentials) return null
    return Object.fromEntries(Object.entries(credentials).filter(([, value]) => value.length > 0))
  }

  /** 读取预注册 OAuth Client Secret；提供执行指纹时必须核对同一配置。 */
  async getOAuthClientSecret(serverId: string, configFingerprint?: string): Promise<string | undefined> {
    const entry = this.entries.get(serverId)
    if (!entry) {
      if (configFingerprint !== undefined) throw failure(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
      return undefined
    }
    if (configFingerprint !== undefined && entry.server.configFingerprint !== configFingerprint) {
      throw failure(GATEWAY_ERROR_CODES.MCP_TOOL_CHANGED, 'MCP server configuration changed')
    }
    const secret = this.config.getServer(serverId)?.oauthClientSecret
    return secret && secret.length > 0 ? secret : undefined
  }

  /** 返回非敏感配置和目录状态的副本，不让调用方修改登记对象。 */
  async getServer(serverId: string): Promise<McpServer | null> {
    const entry = this.entries.get(serverId)
    return entry ? structuredClone(entry.server) : null
  }

  /** 按文件登记顺序返回当前配置，不包含凭据正文。 */
  async listServers(): Promise<readonly McpServer[]> {
    return [...this.entries.values()].map(({ server }) => structuredClone(server))
  }

  /** 新建或按配置摘要更新；文件替换失败时不发布新配置或目录状态。 */
  commitServer(serverId: string, configuration: McpJsonServerConfig, expectedVersion?: number): Promise<McpServer> {
    return this.withAdmission(async () => {
      const current = this.entries.get(serverId)
      if (expectedVersion === undefined) {
        if (current) throw failure(GATEWAY_ERROR_CODES.MCP_SERVER_CONFLICT, 'MCP server id already exists')
      } else if (!current || current.server.version !== expectedVersion) {
        throw failure(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, 'MCP server version conflict')
      }
      const keys = configuration.transport.type === 'stdio'
        ? configuration.transport.environmentKeys : configuration.transport.headerKeys
      const supportsOAuthSecret = configuration.transport.type === 'streamable-http' && Boolean(configuration.transport.oauth?.clientId)
      const oauthClientSecret = supportsOAuthSecret && configuration.oauthClientSecret
        ? configuration.oauthClientSecret
        : undefined
      const normalized: McpJsonServerConfig = {
        ...configuration,
        transport: configuration.transport.type === 'stdio'
          ? { ...configuration.transport, command: configuration.transport.command.trim() } : configuration.transport,
        credentials: Object.fromEntries(keys.map((key) => [key, configuration.credentials[key] ?? ''])),
        oauthClientSecret,
      }
      const next = this.createEntry(serverId, normalized, current)
      this.config.writeServer(serverId, normalized)
      this.entries.set(serverId, next)
      return structuredClone(next.server)
    })
  }

  /**
   * 在共享准入内读取磁盘 mcp.json 并原子切换内存配置与目录。
   * 磁盘校验失败或移除项仍被活跃 Run 引用时保持原状态不变。
   */
  reload(): Promise<McpReloadDiff> {
    return this.withAdmission(async () => {
      const document = this.config.readFromDisk()
      const nextConfigs = document.mcpServers
      const removed = [...this.entries.keys()].filter((serverId) => !Object.hasOwn(nextConfigs, serverId))
      for (const serverId of removed) await this.assertServerUnused(serverId)

      const added: string[] = []
      const updated: string[] = []
      const retireServerIds: string[] = []
      const invalidateOAuthServerIds: string[] = [...removed]
      const nextEntries = new Map<string, RegistryEntry>()

      for (const [serverId, configuration] of Object.entries(nextConfigs)) {
        const previous = this.entries.get(serverId)
        const configFingerprint = fingerprintMcpServerConfig(
          configuration.transport,
          configuration.credentials,
          configuration.oauthClientSecret,
        )
        if (previous) {
          const sameConfig = previous.server.configFingerprint === configFingerprint
          if (sameConfig && previous.server.name === configuration.name && previous.server.enabled === configuration.enabled) {
            // 配置与元信息完全一致时保留原登记对象，避免 updatedAt 与目录状态无意义抖动。
            nextEntries.set(serverId, previous)
            continue
          }
          updated.push(serverId)
          const previousSecret = this.config.getServer(serverId)?.oauthClientSecret
          if (!sameConfig || (previous.server.enabled && !configuration.enabled)) retireServerIds.push(serverId)
          if (
            shouldInvalidateMcpOAuthState(previous.server.transport, configuration.transport) ||
            (previousSecret !== undefined && configuration.oauthClientSecret === undefined)
          ) {
            invalidateOAuthServerIds.push(serverId)
          }
          nextEntries.set(serverId, this.createEntry(serverId, configuration, previous))
          continue
        }
        added.push(serverId)
        nextEntries.set(serverId, this.createEntry(serverId, configuration))
      }

      this.config.commitLoadedDocument(document)
      this.entries.clear()
      for (const [serverId, entry] of nextEntries) this.entries.set(serverId, entry)
      return { added, updated, removed, retireServerIds, invalidateOAuthServerIds }
    })
  }

  /** 在 Run 准入门禁内复核全部 Agent 引用，再提交文件删除；不保存删除中间态。 */
  removeServer(serverId: string, expectedVersion: number): Promise<void> {
    return this.withAdmission(async () => {
      const current = this.entries.get(serverId)
      if (!current) throw failure(GATEWAY_ERROR_CODES.MCP_SERVER_NOT_FOUND, 'MCP server not found')
      if (current.server.version !== expectedVersion) {
        throw failure(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, 'MCP server version conflict')
      }
      await this.assertServerUnused(serverId)
      this.config.deleteServer(serverId)
      this.entries.delete(serverId)
    })
  }

  /** 只提交仍属于当前配置与目录代际的发现结果，工具与目录状态一并替换。 */
  replaceCatalog(params: Parameters<McpStore['replaceCatalog']>[0]): Promise<boolean> {
    return this.withAdmission(async () => {
      const entry = this.entries.get(params.serverId)
      if (!entry || entry.server.version !== params.expectedVersion ||
          entry.server.updatedAt !== params.expectedUpdatedAt ||
          entry.server.catalogStatus !== params.expectedCatalogStatus ||
          entry.server.configFingerprint !== params.configFingerprint) return false
      this.entries.set(params.serverId, {
        server: {
          ...entry.server,
          catalogStatus: 'fresh',
          catalogConfigFingerprint: params.configFingerprint,
          catalogHash: params.catalogHash,
          updatedAt: this.nextTimestamp(),
        },
        tools: structuredClone(params.tools),
      })
      return true
    })
  }

  /** 忽略旧连接身份的迟到通知；重启后目录从 missing 开始重建。 */
  markCatalogStale(
    serverId: string,
    expected?: Readonly<Pick<McpServer, 'catalogConfigFingerprint' | 'catalogHash'>>,
  ): Promise<boolean> {
    return this.withAdmission(async () => {
      const entry = this.entries.get(serverId)
      if (!entry || expected && (
        entry.server.catalogConfigFingerprint !== expected.catalogConfigFingerprint ||
        entry.server.catalogHash !== expected.catalogHash
      )) return false
      entry.server = { ...entry.server, catalogStatus: 'stale', updatedAt: this.nextTimestamp() }
      return true
    })
  }

  /** 读取内存工具目录副本；未发现或已删除的 Server 返回空列表。 */
  async listTools(serverId: string): Promise<readonly McpToolDescriptor[]> {
    return structuredClone(this.entries.get(serverId)?.tools ?? [])
  }

  /** 按上游原始工具名查找当前目录，缺失时返回 null。 */
  async getTool(serverId: string, toolName: string): Promise<McpToolDescriptor | null> {
    const tool = this.entries.get(serverId)?.tools.find((candidate) => candidate.name === toolName)
    return tool ? structuredClone(tool) : null
  }

  /** 在共享准入中同时读取配置与工具，供物理分发前复核。 */
  getLiveToolState(serverId: string, toolName: string): Promise<McpLiveToolState> {
    return this.withAdmission(async () => {
      const entry = this.entries.get(serverId)
      return {
        server: entry ? structuredClone(entry.server) : null,
        tool: structuredClone(entry?.tools.find((tool) => tool.name === toolName) ?? null),
      }
    })
  }

  /** 调用方已持有 Run 创建门禁；同步复核配置、目录和全部工具，禁止嵌套加锁。 */
  assertRunSnapshotCurrent(snapshot: McpRunSnapshot | undefined): void {
    for (const expected of snapshot?.servers ?? []) {
      const entry = this.entries.get(expected.serverId)
      if (!entry || !entry.server.enabled || entry.server.catalogStatus !== 'fresh' ||
          !entry.server.catalogHash || entry.server.configFingerprint !== expected.configFingerprint ||
          entry.server.catalogConfigFingerprint !== expected.configFingerprint ||
          expected.tools.some((tool) => !entry.tools.some(
            (actual) => actual.name === tool.name && actual.schemaHash === tool.schemaHash,
          ))) {
        throw failure(GATEWAY_ERROR_CODES.MCP_VERSION_CONFLICT, `MCP snapshot changed for ${expected.serverId}`)
      }
    }
  }

  /** 只有内存目录和登记时间可变；配置/凭据身份从实际内容派生，重启后保持稳定。 */
  private createEntry(id: string, configuration: McpJsonServerConfig, previous?: RegistryEntry): RegistryEntry {
    const configFingerprint = fingerprintMcpServerConfig(
      configuration.transport,
      configuration.credentials,
      configuration.oauthClientSecret,
    )
    const unchanged = previous !== undefined && previous.server.configFingerprint === configFingerprint
    const timestamp = this.nextTimestamp()
    const credentials = Object.entries(configuration.credentials).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    const hasSecretMaterial = credentials.some(([, value]) => value.length > 0) || Boolean(configuration.oauthClientSecret)
    const credentialPayload = configuration.oauthClientSecret
      ? JSON.stringify([credentials, configuration.oauthClientSecret])
      : JSON.stringify(credentials)
    return {
      server: {
        id,
        name: configuration.name,
        enabled: configuration.enabled,
        transport: structuredClone(configuration.transport),
        configFingerprint,
        credentialVersion: hasSecretMaterial ? revision(credentialPayload) : 0,
        catalogStatus: unchanged ? previous.server.catalogStatus : 'missing',
        ...(unchanged && previous.server.catalogConfigFingerprint ? { catalogConfigFingerprint: previous.server.catalogConfigFingerprint } : {}),
        ...(unchanged && previous.server.catalogHash ? { catalogHash: previous.server.catalogHash } : {}),
        version: revision(JSON.stringify([configuration.name, configuration.enabled, configFingerprint])),
        createdAt: previous?.server.createdAt ?? timestamp,
        updatedAt: timestamp,
      },
      tools: unchanged ? previous.tools : [],
    }
  }

  private nextTimestamp(): string {
    this.lastTimestamp = Math.max(Date.now(), this.lastTimestamp + 1)
    return new Date(this.lastTimestamp).toISOString()
  }

  private withAdmission<T>(operation: () => Promise<T>): Promise<T> {
    return this.coordinator.withAdmission(() => {
      this.coordinator.assertAdmissionHealthy()
      return operation()
    })
  }
}

/** 判定 Transport 变更是否使已保存的 OAuth 令牌、DCR 客户端或发现缓存失效。 */
export function shouldInvalidateMcpOAuthState(previous: McpTransportConfig, next: McpTransportConfig): boolean {
  if (previous.type !== 'streamable-http') return false
  if (next.type !== 'streamable-http') return true
  if (hasStaticAuthorizationHeader(next.headerKeys)) return true
  if (new URL(previous.url).toString() !== new URL(next.url).toString()) return true
  if (previous.oauth !== undefined && next.oauth === undefined) return true
  const prevOAuth = previous.oauth
  const nextOAuth = next.oauth
  return (
    prevOAuth?.clientId !== nextOAuth?.clientId ||
    prevOAuth?.authServerMetadataUrl !== nextOAuth?.authServerMetadataUrl ||
    prevOAuth?.authorizationEndpoint !== nextOAuth?.authorizationEndpoint ||
    prevOAuth?.tokenEndpoint !== nextOAuth?.tokenEndpoint ||
    prevOAuth?.issuer !== nextOAuth?.issuer
  )
}

/** 数值版本仅作相等性比较；完整执行身份始终使用 256 位配置摘要。 */
function revision(value: string): number {
  return Number.parseInt(createHash('sha256').update(value).digest('hex').slice(0, 12), 16) + 1
}

function failure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
