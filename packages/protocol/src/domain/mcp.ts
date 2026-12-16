import type { ToolDefinition, ToolResult, ToolResultContent } from './tool.js'
import type { ToolContext } from '../ports/tool.js'

/** MCP 客户端协议协商模式；auto 先执行 initialize 并在被拒时降级 2026-07-28，2026-07-28 直接使用无状态协议。 */
export const MCP_PROTOCOL_MODES = ['auto', '2026-07-28'] as const
export type McpProtocolMode = (typeof MCP_PROTOCOL_MODES)[number]

/** 校验外部输入的 MCP 协议模式；不接受未知字符串或空值。 */
export function isMcpProtocolMode(value: unknown): value is McpProtocolMode {
  return value === 'auto' || value === '2026-07-28'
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
  dispatch(outputSecrets?: readonly string[]): Promise<McpExecutionResult>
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
