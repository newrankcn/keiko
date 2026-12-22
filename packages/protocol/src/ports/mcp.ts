import type {
  McpLiveToolState,
  McpOAuthStoredState,
  McpRunSnapshot,
  McpServer,
  McpToolDescriptor,
  McpToolHandle,
  McpToolSearchResult,
} from '../domain/mcp.js'

/** 已加载 MCP 配置与内存 Catalog 的访问端口；不持久化工具目录。 */
export interface McpStore {
  getServer(serverId: string): Promise<McpServer | null>
  listServers(): Promise<readonly McpServer[]>
  /** 只接受同一配置与目录代际的发现结果；迟到结果不得覆盖新状态。 */
  replaceCatalog(params: {
    serverId: string
    expectedVersion: number
    expectedUpdatedAt: string
    expectedCatalogStatus: McpServer['catalogStatus']
    tools: readonly McpToolDescriptor[]
    catalogHash: string
    configFingerprint: string
  }): Promise<boolean>
  /** 仅在可选的 Catalog 执行身份仍匹配时失效缓存，忽略旧连接代际的迟到通知。 */
  markCatalogStale(
    serverId: string,
    expected?: Readonly<Pick<McpServer, 'catalogConfigFingerprint' | 'catalogHash'>>,
  ): Promise<boolean>
  listTools(serverId: string): Promise<readonly McpToolDescriptor[]>
  getTool(serverId: string, toolName: string): Promise<McpToolDescriptor | null>
  /** 在共享准入内读取同一内存快照，避免混入配置或 Catalog 更新。 */
  getLiveToolState(serverId: string, toolName: string): Promise<McpLiveToolState>
}

/** 运行期按 Run 快照提供 MCP Tool 的目录端口。 */
export interface ToolCatalogPort {
  listForRun(snapshot: McpRunSnapshot): Promise<readonly McpToolHandle[]>
  search(snapshot: McpRunSnapshot, query: string, limit?: number): Promise<readonly McpToolSearchResult[]>
  deriveVersion(serverId: string, toolName: string): Promise<string | null>
  validateForCall(snapshot: McpRunSnapshot, canonicalName: string): Promise<void>
}

/** Run 创建时按当前启用的 Server 生成不含凭据的 MCP 快照。 */
export interface McpSnapshotProvider {
  createSnapshot(): Promise<McpRunSnapshot | undefined>
}

/** MCP 凭据文件的非持久化值边界；调用方不得把返回值写入日志或快照。 */
export interface McpCredentialStore {
  /** 提供执行指纹时必须核对同一配置，禁止把新凭据用于旧连接配置。 */
  get(serverId: string, configFingerprint?: string): Promise<Readonly<Record<string, string>> | null>
  replace(serverId: string, values: Readonly<Record<string, string>>): Promise<void>
  remove(serverId: string): Promise<void>
  /** 读取预注册 OAuth Client Secret；提供执行指纹时必须核对同一配置。 */
  getOAuthClientSecret?(serverId: string, configFingerprint?: string): Promise<string | undefined>
}

/** MCP OAuth 运行态（Token、DCR 客户端与发现缓存）的持久化边界，与静态 mcp.json 分离。 */
export interface McpOAuthStore {
  load(serverId: string): Promise<McpOAuthStoredState | undefined>
  save(serverId: string, state: McpOAuthStoredState): Promise<void>
  remove(serverId: string): Promise<void>
  /** 同一 Server 的刷新与清理互斥锁，防止并发轮换 refresh_token 导致授权失效。 */
  withRefreshLock<T>(serverId: string, fn: () => Promise<T>): Promise<T>
  /** 提取待脱敏的 OAuth 秘密值集合（access_token / refresh_token / id_token / client_secret）。 */
  getSecretValues(serverId: string): Promise<readonly string[]>
}
