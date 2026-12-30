import type { ToolDefinition, ToolResult, ToolResultContent } from './tool.js'
import type { ToolContext } from '../ports/tool.js'

/** MCP 客户端协议协商模式；auto 先执行 initialize 并在被拒时降级 2026-07-28，2026-07-28 直接使用无状态协议。 */
export const MCP_PROTOCOL_MODES = ['auto', '2026-07-28'] as const
export type McpProtocolMode = (typeof MCP_PROTOCOL_MODES)[number]

/** 校验外部输入的 MCP 协议模式；不接受未知字符串或空值。 */
export function isMcpProtocolMode(value: unknown): value is McpProtocolMode {
  return value === 'auto' || value === '2026-07-28'
}

/** Streamable HTTP MCP Server 的非敏感 OAuth 配置；clientSecret 明文只存在于凭据存储，不进入此类型。 */
export interface McpOAuthTransportConfig {
  /** 预注册客户端 ID；省略时使用 DCR 动态客户端注册。 */
  clientId?: string
  /** 固定本机 loopback 回调端口（1–65535）；省略时优先复用已注册客户端端口或自动分配空闲端口。 */
  callbackPort?: number
  /** 预注册的本机 loopback 回调 URI（仅限 http://localhost / 127.0.0.1 / [::1]，不含 query/fragment）。 */
  callbackUrl?: string
  /** 请求的 OAuth Scope（空格分隔）；省略时沿用服务端通告或默认 Scope。 */
  scope?: string
  /** DCR 动态注册使用的客户端名称；省略时默认 "Keiko"。 */
  clientName?: string
  /** 自定义授权服务器元数据文档 URL（仅限 HTTPS 或回环 HTTP）；与手动端点互斥。 */
  authServerMetadataUrl?: string
  /** 手动指定的 OAuth 授权端点（仅限 HTTPS 或回环 HTTP）；须与 tokenEndpoint 成对配置并搭配 clientId。 */
  authorizationEndpoint?: string
  /** 手动指定的 OAuth 令牌端点（仅限 HTTPS 或回环 HTTP）；须与 authorizationEndpoint 成对配置并搭配 clientId。 */
  tokenEndpoint?: string
  /** 手动端点模式下的预期授权服务器 Issuer（用于 RFC 9207 iss 核验）；省略时默认取 authorizationEndpoint 的 origin。 */
  issuer?: string
}

/** 检查 HTTP Header 键集合是否包含静态 Authorization 头（大小写不敏感）。 */
export function hasStaticAuthorizationHeader(headerKeys: readonly string[]): boolean {
  return headerKeys.some((key) => key.toLowerCase() === 'authorization')
}

/** MCP Server 的非敏感 OAuth 授权状态。 */
export type McpOAuthStatus =
  | 'not_configured'
  | 'authorization_required'
  | 'authorizing'
  | 'authorized'

/** MCP Server 的非敏感 OAuth 摘要视图；严禁包含任何 Token 或 clientSecret 明文。 */
export interface McpOAuthStateSummary {
  /** 是否允许使用 OAuth（仅 streamable-http 且未配置静态 Authorization Header 时为 true）。 */
  supported: boolean
  /** 是否在 mcp.json 中显式配置了 oauth 区块。 */
  configured: boolean
  /** 当前授权状态。 */
  status: McpOAuthStatus
  /** 是否已保存预注册 clientSecret（永不返回明文）。 */
  hasClientSecret: boolean
  /** 本地是否存在已授予的访问令牌。 */
  hasTokens: boolean
  /** 本地是否持有可供后台续期的 refresh_token。 */
  hasRefreshToken: boolean
  /** 当前访问令牌过期时间（ISO-8601）；服务端未声明 expires_in 时省略。 */
  expiresAt?: string
  /** 已授予的 OAuth Scope（空格分隔）；未知时省略。 */
  scope?: string
  /** 授权服务器 Issuer 标识（非敏感，便于排查）。 */
  issuer?: string
  /** 最近一次 401/403 质询或授权失败的脱敏摘要。 */
  lastError?: string
}

/** 持久化在私有文件中的 OAuth 令牌结构；明文禁止进入 DTO、快照或日志。 */
export interface McpOAuthTokens {
  access_token: string
  token_type: string
  expires_in?: number
  scope?: string
  refresh_token?: string
  id_token?: string
}

/** 持久化在私有文件中的 OAuth 客户端信息（含 DCR 返回元数据）。 */
export interface McpOAuthClientInformation {
  client_id: string
  client_secret?: string
  client_id_issued_at?: number
  client_secret_expires_at?: number
  redirect_uris?: string[]
  token_endpoint_auth_method?: string
  grant_types?: string[]
  response_types?: string[]
  application_type?: string
  client_name?: string
  [key: string]: unknown
}

/** 持久化在私有文件中的 OAuth 服务端元数据发现缓存。 */
export interface McpOAuthDiscoveryState {
  authorizationServerUrl: string
  authorizationServerMetadata?: Record<string, unknown>
  resourceMetadata?: Record<string, unknown>
  resourceMetadataUrl?: string
}

/** 单个 MCP Server 的 OAuth 运行态记录；仅保存在独立私有文件中，严禁暴露到外部 DTO。 */
export interface McpOAuthStoredState {
  serverUrl: string
  clientInformation?: McpOAuthClientInformation
  tokens?: McpOAuthTokens
  /** Access Token 过期时间戳（毫秒 epoch）。 */
  tokensExpireAt?: number
  codeVerifier?: string
  oauthState?: string
  discovery?: McpOAuthDiscoveryState
}

/** MCP Server 支持的传输配置；凭据值只存在于凭据存储，不进入此类型。 */
export type McpTransportConfig =
  | {
      type: 'stdio'
      command: string
      args: readonly string[]
      environmentKeys: readonly string[]
      /** 协议协商模式；省略时等价 auto。 */
      protocol?: McpProtocolMode
    }
  | {
      type: 'streamable-http'
      url: string
      headerKeys: readonly string[]
      /** 协议协商模式；省略时等价 auto。 */
      protocol?: McpProtocolMode
      /** 显式 OAuth 2.1 客户端配置；省略时仍允许无静态 Authorization 头的服务在 401 时触发 OAuth 授权。 */
      oauth?: McpOAuthTransportConfig
    }

/** MCP Server 的非敏感管理状态。 */
export interface McpServer {
  id: string
  name: string
  enabled: boolean
  transport: McpTransportConfig
  /** 实际连接配置与凭据的稳定摘要；不得包含凭据正文。 */
  configFingerprint: string
  /** 凭据内容摘要的数值编码，只用于执行身份比对，不是递增计数。 */
  credentialVersion: number
  catalogStatus: 'missing' | 'fresh' | 'stale'
  catalogConfigFingerprint?: string
  catalogHash?: string
  /** 配置内容摘要的数值编码，管理更新仅比较相等性。 */
  version: number
  /** 本次进程装配或登记时间；Catalog 与时间状态不持久化。 */
  createdAt: string
  updatedAt: string
}

/** 最近一次成功发现并通过宿主校验的 MCP Tool 定义。 */
export interface McpToolDescriptor {
  serverId: string
  name: string
  canonicalName: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
  schemaHash: string
  annotations?: Record<string, unknown>
  discoveredAt: string
}

/** 物理调用前在同一准入边界读取的内存 Server 与 Tool 状态。 */
export interface McpLiveToolState {
  server: McpServer | null
  tool: McpToolDescriptor | null
}

/** 本次执行在内存中使用的 MCP 依赖，不包含任何凭据值，恢复重新装配。 */
export interface McpRunSnapshot {
  version: 1
  servers: readonly {
    serverId: string
    configFingerprint: string
    tools: readonly {
      name: string
      canonicalName: string
      schemaHash: string
    }[]
  }[]
}

/** MCP 目录检索返回的最小结果；完整 Schema 只在工具被激活后进入模型上下文。 */
export interface McpToolSearchResult {
  serverId: string
  name: string
  canonicalName: string
  title?: string
  description: string
  /** 是否可直接声明为模型工具；为 false 时仅可通过 Code Mode 调用。 */
  directDeclarable?: boolean
}

/** MCP 调用的执行结果；结果正文必须已由 Runtime 做大小限制和内容归一化。 */
export interface McpExecutionResult {
  result: ToolResult
  /** 只供活动 Pi 会话消费；持久化层只保存 result 的文本投影。 */
  content?: readonly ToolResultContent[]
  /** SDK 明确报告请求已发出时为 true；不得替代 SQLite running 边界。 */
  dispatched: boolean
  /** 大结构化结果暂存句柄；只有工具结果事务成功后才可交付引用。 */
  stagedFiles?: readonly import('./sandbox.js').StagedSandboxFileRef[]
}

/** MCP Tool 的两阶段调用句柄，供 PiToolRuntime 编排审批与持久化时序。 */
export interface McpToolHandle {
  readonly definition: ToolDefinition
  readonly version: string
  readonly descriptor: McpToolDescriptor
  /** 是否可直接声明为模型工具；为 false 时仅暴露给 Code Mode，不加入活动直调工具集。 */
  readonly directDeclarable?: boolean
  prepare(input: unknown, context: ToolContext): Promise<PreparedMcpCall>
}

/** 已完成连接、队列和 Catalog 校验但尚未发送 tools/call 的句柄。 */
export interface PreparedMcpCall {
  readonly serverId: string
  readonly credentialVersion: number
  readonly configFingerprint: string
  /** 确认收到并选定本地文件交付时通知宿主；后续取消不能误报远端结果未知。 */
  dispatch(outputSecrets?: readonly string[], onFileDelivery?: () => void): Promise<McpExecutionResult>
  dispose(): Promise<void> | void
}

/** 发现与运行期 Catalog 校验共用的宿主硬上限。 */
export interface McpCatalogLimits {
  maxMessageBytes: number
  maxPages: number
  maxTools: number
  maxCatalogBytes: number
  maxToolSchemaBytes: number
  maxToolDescriptionBytes: number
  maxSchemaDepth: number
}

export const DEFAULT_MCP_CATALOG_LIMITS: McpCatalogLimits = {
  maxMessageBytes: 4 * 1024 * 1024,
  maxPages: 100,
  maxTools: 512,
  maxCatalogBytes: 4 * 1024 * 1024,
  maxToolSchemaBytes: 256 * 1024,
  maxToolDescriptionBytes: 16 * 1024,
  maxSchemaDepth: 64,
}

/** 由本次执行装配的配置指纹与 Schema Hash 离线派生工具版本。 */
export function deriveMcpToolVersion(configFingerprint: string, schemaHash: string): string {
  return `mcp:${configFingerprint}:${schemaHash}`
}
