import crypto from 'node:crypto'
import { keikoFetch as fetch } from '@keiko/protocol/http'
import {
  isMcpInputSchemaDeclarable,
  JSON_RPC_ERROR_CODES,
  McpClient,
  McpError,
  McpInitializeRejectedError,
  McpTimeoutError,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  type CallToolResult,
  type ListToolsResult,
  type McpSubscription,
  type McpTransport,
} from '@earendil-works/pi-mcp'
import type {
  McpCatalogLimits,
  McpCredentialStore,
  McpExecutionResult,
  McpOAuthStateSummary,
  McpOAuthStore,
  McpProtocolMode,
  McpRunSnapshot,
  McpServer,
  McpSnapshotProvider,
  McpStore,
  McpToolDescriptor,
  McpToolHandle,
  McpToolSearchResult,
  PreparedMcpCall,
  McpResultFileStagingPort,
  SessionFileDelivery,
  ToolCatalogPort,
  ToolContext,
} from '@keiko/protocol'
import {
  DEFAULT_MCP_CATALOG_LIMITS,
  FILE_ATTACHMENT_LIMITS,
  createSessionFileRef,
  deriveMcpToolVersion,
  containsSecretValue as containsSecret,
  redactSecretText as redactSecrets,
  redactSecretTextParts,
} from '@keiko/protocol'
import type { McpOAuthFlowView } from '@keiko/protocol/gateway'
import { McpOAuthController, mapOAuthRuntimeError, type StartOAuthSignInOutcome } from './oauth.js'

export { createOAuthFetch, mapOAuthRuntimeError, McpOAuthController, type McpOAuthControllerOptions, type StartOAuthSignInOutcome } from './oauth.js'

interface CatalogResult {
  tools: McpToolDescriptor[]
  catalogHash: string
  warnings: string[]
}

interface CatalogRequestOptions {
  signal?: AbortSignal
  timeout?: number
  deadline?: string
  secrets?: readonly string[]
  oauthClientSecret?: string
  staticValues?: Readonly<Record<string, string>>
}

/** MCP 2026-07-28 无状态协议保留错误码：请求的 Mcp-* Header 与参数声明不匹配。 */
const MCP_STATELESS_HEADER_MISMATCH_CODE = -32020

interface ConnectionGeneration {
  client: McpClient
  close: () => Promise<void>
  protocolVersion: string
  validationState: 'unvalidated' | 'validated'
  validatedCatalogHash?: string
  catalogIdentity: Readonly<Pick<McpServer, 'catalogConfigFingerprint' | 'catalogHash'>>
  catalogGeneration: string
  /** 仅缓存当前连接的握手能力（2026-07-28 需在 subscriptions/listen 存活期间才为 true），不作为 Server 持久化状态。 */
  toolListChangedSupported: boolean
  /** MCP 2026-07-28 的工具变更订阅流；关闭连接或订阅终止时失效目录复用。 */
  subscription?: McpSubscription
  ready: boolean
  inFlight: number
  /** 所有传输均禁止复用退役连接；关闭失败时保留该标记，供后续清理重试。 */
  retiring: boolean
  /** stdio 一旦接触秘密就永久屏蔽该连接的 stderr，直到物理关闭也不恢复输出。 */
  suppressDiagnostics?: () => void
  getTransportError?: () => Error | undefined
}

export interface McpRuntimeOptions {
  catalogLimits?: Partial<McpCatalogLimits>
  queueLimit?: number
  connectTimeoutMs?: number
  requestTimeoutMs?: number
  /** OAuth 运行态存储边界；提供时为兼容的 Streamable HTTP Server 自动挂载 AuthProvider 并支持登录授权。 */
  oauthStore?: McpOAuthStore
  /** DCR 动态客户端注册默认客户端名称；省略时默认为 "Keiko"。 */
  oauthClientName?: string
  /** 使用 Pi 当前参数校验器拒绝无法完整解释的输入 Schema。 */
  assertSchemaSupported?: (schema: Record<string, unknown>) => void
  /** 接收单连接最多 8 KiB 的 stdio stderr；有连接凭据或注入过秘密的连接不投递诊断。 */
  onDiagnostic?: (serverId: string, message: string) => void
  /** 本地会话的受管文件暂存端口；仅在当前 Run 可读回时使用。 */
  resultFileStaging?: McpResultFileStagingPort
}

/** Pi MCP 客户端的业务适配器；保留审批前后校验、Run 快照、OAuth 自动续期与调用落库边界。 */
export class McpRuntime implements ToolCatalogPort, McpSnapshotProvider {
  private readonly limits: McpCatalogLimits
  private readonly queueLimit: number
  private readonly connectTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly assertSchemaSupported?: (schema: Record<string, unknown>) => void
  private readonly onDiagnostic?: (serverId: string, message: string) => void
  private readonly resultFileStaging?: McpResultFileStagingPort
  private readonly oauth?: McpOAuthController
  private readonly connections = new Map<string, ConnectionGeneration>()
  private readonly transientConnections = new Map<string, Set<ConnectionGeneration>>()
  private readonly catalogInvalidations = new Map<string, Set<string>>()
  private readonly queues = new Map<string, SerialQueue>()

  constructor(
    private readonly store: McpStore,
    private readonly credentials: Pick<McpCredentialStore, 'get' | 'getOAuthClientSecret'>,
    options: McpRuntimeOptions = {},
  ) {
    this.limits = { ...DEFAULT_MCP_CATALOG_LIMITS, ...options.catalogLimits }
    assertLimits(this.limits)
    this.queueLimit = options.queueLimit ?? 32
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.assertSchemaSupported = options.assertSchemaSupported
    this.onDiagnostic = options.onDiagnostic
    this.resultFileStaging = options.resultFileStaging
    if (options.oauthStore) {
      this.oauth = new McpOAuthController({
        store: options.oauthStore,
        clientName: options.oauthClientName,
        maxResponseBytes: this.limits.maxMessageBytes,
        verifyServerContext: async (serverId, expectedFingerprint) => {
          const current = await this.store.getServer(serverId)
          return Boolean(current && current.configFingerprint === expectedFingerprint)
        },
        onAuthorized: async (serverId) => {
          await this.retire(serverId)
        },
      })
    }
  }

  /** 测试 Transport 与 initialize；不读取或修改 Tool Catalog。 */
  async test(
    server: McpServer,
    values: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
  ): Promise<{ protocolVersion: string; serverName?: string }> {
    const secretsBefore = await this.collectSecrets(server.id, values, oauthClientSecret)
    const connection = await this.openConnection(server, values, 'MCP_TIMEOUT', {}, true, false, oauthClientSecret)
    let failed = false
    try {
      const version = connection.client.serverInfo
      const secrets = await this.collectSecrets(server.id, values, oauthClientSecret, secretsBefore)
      return {
        protocolVersion: connection.protocolVersion,
        ...(version?.name ? { serverName: redactSecrets(version.name, secrets) } : {}),
      }
    } catch (error) {
      failed = true
      this.oauth?.recordAuthFailure(server.id, error)
      throw error
    } finally {
      try {
        await this.closeTransientConnection(server.id, connection)
      } catch (error) {
        if (!failed) {
          const secrets = await this.collectSecrets(server.id, values, oauthClientSecret, secretsBefore)
          // eslint-disable-next-line no-unsafe-finally -- 仅在主流程未失败时暴露瞬时连接关闭异常
          throw normalizeError(
            error,
            'MCP_CONNECTION_FAILED',
            'MCP_TIMEOUT',
            secrets,
          )
        }
      }
    }
  }

  /** 显式发现 Tool，成功结果由 Gateway 在共享准入内替换内存目录。 */
  async discover(
    server: McpServer,
    values: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
  ): Promise<{
    tools: readonly McpToolDescriptor[]
    catalogHash: string
    warnings: readonly string[]
  }> {
    const secretsBefore = await this.collectSecrets(server.id, values, oauthClientSecret)
    const connection = await this.openConnection(server, values, 'MCP_TIMEOUT', {}, true, true, oauthClientSecret)
    let failed = false
    try {
      const secrets = await this.collectSecrets(server.id, values, oauthClientSecret, secretsBefore)
      const catalog = await this.readCatalog(connection.client, server.id, {
        secrets,
        oauthClientSecret,
        staticValues: values,
      })
      this.invalidateServerConnections(server.id)
      return catalog
    } catch (error) {
      failed = true
      const observed = connection.getTransportError?.() ?? error
      this.oauth?.recordAuthFailure(server.id, observed)
      const secrets = await this.collectSecrets(server.id, values, oauthClientSecret, secretsBefore)
      throw normalizeError(
        observed,
        'MCP_DISCOVERY_FAILED',
        'MCP_TIMEOUT',
        secrets,
        true,
      )
    } finally {
      try {
        await this.closeTransientConnection(server.id, connection)
      } catch (error) {
        if (!failed) {
          const secrets = await this.collectSecrets(server.id, values, oauthClientSecret, secretsBefore)
          // eslint-disable-next-line no-unsafe-finally -- 仅在主流程未失败时暴露瞬时连接关闭异常
          throw normalizeError(
            error,
            'MCP_CONNECTION_FAILED',
            'MCP_TIMEOUT',
            secrets,
          )
        }
      }
    }
  }

  /** 发起 OAuth 授权；第三个参数仅接受宿主从生效配置构造的 HTTPS 回调 URI。 */
  async startOAuthSignIn(server: McpServer, oauthClientSecret?: string, publicRedirectUrl?: string): Promise<StartOAuthSignInOutcome> {
    if (!this.oauth) throw runtimeError('MCP_OAUTH_FAILED', 'MCP OAuth is not configured on this runtime')
    return this.oauth.startSignIn(server, oauthClientSecret, publicRedirectUrl)
  }

  /** 接收宿主路由转发的 HTTPS 回跳；失败或无匹配流程时不返回授权数据。 */
  async completeGatewayOAuthSignIn(serverId: string, requestTarget: string): Promise<boolean> {
    return await this.oauth?.completeByGatewayCallback(serverId, requestTarget) ?? false
  }

  /** 查询指定 Server 进行中或近期结束的 OAuth 授权会话状态。 */
  getOAuthFlow(serverId: string, flowId: string): McpOAuthFlowView {
    if (!this.oauth) throw runtimeError('MCP_OAUTH_FLOW_NOT_FOUND', 'MCP OAuth is not configured on this runtime')
    return this.oauth.getFlow(serverId, flowId)
  }

  /** 远程/SSH 兜底：提交浏览器地址栏复制的完整回调 URL 完成授权换码。 */
  async completeOAuthSignIn(server: McpServer, flowId: string, redirectUrl: string): Promise<McpOAuthFlowView> {
    if (!this.oauth) throw runtimeError('MCP_OAUTH_FAILED', 'MCP OAuth is not configured on this runtime')
    return this.oauth.completeByRedirectUrl(server, flowId, redirectUrl)
  }

  /** 取消指定 OAuth 授权会话并释放临时 loopback 监听端口。 */
  async cancelOAuthSignIn(serverId: string, flowId: string): Promise<McpOAuthFlowView> {
    if (!this.oauth) throw runtimeError('MCP_OAUTH_FLOW_NOT_FOUND', 'MCP OAuth is not configured on this runtime')
    return this.oauth.cancelSignIn(serverId, flowId)
  }

  /** 断开 OAuth 授权：退役连接、等待在途刷新落盘并删除该 Server 的持久化 OAuth 状态。 */
  async disconnectOAuth(serverId: string): Promise<void> {
    await this.retire(serverId).catch(() => {})
    if (this.oauth) {
      await this.oauth.disconnect(serverId)
    }
  }

  /** 查询指定 Server 的非敏感 OAuth 摘要状态，供管理视图返回。 */
  async getOAuthSummary(server: McpServer, hasClientSecret: boolean): Promise<McpOAuthStateSummary | undefined> {
    if (!this.oauth) return undefined
    return this.oauth.getSummary(server, hasClientSecret)
  }

  /** 退役指定 Server 的连接；有在途调用时等待调用自身收口后关闭。 */
  async retire(serverId: string): Promise<void> {
    const closing: Array<{ key: string; connection: ConnectionGeneration }> = []
    for (const [key, connection] of this.connections) {
      if (!key.startsWith(`${serverId}:`)) continue
      connection.retiring = true
      if (connection.inFlight === 0) closing.push({ key, connection })
    }
    const transient = [...(this.transientConnections.get(serverId) ?? [])]
    for (const connection of transient) connection.retiring = true
    const results = await Promise.allSettled([
      ...closing.map(({ connection }) => connection.close()),
      ...transient.map((connection) => connection.close()),
    ])
    let failure: unknown
    let failed = false
    results.forEach((result) => {
      if (result.status === 'rejected' && !failed) {
        failed = true
        failure = result.reason
      }
    })
    closing.forEach(({ key, connection }, index) => {
      if (results[index]?.status === 'fulfilled' && this.connections.get(key) === connection) {
        this.connections.delete(key)
      }
    })
    transient.forEach((connection, index) => {
      if (results[closing.length + index]?.status === 'fulfilled') {
        this.removeTransientConnection(serverId, connection)
      }
    })
    await this.oauth?.settleProvider(serverId)
    if (failed) throw failure
  }

  /** 关闭全部连接代际及其所属 Transport；调用方必须先停止活动 Run。 */
  async close(): Promise<void> {
    const entries = [...this.connections.entries()]
    const transientEntries = [...this.transientConnections.entries()]
      .flatMap(([serverId, connections]) => [...connections].map((connection) => ({ serverId, connection })))
    for (const [, connection] of entries) connection.retiring = true
    for (const { connection } of transientEntries) connection.retiring = true
    const results = await Promise.allSettled([
      ...entries.map(([, connection]) => connection.close()),
      ...transientEntries.map(({ connection }) => connection.close()),
    ])
    let failure: unknown
    let failed = false
    results.forEach((result) => {
      if (result.status === 'rejected' && !failed) {
        failed = true
        failure = result.reason
      }
    })
    entries.forEach(([key, connection], index) => {
      if (results[index]?.status === 'fulfilled' && this.connections.get(key) === connection) {
        this.connections.delete(key)
      }
    })
    transientEntries.forEach(({ serverId, connection }, index) => {
      if (results[entries.length + index]?.status === 'fulfilled') {
        this.removeTransientConnection(serverId, connection)
      }
    })
    await this.oauth?.close()
    if (failed) throw failure
  }

  /** 返回是否存在仍接收新请求的连接代际，不把 retiring 连接视为可用。 */
  getConnectionStatus(serverId: string): 'disconnected' | 'connected' {
    const sharedConnected = [...this.connections.entries()].some(([key, connection]) =>
      key.startsWith(`${serverId}:`) && connection.ready && !connection.retiring,
    )
    const transientConnected = [...(this.transientConnections.get(serverId) ?? [])]
      .some((connection) => connection.ready && !connection.retiring)
    return sharedConnected || transientConnected ? 'connected' : 'disconnected'
  }

  /** 将所有启用 MCP 的完整 Catalog 固化为 Run 依赖；模型是否看到具体 Tool 由 Pi 运行时按需激活。 */
  async createSnapshot(): Promise<McpRunSnapshot | undefined> {
    const servers: McpRunSnapshot['servers'][number][] = []
    for (const server of await this.store.listServers()) {
      if (!server || !server.enabled || server.catalogStatus !== 'fresh' || !server.catalogHash) continue
      const configFingerprint = fingerprintServer(server)
      if (server.catalogConfigFingerprint !== configFingerprint) continue
      const toolsByName = new Map((await this.store.listTools(server.id)).map((tool) => [tool.name, tool]))
      const confirmedServer = await this.store.getServer(server.id)
      if (
        !confirmedServer ||
        confirmedServer.version !== server.version ||
        confirmedServer.updatedAt !== server.updatedAt
      ) {
        continue
      }
      const tools = [...toolsByName.values()].map((descriptor) => ({
        name: descriptor.name,
        canonicalName: descriptor.canonicalName,
        schemaHash: descriptor.schemaHash,
      }))
      if (tools.length > 0) servers.push({ serverId: server.id, configFingerprint, tools })
    }
    return servers.length > 0 ? { version: 1, servers } : undefined
  }

  /** 在本地 Catalog 中按名称、标题和描述检索 Tool，不建立远端连接。 */
  async search(snapshot: McpRunSnapshot, query: string, limit = 8): Promise<readonly McpToolSearchResult[]> {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    if (!normalizedQuery) return []
    const terms = normalizedQuery.split(/\s+/u).filter(Boolean)
    const results: Array<McpToolSearchResult & { score: number }> = []
    for (const serverSnapshot of snapshot.servers) {
      const snapshotTools = new Map(serverSnapshot.tools.map((tool) => [tool.name, tool]))
      for (const descriptor of await this.store.listTools(serverSnapshot.serverId)) {
        const snapshotTool = snapshotTools.get(descriptor.name)
        if (
          !snapshotTool ||
          snapshotTool.canonicalName !== descriptor.canonicalName ||
          snapshotTool.schemaHash !== descriptor.schemaHash
        ) continue
        const haystack = [descriptor.name, descriptor.title ?? '', descriptor.description].join(' ').toLocaleLowerCase()
        const matchedTerms = terms.filter((term) => haystack.includes(term)).length
        if (matchedTerms === 0) continue
        const exactName = descriptor.name.toLocaleLowerCase() === normalizedQuery
        const score = matchedTerms * 10 + (exactName ? 100 : 0) + (descriptor.name.toLocaleLowerCase().includes(normalizedQuery) ? 20 : 0)
        const directDeclarable = isMcpInputSchemaDeclarable(descriptor.inputSchema)
        results.push({
          serverId: descriptor.serverId,
          name: descriptor.name,
          canonicalName: descriptor.canonicalName,
          ...(descriptor.title ? { title: descriptor.title } : {}),
          description: descriptor.description,
          ...(directDeclarable ? {} : { directDeclarable: false }),
          score,
        })
      }
    }
    results.sort((left, right) => right.score - left.score || left.canonicalName.localeCompare(right.canonicalName))
    return results.slice(0, Math.max(1, Math.min(limit, 8))).map(({ score: _score, ...result }) => result)
  }

  /** 从当前进程目录重建仍匹配 Schema Hash 的工具句柄，不建立远端连接。 */
  async listForRun(snapshot: McpRunSnapshot): Promise<readonly McpToolHandle[]> {
    const handles: McpToolHandle[] = []
    for (const serverSnapshot of snapshot.servers) {
      for (const toolSnapshot of serverSnapshot.tools) {
        const descriptor = await this.store.getTool(serverSnapshot.serverId, toolSnapshot.name)
        if (!descriptor || descriptor.schemaHash !== toolSnapshot.schemaHash) continue
        handles.push(this.createHandle(snapshot, serverSnapshot.configFingerprint, descriptor))
      }
    }
    return handles
  }

  /** 只从现有 Catalog 快照投影原生直调服务；不打开连接、不执行 MCP 工具。 */
  async listDirectServerIds(): Promise<ReadonlySet<string>> {
    const snapshot = await this.createSnapshot()
    if (!snapshot) return new Set()
    const handles = await this.listForRun(snapshot)
    return new Set(handles.filter((tool) => tool.directDeclarable !== false).map((tool) => tool.descriptor.serverId))
  }

  /** 离线派生当前工具版本，供恢复校验使用；依赖缺失时返回 null。 */
  async deriveVersion(serverId: string, toolName: string): Promise<string | null> {
    const [server, tool] = await Promise.all([this.store.getServer(serverId), this.store.getTool(serverId, toolName)])
    if (!server || !tool || !server.enabled || server.catalogStatus !== 'fresh' ||
        server.catalogConfigFingerprint !== server.configFingerprint) return null
    return deriveMcpToolVersion(fingerprintServer(server), tool.schemaHash)
  }

  /** 执行前校验 Run 快照、Server 状态与 Tool Schema。 */
  async validateForCall(snapshot: McpRunSnapshot, canonicalName: string): Promise<void> {
    const entry = findSnapshotTool(snapshot, canonicalName)
    if (!entry) throw runtimeError('MCP_TOOL_NOT_FOUND', 'MCP tool is not present in the Run snapshot')
    const { server, tool } = await this.store.getLiveToolState(entry.server.serverId, entry.tool.name)
    if (!server) throw runtimeError('MCP_TOOL_NOT_FOUND', 'MCP server no longer exists')
    if (!server.enabled) throw runtimeError('MCP_SERVER_DISABLED', 'MCP server is disabled')
    if (fingerprintServer(server) !== entry.server.configFingerprint) throw runtimeError('MCP_TOOL_CHANGED', 'MCP server configuration changed')
    const invalidations = this.catalogInvalidations.get(server.id)
    if (invalidations?.has(catalogGeneration(server))) {
      throw runtimeError('MCP_TOOL_CATALOG_STALE', 'MCP tool catalog is stale')
    }
    if (invalidations) this.catalogInvalidations.delete(server.id)
    if (
      server.catalogStatus !== 'fresh' ||
      !server.catalogHash ||
      server.catalogConfigFingerprint !== fingerprintServer(server)
    ) {
      throw runtimeError('MCP_TOOL_CATALOG_STALE', 'MCP tool catalog is stale')
    }
    if (!tool) throw runtimeError('MCP_TOOL_NOT_FOUND', 'MCP tool no longer exists')
    if (tool.schemaHash !== entry.tool.schemaHash) throw runtimeError('MCP_TOOL_CHANGED', 'MCP tool schema changed')
  }

  private createHandle(snapshot: McpRunSnapshot, configFingerprint: string, descriptor: McpToolDescriptor): McpToolHandle {
    const directDeclarable = isMcpInputSchemaDeclarable(descriptor.inputSchema)
    return {
      definition: { name: descriptor.canonicalName, description: descriptor.description, parameters: descriptor.inputSchema, effect: 'execute' },
      version: deriveMcpToolVersion(configFingerprint, descriptor.schemaHash),
      descriptor,
      ...(directDeclarable ? {} : { directDeclarable: false }),
      prepare: async (input, context) => this.prepare(snapshot, configFingerprint, descriptor, input, context),
    }
  }

  private async prepare(snapshot: McpRunSnapshot, expectedFingerprint: string, descriptor: McpToolDescriptor, input: unknown, context: ToolContext): Promise<PreparedMcpCall> {
    await this.validateForCall(snapshot, descriptor.canonicalName)
    const release = await this.queue(descriptor.serverId).acquire(context.signal)
    let connection: ConnectionGeneration | undefined
    let owned = true
    let secrets: readonly string[] = []
    let staticValues: Readonly<Record<string, string>> = {}
    let oauthClientSecret: string | undefined
    try {
      // 排队期间 Server 或 Catalog 可能变化；读取凭据或建立连接前必须重新校验。
      await this.validateForCall(snapshot, descriptor.canonicalName)
      const server = await this.store.getServer(descriptor.serverId)
      if (!server || fingerprintServer(server) !== expectedFingerprint) throw runtimeError('MCP_TOOL_CHANGED', 'MCP server configuration changed')
      const values = await this.credentials.get(server.id, expectedFingerprint) ?? {}
      staticValues = values
      oauthClientSecret = await this.credentials.getOAuthClientSecret?.(server.id, expectedFingerprint)
      secrets = await this.collectSecrets(server.id, values, oauthClientSecret)
      connection = await this.getConnection(server, values, expectedFingerprint, context, oauthClientSecret)
      connection.inFlight += 1
      // 连接建立期间 retire() 可能尚未看到这一代；登记后立即重验并在变化时退役。
      await this.validateForCall(snapshot, descriptor.canonicalName)
      const activeServer = await this.store.getServer(descriptor.serverId)
      if (!activeServer || fingerprintServer(activeServer) !== expectedFingerprint) throw runtimeError('MCP_TOOL_CHANGED', 'MCP server configuration changed')
      await this.validateCatalog(connection, activeServer, context, secrets, staticValues, oauthClientSecret)
      await this.validateForCall(snapshot, descriptor.canonicalName)
      return {
        serverId: activeServer.id,
        credentialVersion: activeServer.credentialVersion,
        configFingerprint: expectedFingerprint,
        dispose: async () => {
          if (!owned) return
          owned = false
          await this.releaseConnection(descriptor.serverId, expectedFingerprint, connection!)
          release()
        },
        dispatch: async (outputSecrets: readonly string[] = [], onFileDelivery?: () => void): Promise<McpExecutionResult> => {
          if (!owned) throw runtimeError('MCP_SERVER_UNAVAILABLE', 'Prepared MCP call was already released')
          owned = false
          let released = false
          const finishConnection = async () => {
            if (released) return
            released = true
            try { await this.releaseConnection(descriptor.serverId, expectedFingerprint, connection!) }
            finally { release() }
          }
          try {
            const preDispatchSecrets = await this.collectSecrets(descriptor.serverId, staticValues, oauthClientSecret, [...secrets, ...outputSecrets])
            if (outputSecrets.length > 0) connection!.suppressDiagnostics?.()
            try {
              // 审批已在 running 提交前完成；此处只复核物理依赖，不追溯已开始的调用。
              await this.validateForCall(snapshot, descriptor.canonicalName)
            } catch (error) {
              return failedExecution(
                context.toolCallId,
                error instanceof Error ? error.message : String(error),
                (error as { code?: string }).code ?? 'MCP_SERVER_UNAVAILABLE',
                false,
              )
            }
            if (connection!.retiring) {
              return failedExecution(
                context.toolCallId,
                'MCP connection was retired before dispatch',
                'MCP_TOOL_CHANGED',
                false,
              )
            }
            if (connection!.validationState !== 'validated') {
              return failedExecution(
                context.toolCallId,
                'MCP tool catalog became stale before dispatch',
                'MCP_TOOL_CATALOG_STALE',
                false,
              )
            }
            if (context.signal.aborted) {
              const aborted = abortedToolError(context.signal)
              return failedExecution(
                context.toolCallId,
                aborted.message,
                aborted.code,
                false,
              )
            }
            let timeout: number
            try {
              timeout = boundedTimeout(context.deadline, this.requestTimeoutMs)
            } catch (error) {
              return failedExecution(
                context.toolCallId,
                error instanceof Error ? error.message : String(error),
                (error as { code?: string }).code ?? 'TOOL_TIMEOUT',
                false,
              )
            }
            let response: Awaited<ReturnType<McpClient['callTool']>>
            try {
              // 所有传输接触秘密后均退役，避免后续调用继承 HTTP 会话内的秘密；stdio 诊断持续屏蔽。
              if (outputSecrets.length > 0) {
                connection!.retiring = true
              }
              if (connection!.protocolVersion === STATELESS_PROTOCOL_VERSION) {
                // 2026-07-28 走直接 request，避免 McpClient.callTool 在 -32020 时内部执行无上限 listTools 并隐式重放副作用调用。
                const rawResponse = await connection!.client.request<CallToolResult>(
                  'tools/call',
                  { name: descriptor.name, arguments: input as Record<string, unknown> },
                  { signal: context.signal, timeoutMs: timeout },
                )
                assertCallToolResult(rawResponse)
                response = rawResponse
              } else {
                response = await connection!.client.callTool(
                  descriptor.name,
                  input as Record<string, unknown>,
                  { signal: context.signal, timeoutMs: timeout },
                )
              }
            } catch (error) {
              const resultSecrets = await this.collectSecrets(descriptor.serverId, staticValues, oauthClientSecret, preDispatchSecrets)
              this.oauth?.recordAuthFailure(descriptor.serverId, error)
              if (
                connection!.protocolVersion === STATELESS_PROTOCOL_VERSION &&
                error instanceof McpError &&
                error.code === MCP_STATELESS_HEADER_MISMATCH_CODE
              ) {
                connection!.validationState = 'unvalidated'
                connection!.retiring = true
                this.invalidateCatalogGeneration(descriptor.serverId, connection!.catalogGeneration)
                await this.store.markCatalogStale(descriptor.serverId, connection!.catalogIdentity).catch(() => undefined)
                const output = truncateUtf8(
                  sanitizeMessage(error.message, resultSecrets),
                  context.maxOutputBytes,
                )
                return {
                  result: {
                    toolCallId: context.toolCallId,
                    status: 'failed',
                    output: output.value,
                    errorCode: 'MCP_TOOL_CATALOG_STALE',
                    isTruncated: output.truncated,
                    durationMs: 0,
                  },
                  content: output.value ? [{ type: 'text' as const, text: output.value }] : [],
                  dispatched: true,
                }
              }
              if (isServerMcpError(error)) {
                connection!.validationState = 'unvalidated'
                const output = truncateUtf8(
                  sanitizeMessage(error.message, resultSecrets),
                  context.maxOutputBytes,
                )
                return {
                  result: {
                    toolCallId: context.toolCallId,
                    status: 'failed',
                    output: output.value,
                    errorCode: 'MCP_TOOL_ERROR',
                    isTruncated: output.truncated,
                    durationMs: 0,
                  },
                  content: output.value ? [{ type: 'text' as const, text: output.value }] : [],
                  dispatched: true,
                }
              }
              connection!.retiring = true
              throw normalizeError(error, 'MCP_SERVER_UNAVAILABLE', undefined, resultSecrets, true)
            }
            this.oauth?.clearChallenge(descriptor.serverId)
            const resultSecrets = await this.collectSecrets(descriptor.serverId, staticValues, oauthClientSecret, preDispatchSecrets)
            const projection = prepareResultProjection(response, resultSecrets)
            const staging = this.resultFileStaging
            if (staging && context.mcpResultFileDelivery && context.runConfig?.execution.origin.kind === 'local' &&
                context.agentId && context.sessionId && context.runId && !response.isError && projection.structured &&
                Buffer.byteLength(projection.structured.safeCompact) > context.maxOutputBytes) {
              const session = { id: context.sessionId, agentId: context.agentId }
              const executionMode = context.runConfig.executionMode ?? 'host'
              let stagedId: string | undefined
              onFileDelivery?.()
              try {
                // 卸下可能等待远端的连接清理，再落盘；取消不能使已创建的暂存句柄丢在网络等待中。
                await finishConnection()
                context.signal.throwIfAborted()
                const { jsonText, companions } = prepareResultFile(projection, resultSecrets)
                const byteSize = Buffer.byteLength(jsonText)
                const templateId = 'fil_00000000-0000-0000-0000-000000000000'
                const template: SessionFileDelivery = { fileRef: createSessionFileRef(templateId, byteSize),
                  ...(executionMode === 'sandbox' ? { virtualPath: `/inputs/${templateId}.json` } : {}) }
                // 引用比最小可推进的读回页面更长，故此门禁同时保证分页的最小预算。
                if (Buffer.byteLength(JSON.stringify(template)) > context.maxOutputBytes) throw new Error('File reference exceeds output budget')
                context.signal.throwIfAborted()
                const staged = await staging.stageMcpStructuredResult({
                  agentId: context.agentId, sessionId: context.sessionId, runId: context.runId, toolCallId: context.toolCallId,
                  executionMode, serverId: descriptor.serverId, toolName: descriptor.name, jsonText, signal: context.signal,
                })
                stagedId = staged.fileId
                context.signal.throwIfAborted()
                if (staged.byteSize !== byteSize) throw new Error('Staged file size changed')
                const delivery: SessionFileDelivery = { fileRef: createSessionFileRef(staged.fileId, staged.byteSize),
                  ...(executionMode === 'sandbox' ? { virtualPath: staged.virtualPath } : {}) }
                return projectFileDelivery(context.toolCallId, delivery, companions, context.maxOutputBytes,
                  resultSecrets, outputSecrets.length > 0, staged)
              } catch (error) {
                if (stagedId) await staging.discardStagedFiles(session, [stagedId]).catch(() => undefined)
                const code = (error as { code?: string } | null)?.code
                const cancelled = context.signal.aborted && context.signal.reason !== 'tool-timeout' && context.signal.reason !== 'shutdown'
                return failedExecution(context.toolCallId, 'MCP 调用已返回，本地未保存结果文件。',
                  cancelled ? 'TOOL_CANCELLED' : code === 'ATTACHMENT_STORAGE_FULL' ? code : 'MCP_RESULT_DELIVERY_FAILED', true)
              }
            }
            return {
              ...projectResult(context.toolCallId, response.isError === true, projection.items, context.maxOutputBytes,
                resultSecrets, outputSecrets.length > 0),
              dispatched: true,
            }
          } finally {
            if (!released) await finishConnection()
          }
        },
      }
    } catch (error) {
      if (connection) {
        const code = (error as { code?: string }).code
        if (
          connection.getTransportError?.() ||
          code !== 'MCP_TOOL_CATALOG_STALE' &&
          code !== 'MCP_CATALOG_LIMIT_EXCEEDED' &&
          code !== 'MCP_DISCOVERY_FAILED'
        ) {
          connection.retiring = true
        }
        await this.releaseConnection(descriptor.serverId, expectedFingerprint, connection)
      }
      release()
      if (context.signal.aborted) throw abortedToolError(context.signal)
      const observed = connection?.getTransportError?.() ?? error
      this.oauth?.recordAuthFailure(descriptor.serverId, observed)
      const latestSecrets = await this.collectSecrets(descriptor.serverId, staticValues, oauthClientSecret, secrets)
      throw normalizeError(
        observed,
        'MCP_SERVER_UNAVAILABLE',
        'TOOL_TIMEOUT',
        latestSecrets,
        true,
      )
    }
  }

  private async validateCatalog(
    connection: ConnectionGeneration,
    server: McpServer,
    context: ToolContext,
    secrets: readonly string[],
    staticValues: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
  ): Promise<void> {
    if (connection.toolListChangedSupported && connection.validationState === 'validated' && connection.validatedCatalogHash === server.catalogHash) return
    connection.validationState = 'unvalidated'
    let catalog: CatalogResult
    try {
      catalog = await this.readCatalog(connection.client, server.id, {
        signal: context.signal,
        timeout: boundedTimeout(context.deadline, this.requestTimeoutMs),
        deadline: context.deadline,
        secrets,
        oauthClientSecret,
        staticValues,
      })
    } catch (error) {
      const observedError = connection.getTransportError?.() ?? error
      this.oauth?.recordAuthFailure(server.id, observedError)
      if ((observedError as { code?: string }).code === 'MCP_CATALOG_LIMIT_EXCEEDED') {
        this.invalidateCatalogGeneration(server.id, catalogGeneration(server))
        await this.store.markCatalogStale(server.id, catalogIdentity(server))
      }
      if (isServerMcpError(observedError)) {
        throw runtimeError('MCP_DISCOVERY_FAILED', observedError.message)
      }
      throw observedError
    }
    if (!server.catalogHash || catalog.catalogHash !== server.catalogHash) {
      this.invalidateCatalogGeneration(server.id, catalogGeneration(server))
      await this.store.markCatalogStale(server.id, catalogIdentity(server))
      throw runtimeError('MCP_TOOL_CATALOG_STALE', 'MCP tool catalog changed')
    }
    connection.validationState = 'validated'
    connection.validatedCatalogHash = catalog.catalogHash
    connection.catalogIdentity = catalogIdentity(server)
    connection.catalogGeneration = catalogGeneration(server)
  }

  private async getConnection(
    server: McpServer,
    values: Readonly<Record<string, string>>,
    configFingerprint: string,
    context: ToolContext,
    oauthClientSecret?: string,
  ): Promise<ConnectionGeneration> {
    const key = `${server.id}:${configFingerprint}`
    const existing = this.connections.get(key)
    if (existing && !existing.retiring) return existing
    if (existing && existing.inFlight > 0) {
      throw runtimeError('MCP_SERVER_UNAVAILABLE', 'Previous MCP connection is still retiring')
    }
    if (existing && existing.inFlight === 0) {
      try {
        await existing.close()
      } catch {
        throw runtimeError('MCP_SERVER_UNAVAILABLE', 'Previous MCP connection could not be closed')
      }
      if (this.connections.get(key) === existing) this.connections.delete(key)
    }
    const connection = await this.openConnection(
      server,
      values,
      'TOOL_TIMEOUT',
      { signal: context.signal, timeout: boundedTimeout(context.deadline, this.connectTimeoutMs) },
      false,
      true,
      oauthClientSecret,
    )
    this.connections.set(key, connection)
    return connection
  }

  private async openConnection(
    server: McpServer,
    values: Readonly<Record<string, string>>,
    timeoutCode: string,
    requestOptions: CatalogRequestOptions = {},
    transient = false,
    handleListChanges = true,
    oauthClientSecret?: string,
  ): Promise<ConnectionGeneration> {
    assertRequiredCredentials(server, values)
    const connectTimeoutMs = requestOptions.timeout ?? this.connectTimeoutMs
    const startedAt = Date.now()
    const configuredProtocol = server.transport.protocol
    const allowStatelessRestart = server.transport.type === 'stdio' && configuredProtocol !== STATELESS_PROTOCOL_VERSION
    return this.openSingleConnection(
      server,
      values,
      timeoutCode,
      requestOptions,
      transient,
      handleListChanges,
      connectTimeoutMs,
      startedAt,
      configuredProtocol,
      allowStatelessRestart,
      oauthClientSecret,
    )
  }

  /** 建立单次底层 MCP 连接；仅在 stdio 自动协商收到 McpInitializeRejectedError 时以 2026-07-28 重启一次。 */
  private async openSingleConnection(
    server: McpServer,
    values: Readonly<Record<string, string>>,
    timeoutCode: string,
    requestOptions: CatalogRequestOptions,
    transient: boolean,
    handleListChanges: boolean,
    connectTimeoutMs: number,
    startedAt: number,
    protocol: McpProtocolMode | undefined,
    allowStatelessRestart: boolean,
    oauthClientSecret?: string,
  ): Promise<ConnectionGeneration> {
    const secrets = await this.collectSecrets(server.id, values, oauthClientSecret)
    const attemptTimeoutMs = Math.max(1, connectTimeoutMs - (Date.now() - startedAt))
    let generation: ConnectionGeneration | undefined
    let transportError: Error | undefined
    const client = new McpClient({
      name: 'keiko',
      version: '0.1.0',
      capabilities: {},
      ...(protocol ? { protocol } : {}),
      requestTimeoutMs: attemptTimeoutMs,
    })
    const diagnostics = createDiagnosticSink(
      (message) => this.onDiagnostic?.(server.id, message),
      secrets,
      8 * 1024,
    )
    const authProvider = server.transport.type === 'streamable-http'
      ? this.oauth?.getAuthProvider(server, () => oauthClientSecret)
      : undefined
    const transport = server.transport.type === 'stdio'
      ? new StdioTransport({
          command: server.transport.command,
          args: [...server.transport.args],
          env: { ...stdioEnvironment(), ...pick(values, server.transport.environmentKeys) },
          inheritEnv: false,
          stderr: 'pipe',
          onStderr: diagnostics.write,
          maxMessageBytes: this.limits.maxMessageBytes,
          maxStderrBytes: 8 * 1024,
        })
      : new StreamableHttpTransport({
          url: server.transport.url,
          headers: pick(values, server.transport.headerKeys),
          fetch: sameOriginFetch(new URL(server.transport.url), this.limits.maxMessageBytes),
          ...(authProvider ? { authProvider } : {}),
          maxMessageBytes: this.limits.maxMessageBytes,
          reconnect: { maxDelayMs: 1_000, initialDelayMs: 250, maxRetries: 0 },
        })
    let transportStarted = false
    const startTransport = transport.start.bind(transport)
    transport.start = async () => {
      await startTransport()
      transportStarted = true
    }
    // Pi initialize 失败会自行关闭；与宿主取消/退役共享关闭 Promise，但 stdio Promise 不保证管道已排空。
    const closeTransport = transport.close.bind(transport)
    let transportClosePromise: Promise<void> | undefined
    transport.close = () => {
      transportClosePromise ??= closeTransport().catch((error: unknown) => {
        transportClosePromise = undefined
        throw error
      })
      return transportClosePromise
    }
    let closed = false
    let closePromise: Promise<void> | undefined
    // 直接监听 Transport：stdio 只在子进程 close、管道已排空后通知；客户端可提前逻辑关闭。
    transport.onClose(diagnostics.end)
    const connected: ConnectionGeneration = generation = {
      client,
      close: async () => {
        if (closed) return
        // Pi close() 先清除客户端的 Transport 引用；保留直接引用供失败清理重试。
        closePromise ??= (async () => {
          try {
            connected.subscription?.close()
            await client.close()
          } finally {
            await transport.close()
            if (server.transport.type !== 'stdio') diagnostics.end()
          }
          closed = true
        })().finally(() => { closePromise = undefined })
        await closePromise
      },
      protocolVersion: 'unknown',
      validationState: 'unvalidated',
      catalogIdentity: catalogIdentity(server),
      catalogGeneration: catalogGeneration(server),
      toolListChangedSupported: false,
      ready: false,
      inFlight: 0,
      retiring: false,
      ...(server.transport.type === 'stdio' ? {
        suppressDiagnostics: diagnostics.suppress,
      } : {}),
      getTransportError: () => transportError,
    }
    client.onClose(() => {
      connected.ready = false
      connected.retiring = true
      connected.toolListChangedSupported = false
    })
    client.onError((error) => {
      this.oauth?.recordAuthFailure(server.id, error)
      transportError ??= normalizeError(error, 'MCP_SERVER_UNAVAILABLE', undefined, secrets, true)
      connected.retiring = true
      // Pi 只报告 Transport 错误；关闭连接才能立即拒绝在途请求，避免继续使用坏帧。
      void connected.close().catch(() => {})
    })
    client.onNotification('notifications/tools/list_changed', () => {
      if (!generation || !handleListChanges) return
      const current = generation
      current.validationState = 'unvalidated'
      this.invalidateCatalogGeneration(server.id, current.catalogGeneration)
      // Pi 通知监听器不等待 Promise；内存失效标记先阻止后续发送，目录更新失败时退役连接。
      void this.store.markCatalogStale(server.id, current.catalogIdentity).catch((error: unknown) => {
        transportError ??= normalizeError(error, 'MCP_SERVER_UNAVAILABLE', undefined, secrets)
        current.retiring = true
        void current.close().catch(() => {})
      })
    })
    if (transient) this.addTransientConnection(server.id, connected)
    try {
      await connectPiClient(client, transport, attemptTimeoutMs, requestOptions.signal)
    } catch (error) {
      const closedCleanly = await connected.close().then(() => true, () => false)
      if (transient && closedCleanly) this.removeTransientConnection(server.id, connected)
      // 仅支持无状态协议的 stdio Server 拒绝 initialize 后可能退出进程；在剩余超时内以 2026-07-28 重启一次。
      if (
        allowStatelessRestart &&
        closedCleanly &&
        !requestOptions.signal?.aborted &&
        error instanceof McpInitializeRejectedError &&
        !(error.discoverError instanceof McpTimeoutError)
      ) {
        if (connectTimeoutMs - (Date.now() - startedAt) <= 1) {
          throw normalizeError(new McpTimeoutError(connectTimeoutMs), 'MCP_CONNECTION_FAILED', timeoutCode, secrets)
        }
        return this.openSingleConnection(
          server,
          values,
          timeoutCode,
          requestOptions,
          transient,
          handleListChanges,
          connectTimeoutMs,
          startedAt,
          STATELESS_PROTOCOL_VERSION,
          false,
          oauthClientSecret,
        )
      }
      const observed = transportError ?? error
      this.oauth?.recordAuthFailure(server.id, observed)
      const latestSecrets = await this.collectSecrets(server.id, values, oauthClientSecret, secrets)
      throw normalizeError(
        withWindowsStdioCommandHint(observed, server.transport),
        transportStarted && !isLowLevelConnectionError(error)
          ? 'MCP_INITIALIZE_FAILED'
          : 'MCP_CONNECTION_FAILED',
        timeoutCode,
        latestSecrets,
      )
    }
    if (connected.retiring) {
      await connected.close()
      if (transient) this.removeTransientConnection(server.id, connected)
      throw runtimeError('MCP_SERVER_UNAVAILABLE', 'MCP connection was retired during initialization')
    }
    this.oauth?.clearChallenge(server.id)
    connected.protocolVersion = client.protocolVersion ?? 'unknown'
    if (connected.protocolVersion === STATELESS_PROTOCOL_VERSION) {
      connected.toolListChangedSupported = false
      // 无状态协议必须建立并维持 subscriptions/listen 才接收 tools/list_changed；未确认或断开时退回每次校验目录。
      if (!transient && handleListChanges && client.serverCapabilities?.tools?.listChanged === true) {
        const remainingListenMs = connectTimeoutMs - (Date.now() - startedAt)
        if (remainingListenMs > 1) {
          try {
            const subscription = await listenWithTimeout(
              client,
              { toolsListChanged: true },
              remainingListenMs,
              requestOptions.signal,
            )
            if (subscription.notifications.toolsListChanged === true) {
              connected.subscription = subscription
              connected.toolListChangedSupported = true
              const onSubscriptionEnded = () => {
                connected.toolListChangedSupported = false
                connected.validationState = 'unvalidated'
              }
              void subscription.closed.then(onSubscriptionEnded, onSubscriptionEnded)
            } else {
              subscription.close()
            }
          } catch (error) {
            if (requestOptions.signal?.aborted || connected.retiring) {
              await connected.close().catch(() => {})
              throw normalizeError(error, 'MCP_SERVER_UNAVAILABLE', timeoutCode, secrets)
            }
          }
        }
      }
    } else {
      connected.toolListChangedSupported = client.serverCapabilities?.tools?.listChanged === true
    }
    connected.ready = true
    return connected
  }

  private async readCatalog(
    client: McpClient,
    serverId: string,
    options: CatalogRequestOptions = {},
  ): Promise<CatalogResult> {
    const cursors = new Set<string>()
    const seen = new Set<string>()
    const tools: McpToolDescriptor[] = []
    const warnings: string[] = []
    const discoveredAt = new Date().toISOString()
    let rawToolCount = 0
    let catalogBytes = 0
    let cursor: string | undefined
    for (let page = 1; ; page += 1) {
      if (page > this.limits.maxPages) throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP catalog page limit exceeded')
      const timeout = options.deadline
        ? boundedTimeout(options.deadline, options.timeout ?? this.requestTimeoutMs)
        : options.timeout ?? this.requestTimeoutMs
      // Pi listTools() 自动遍历全部页面；逐页 request 才能在获取下一页前执行宿主硬上限。
      const response = await client.request<ListToolsResult>('tools/list', cursor ? { cursor } : undefined, {
        timeoutMs: timeout,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const currentSecrets = await this.collectSecrets(
        serverId,
        options.staticValues ?? {},
        options.oauthClientSecret,
        options.secrets ?? [],
      )
      assertToolCatalogPage(response)
      const nextCursor = response.nextCursor || undefined
      if (nextCursor && cursors.has(nextCursor)) throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP catalog cursor loop detected')
      rawToolCount += response.tools.length
      if (rawToolCount > this.limits.maxTools) throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP catalog tool limit exceeded')
      for (const raw of response.tools) {
        if (seen.has(raw.name)) throw runtimeError('MCP_DISCOVERY_FAILED', `Duplicate MCP tool name: ${raw.name}`)
        seen.add(raw.name)
        const description = raw.description ?? ''
        const serializedSchema = stableStringifyLimited(
          raw.inputSchema,
          this.limits.maxToolSchemaBytes,
        )
        const schemaBytes = Buffer.byteLength(serializedSchema)
        const descriptionBytes = Buffer.byteLength(description)
        const canonicalName = `mcp/${serverId}/${raw.name}`
        catalogBytes += Buffer.byteLength(canonicalName) + schemaBytes + descriptionBytes
        if (descriptionBytes > this.limits.maxToolDescriptionBytes || catalogBytes > this.limits.maxCatalogBytes || schemaDepth(raw.inputSchema, 0, this.limits.maxSchemaDepth) > this.limits.maxSchemaDepth) {
          throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP catalog size or depth limit exceeded')
        }
        const catalogFields = [
          raw.name,
          raw.title ?? '',
          description,
          serializedSchema,
          stableStringify(raw.annotations),
        ]
        const containsCredential = catalogFields.some(
          (value) => containsSecret(value, currentSecrets),
        ) || containsSecret(catalogFields.join(''), currentSecrets)
        if (containsCredential) {
          warnings.push('Skipped a Tool definition containing credential material')
          continue
        }
        if (!raw.inputSchema || typeof raw.inputSchema !== 'object' || Array.isArray(raw.inputSchema)) {
          warnings.push(`Skipped ${raw.name}: input schema is not an object`)
          continue
        }
        if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && hasMcpHeaderAnnotation(raw.inputSchema)) {
          warnings.push(`Skipped ${raw.name}: x-mcp-header parameter bindings are not supported`)
          continue
        }
        let inputSchema: Record<string, unknown>
        try {
          inputSchema = normalizeInputSchema(raw.inputSchema)
          this.assertSchemaSupported?.(inputSchema)
        } catch (error) {
          warnings.push(`Skipped ${raw.name}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (!isMcpInputSchemaDeclarable(inputSchema)) {
          warnings.push(`Tool ${raw.name}: input schema has parameter names unsupported by direct model tool APIs; reachable via Code Mode only`)
        }
        const normalizedSchema = stableStringifyLimited(
          inputSchema,
          this.limits.maxToolSchemaBytes,
        )
        if (schemaDepth(inputSchema, 0, this.limits.maxSchemaDepth) > this.limits.maxSchemaDepth) {
          throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP normalized schema depth limit exceeded')
        }
        const schemaHash = hash(stableStringifyLimited(
          { name: raw.name, description, inputSchema },
          Buffer.byteLength(JSON.stringify(raw.name)) +
            Buffer.byteLength(JSON.stringify(description)) +
            Buffer.byteLength(normalizedSchema) +
            128,
        ))
        tools.push({ serverId, name: raw.name, canonicalName, ...(raw.title ? { title: raw.title } : {}), description, inputSchema, schemaHash, ...(raw.annotations ? { annotations: { ...raw.annotations } } : {}), discoveredAt })
      }
      cursor = nextCursor
      if (!cursor) break
      cursors.add(cursor)
    }
    tools.sort((left, right) => compareText(left.name, right.name))
    return { tools, warnings, catalogHash: hash(stableStringify(tools.map(({ canonicalName, description, schemaHash }) => ({ canonicalName, description, schemaHash })))) }
  }

  private async collectSecrets(
    serverId: string,
    values: Readonly<Record<string, string>>,
    oauthClientSecret?: string,
    extra: readonly string[] = [],
  ): Promise<readonly string[]> {
    const oauthSecrets = this.oauth ? await this.oauth.getSecretValues(serverId, oauthClientSecret) : (oauthClientSecret ? [oauthClientSecret] : [])
    const unique = new Set<string>()
    for (const value of [...Object.values(values), ...oauthSecrets, ...extra]) {
      if (value.length > 0) unique.add(value)
    }
    return [...unique]
  }

  private invalidateServerConnections(serverId: string): void {
    for (const [key, connection] of this.connections) if (key.startsWith(`${serverId}:`)) connection.validationState = 'unvalidated'
  }

  private queue(serverId: string): SerialQueue {
    let queue = this.queues.get(serverId)
    if (!queue) { queue = new SerialQueue(this.queueLimit); this.queues.set(serverId, queue) }
    return queue
  }

  private invalidateCatalogGeneration(serverId: string, generation: string): void {
    let invalidations = this.catalogInvalidations.get(serverId)
    if (!invalidations) {
      invalidations = new Set()
      this.catalogInvalidations.set(serverId, invalidations)
    }
    invalidations.add(generation)
  }

  private addTransientConnection(serverId: string, connection: ConnectionGeneration): void {
    let connections = this.transientConnections.get(serverId)
    if (!connections) {
      connections = new Set()
      this.transientConnections.set(serverId, connections)
    }
    connections.add(connection)
  }

  private removeTransientConnection(serverId: string, connection: ConnectionGeneration): void {
    const connections = this.transientConnections.get(serverId)
    if (!connections) return
    connections.delete(connection)
    if (connections.size === 0) this.transientConnections.delete(serverId)
  }

  private async closeTransientConnection(
    serverId: string,
    connection: ConnectionGeneration,
  ): Promise<void> {
    connection.retiring = true
    await connection.close()
    this.removeTransientConnection(serverId, connection)
  }

  private async releaseConnection(serverId: string, configFingerprint: string, connection: ConnectionGeneration): Promise<void> {
    connection.inFlight = Math.max(0, connection.inFlight - 1)
    if (connection.retiring && connection.inFlight === 0) {
      // 单次调用的清理失败不得阻塞串行队列；全局 close() 仍保留失败上抛。
      try {
        await connection.close()
        const key = `${serverId}:${configFingerprint}`
        if (this.connections.get(key) === connection) this.connections.delete(key)
      } catch {
        // 保留失败连接，供后续调用或 Gateway stop 重试关闭。
      }
    }
  }
}

class SerialQueue {
  private active = false
  private readonly waiting: Array<{
    resolve: (release: () => void) => void
    reject: (error: unknown) => void
    signal: AbortSignal
    onAbort: () => void
  }> = []

  constructor(private readonly limit: number) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortedToolError(signal))
    if (!this.active) { this.active = true; return Promise.resolve(() => this.release()) }
    if (this.waiting.length >= this.limit) return Promise.reject(runtimeError('MCP_SERVER_UNAVAILABLE', 'MCP server queue is full'))
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(entry)
        if (index >= 0) this.waiting.splice(index, 1)
        reject(abortedToolError(signal))
      }
      const entry = { resolve, reject, signal, onAbort }
      this.waiting.push(entry)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private release(): void {
    while (this.waiting.length > 0) {
      const next = this.waiting.shift()!
      next.signal.removeEventListener('abort', next.onAbort)
      if (!next.signal.aborted) { next.resolve(() => this.release()); return }
    }
    this.active = false
  }
}

/** 在连接剩余超时内建立 MCP 2026-07-28 订阅流，超时或取消时中止挂起的 listen 请求。 */
async function listenWithTimeout(
  client: McpClient,
  filter: { toolsListChanged: boolean },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<McpSubscription> {
  if (signal?.aborted) throw abortedToolError(signal)
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new McpTimeoutError(timeoutMs))
      }, timeoutMs)
      onAbort = () => {
        controller.abort()
        reject(abortedToolError(signal!))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    return await Promise.race([client.listen(filter, { signal: controller.signal }), interrupted])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** 校验直接 request('tools/call') 的响应结构，保持与 McpClient.callTool 一致的协议门禁。 */
function assertCallToolResult(value: unknown): asserts value is CallToolResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP tools/call result must be an object')
  }
  const result = value as Record<string, unknown>
  if (!('toolResult' in result) && !Array.isArray(result.content)) {
    throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP tools/call result must contain a content array')
  }
}

/** 检测工具输入 Schema 是否声明了无状态协议的 x-mcp-header 参数绑定。 */
function hasMcpHeaderAnnotation(schema: Record<string, unknown>): boolean {
  const properties = schema.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return false
  return Object.values(properties).some((property) =>
    Boolean(property && typeof property === 'object' && !Array.isArray(property) && 'x-mcp-header' in property),
  )
}

/** Windows 下 cross-spawn@7.1.2 不再隐式拆分 command 中的参数；补充排查提示。 */
function withWindowsStdioCommandHint(error: unknown, transport: McpServer['transport']): unknown {
  if (
    process.platform !== 'win32' ||
    transport.type !== 'stdio' ||
    transport.args.length > 0 ||
    !/\s/.test(transport.command) ||
    !isLowLevelConnectionError(error)
  ) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  const hint = 'On Windows, pass command arguments in args instead of embedding them in command.'
  const enriched = new Error(message.includes(hint) ? message : `${message} (${hint})`, { cause: error })
  return enriched
}

/** Pi connect() 不接收取消参数；为启动和 initialize 共用总时限，失败清理由调用方负责。 */
async function connectPiClient(
  client: McpClient,
  transport: McpTransport,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortedToolError(signal)
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new McpTimeoutError(timeoutMs)), timeoutMs)
      onAbort = () => reject(abortedToolError(signal!))
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
    await Promise.race([client.connect(transport), interrupted])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/** 沿用原有 stdio 继承白名单，显式禁止 Pi 默认继承 Gateway 的全部环境与凭据。 */
function stdioEnvironment(): Record<string, string> {
  const keys = process.platform === 'win32'
    ? ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES']
    : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER']
  return Object.fromEntries(keys.flatMap((key) => {
    const value = process.env[key]
    return value === undefined || value.startsWith('()') ? [] : [[key, value]]
  }))
}

/** Pi request() 只校验 JSON-RPC；逐页目录在计算大小、Hash 或读取字段前校验响应形状。 */
function assertToolCatalogPage(value: unknown): asserts value is ListToolsResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP tools/list result must be an object')
  }
  const page = value as Record<string, unknown>
  if (
    !Array.isArray(page.tools) ||
    (page.nextCursor !== undefined && page.nextCursor !== null && typeof page.nextCursor !== 'string')
  ) {
    throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP tools/list result has invalid tools or cursor')
  }
  for (const tool of page.tools) {
    if (
      !tool || typeof tool !== 'object' || Array.isArray(tool) ||
      typeof tool.name !== 'string' ||
      !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema) ||
      (tool.title !== undefined && typeof tool.title !== 'string') ||
      (tool.description !== undefined && typeof tool.description !== 'string') ||
      (tool.annotations !== undefined && (!tool.annotations || typeof tool.annotations !== 'object' || Array.isArray(tool.annotations)))
    ) {
      throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP tools/list result contains an invalid tool')
    }
  }
}

function findSnapshotTool(snapshot: McpRunSnapshot, canonicalName: string) {
  for (const server of snapshot.servers) {
    const tool = server.tools.find((item) => item.canonicalName === canonicalName)
    if (tool) return { server, tool }
  }
  return undefined
}

function fingerprintServer(server: McpServer): string {
  return server.configFingerprint
}

function catalogIdentity(
  server: McpServer,
): Readonly<Pick<McpServer, 'catalogConfigFingerprint' | 'catalogHash'>> {
  return {
    catalogConfigFingerprint: server.catalogConfigFingerprint,
    catalogHash: server.catalogHash,
  }
}

function catalogGeneration(server: McpServer): string {
  return stableStringify({
    catalogConfigFingerprint: server.catalogConfigFingerprint ?? null,
    catalogHash: server.catalogHash ?? null,
    updatedAt: server.updatedAt,
  })
}

/** 从实际配置和静态凭据计算跨重启稳定的执行摘要；不包含动态轮换的 OAuth Token，只允许摘要进入 Run 快照。 */
export function fingerprintMcpServerConfig(
  transport: McpServer['transport'],
  credentials: Readonly<Record<string, string>>,
  oauthClientSecret?: string,
): string {
  const protocol = transport.protocol === STATELESS_PROTOCOL_VERSION ? { protocol: transport.protocol } : {}
  const oauth = transport.type === 'streamable-http' && transport.oauth
    ? {
        oauth: {
          ...(transport.oauth.clientId ? { clientId: transport.oauth.clientId } : {}),
          ...(transport.oauth.callbackPort !== undefined ? { callbackPort: transport.oauth.callbackPort } : {}),
          ...(transport.oauth.callbackUrl ? { callbackUrl: transport.oauth.callbackUrl } : {}),
          ...(transport.oauth.scope ? { scope: transport.oauth.scope } : {}),
          ...(transport.oauth.clientName ? { clientName: transport.oauth.clientName } : {}),
          ...(transport.oauth.authServerMetadataUrl ? { authServerMetadataUrl: new URL(transport.oauth.authServerMetadataUrl).toString() } : {}),
          ...(transport.oauth.authorizationEndpoint ? { authorizationEndpoint: new URL(transport.oauth.authorizationEndpoint).toString() } : {}),
          ...(transport.oauth.tokenEndpoint ? { tokenEndpoint: new URL(transport.oauth.tokenEndpoint).toString() } : {}),
          ...(transport.oauth.issuer ? { issuer: transport.oauth.issuer } : {}),
        },
      }
    : {}
  const normalized = transport.type === 'stdio'
    ? { type: transport.type, command: transport.command, args: [...transport.args], environmentKeys: [...transport.environmentKeys].sort(), ...protocol }
    : { type: transport.type, url: new URL(transport.url).toString(), headerKeys: [...transport.headerKeys].sort(), ...protocol, ...oauth }
  const payload = oauthClientSecret
    ? { transport: normalized, credentials, oauthClientSecret }
    : { transport: normalized, credentials }
  return hash(stableStringify(payload))
}

/** 将 Pi MCP 结果脱敏并限制大小；文本与图片供模型消费，不支持的内容返回稳定错误。 */
type ResultItem = NonNullable<McpExecutionResult['content']>[number]

/** 先校验完整形态，再对直返与落盘共用的结果块联合脱敏；图片不打断跨块匹配。 */
function prepareResultProjection(response: Awaited<ReturnType<McpClient['callTool']>>, secrets: readonly string[]) {
  if ('toolResult' in response) throw runtimeError('MCP_RESULT_UNSUPPORTED', 'Task-based MCP tool results are not supported')
  if (response.isError !== undefined && typeof response.isError !== 'boolean') {
    throw runtimeError('MCP_PROTOCOL_ERROR', 'MCP result isError must be a boolean')
  }
  const items: ResultItem[] = []
  for (const item of response.content) {
    if (!item || typeof item !== 'object') {
      throw runtimeError('MCP_RESULT_UNSUPPORTED', 'MCP result content must be an object')
    }
    if (item.type === 'text') {
      if (typeof item.text !== 'string') throw runtimeError('MCP_RESULT_UNSUPPORTED', 'MCP text content must contain a string')
      items.push({ type: 'text', text: item.text })
    } else if (item.type === 'image') {
      if (typeof item.data !== 'string' || typeof item.mimeType !== 'string') {
        throw runtimeError('MCP_RESULT_UNSUPPORTED', 'MCP image content must contain string data and mimeType')
      }
      items.push({ type: 'image', data: item.data, mimeType: item.mimeType })
    } else {
      throw runtimeError('MCP_RESULT_UNSUPPORTED', `Unsupported MCP result content: ${redactSecrets(String(item.type), secrets)}`)
    }
  }
  // Pi 允许 JSON 原始值；不能用真值判断省略 null、false 或 0。
  const original = response.structuredContent
  const shape = { collision: false, entries: 0, depth: 0 }
  const value = original === undefined ? undefined : redactStructuredSecrets(original, secrets, shape)
  const compact = value === undefined ? undefined : stableStringify(value)
  if (compact !== undefined) items.push({ type: 'text', text: compact })
  const originalText = items.flatMap((item) => item.type === 'text' ? [item.text] : [])
  const safeText = redactSecretTextParts(originalText, secrets)
  let textIndex = 0
  return {
    items: items.map((item): ResultItem => item.type === 'text' ? { type: 'text', text: safeText[textIndex++]! } : item),
    originalText,
    safeText,
    structured: compact === undefined ? undefined : { original, value, compact, safeCompact: safeText.at(-1)!, ...shape },
  }
}

/** 只写可证实未破坏 JSON 结构的安全树；原始文本镜像在联合脱敏后才从交付投影去除。 */
function prepareResultFile(projection: ReturnType<typeof prepareResultProjection>, secrets: readonly string[]) {
  const { structured, originalText, safeText, items } = projection
  const { original, value, compact, safeCompact, collision, entries, depth } = structured!
  if (collision || compact !== safeCompact || containsSecret(compact, secrets) || Buffer.byteLength(compact) > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
    throw new Error('Cannot save an unambiguous redacted JSON result')
  }
  const originalCompact = secrets.length ? stableStringify(original) : compact
  if (originalCompact !== compact) {
    // 树内替换不能掩盖此前跨伴随块与 JSON 的命中；无法一致投影时不写文件。
    const rawText = redactSecretTextParts([...originalText.slice(0, -1), originalCompact], secrets)
    if (rawText.at(-1) !== redactSecrets(originalCompact, secrets) || rawText.slice(0, -1).some((text, index) => text !== safeText[index])) {
      throw new Error('Cannot safely preserve JSON after cross-block redaction')
    }
  }
  let textIndex = 0
  const companions = items.slice(0, -1).filter((item) => {
    if (item.type !== 'text') return true
    const text = originalText[textIndex++]!
    // 一次传输的字节数已受限；仅比较完整 JSON 文本块，独立说明不受影响。
    try { return stableStringify(JSON.parse(text)) !== originalCompact } catch { return true }
  })
  let jsonText = compact
  // 每个元素的缩进及换行开销在序列化前保守估计；放不下则保持紧凑串。
  if (Buffer.byteLength(compact) + entries * (4 * depth + 8) <= FILE_ATTACHMENT_LIMITS.maxFileBytes) {
    const pretty = JSON.stringify(value, null, 2)
    if (!containsSecret(pretty, secrets)) jsonText = pretty
  }
  return { jsonText, companions }
}

/** 引用整体预留预算；伴随文字按 JSON 转义后的字节数截取，允许的图片只填剩余空间。 */
function projectFileDelivery(toolCallId: string, delivery: SessionFileDelivery, companions: readonly ResultItem[], maxBytes: number,
  secrets: readonly string[], suppressImages: boolean, staged: NonNullable<McpExecutionResult['stagedFiles']>[number]): McpExecutionResult {
  const base = JSON.stringify(delivery)
  if (Buffer.byteLength(base) > maxBytes) throw new Error('File reference exceeds output budget')
  const textParts: string[] = []
  const images: Extract<ResultItem, { type: 'image' }>[] = []
  for (const item of companions) {
    if (item.type === 'text') textParts.push(item.text)
    else if (suppressImages || containsSecret(item.mimeType, secrets) || containsSecret(item.data, secrets)) textParts.push('[REDACTED]')
    else images.push(item)
  }
  const text = textParts.filter(Boolean).join('\n')
  const source = Buffer.from(text)
  let low = 0
  let high = Math.min(source.length, maxBytes - Buffer.byteLength(base))
  let output = base
  let included = 0
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    let end = middle
    while (end > 0 && (source[end]! & 0xc0) === 0x80) end--
    const candidate = end ? JSON.stringify({ ...delivery, text: source.subarray(0, end).toString('utf8') }) : base
    if (Buffer.byteLength(candidate) <= maxBytes) {
      output = candidate
      included = end
      low = middle + 1
    } else high = middle - 1
  }
  let remaining = maxBytes - Buffer.byteLength(output)
  let isTruncated = included < source.length
  const content: ResultItem[] = [{ type: 'text', text: output }]
  for (const image of images) {
    const bytes = Buffer.byteLength(image.data) + Buffer.byteLength(image.mimeType)
    if (bytes <= remaining) { content.push(image); remaining -= bytes }
    else isTruncated = true
  }
  return { result: { toolCallId, status: 'succeeded', output, isTruncated, durationMs: 0 },
    content, dispatched: true, stagedFiles: [staged] }
}

function projectResult(toolCallId: string, isError: boolean, items: readonly ResultItem[], maxOutputBytes: number,
  secrets: readonly string[], suppressImages: boolean): Pick<McpExecutionResult, 'result' | 'content'> {
  const output: string[] = []
  const content: NonNullable<McpExecutionResult['content']>[number][] = []
  let remainingContentBytes = maxOutputBytes
  let isTruncated = false

  const appendTextContent = (value: string) => {
    const limited = truncateUtf8(value, remainingContentBytes)
    if (limited.value) content.push({ type: 'text', text: limited.value })
    remainingContentBytes -= limited.bytes
    isTruncated ||= limited.truncated
  }

  for (const item of items) {
    if (item.type === 'text') {
      output.push(item.text)
      appendTextContent(item.text)
    } else if (item.type === 'image') {
      const safeMimeType = redactSecrets(item.mimeType, secrets)
      const placeholder = `[image:${safeMimeType}]`
      output.push(placeholder)
      const redactImage = suppressImages || safeMimeType !== item.mimeType || containsSecret(item.data, secrets)
      const imageBytes = Buffer.byteLength(item.data, 'utf8')
      if (!redactImage && imageBytes <= remainingContentBytes) {
        content.push({ type: 'image', data: item.data, mimeType: item.mimeType })
        remainingContentBytes -= imageBytes
      } else {
        if (!redactImage) isTruncated = true
        appendTextContent(redactImage ? '[REDACTED]' : placeholder)
      }
    }
  }
  const projection = truncateUtf8(output.join('\n'), maxOutputBytes)
  return {
    result: {
      toolCallId,
      status: isError ? 'failed' : 'succeeded',
      output: projection.value,
      ...(isError ? { errorCode: 'MCP_TOOL_ERROR' } : {}),
      isTruncated: isTruncated || projection.truncated,
      durationMs: 0,
    },
    content,
  }
}

function failedExecution(
  toolCallId: string,
  output: string,
  errorCode: string,
  dispatched: boolean,
): McpExecutionResult {
  return {
    result: {
      toolCallId,
      status: 'failed',
      output,
      errorCode,
      isTruncated: false,
      durationMs: 0,
    },
    content: output ? [{ type: 'text', text: output }] : [],
    dispatched,
  }
}

function truncateUtf8(value: string, maxBytes: number): { value: string; bytes: number; truncated: boolean } {
  const source = Buffer.from(value, 'utf8')
  if (source.byteLength <= maxBytes) return { value, bytes: source.byteLength, truncated: false }
  let boundary = Math.max(0, maxBytes)
  while (boundary > 0 && (source[boundary] & 0xc0) === 0x80) boundary--
  return {
    value: source.subarray(0, boundary).toString('utf8'),
    bytes: boundary,
    truncated: true,
  }
}

function sameOriginFetch(origin: URL, maxBytes: number) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let current = new URL(input instanceof Request ? input.url : input.toString(), origin)
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      if (current.origin !== origin.origin) throw runtimeError('MCP_CONNECTION_FAILED', 'Cross-origin MCP redirect is forbidden')
      const response = await fetch(current, { ...init, redirect: 'manual' })
      const headerBytes = [...response.headers].reduce(
        (total, [name, value]) => total + Buffer.byteLength(`${name}:${value}\r\n`),
        0,
      )
      if (headerBytes > maxBytes) {
        await response.body?.cancel()
        throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP response headers exceed the message limit')
      }
      if (response.status < 300 || response.status >= 400) {
        const length = Number(response.headers.get('content-length'))
        if (Number.isFinite(length) && length > maxBytes) {
          await response.body?.cancel()
          throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP response exceeds the message limit')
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
              await reader.cancel()
              controller.error(runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP response exceeds the message limit'))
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
      const location = response.headers.get('location')
      if (!location) return response
      await response.body?.cancel()
      current = new URL(location, current)
    }
    throw runtimeError('MCP_CONNECTION_FAILED', 'MCP redirect limit exceeded')
  }
}

function boundedTimeout(deadline: string, configured: number): number {
  const remaining = Date.parse(deadline) - Date.now()
  if (remaining <= 1) throw runtimeError('TOOL_TIMEOUT', 'MCP tool deadline exceeded')
  return Math.min(configured, remaining - 1)
}

function abortedToolError(signal: AbortSignal): Error & { code: string } {
  const timedOut = signal.reason === 'tool-timeout'
  return runtimeError(
    timedOut ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED',
    timedOut ? 'MCP tool preparation timed out' : 'MCP call was cancelled',
  )
}

/** Pi 仅提供逐块解码的 stderr，无法安全匹配跨块秘密；接触秘密后永久屏蔽该连接诊断。 */
function createDiagnosticSink(
  emit: (message: string) => void,
  secretValues: readonly string[],
  maxBytes: number,
): {
  write: (chunk: string) => void
  end: () => void
  suppress: () => void
} {
  let suppressed = secretValues.some((value) => value.length > 0)
  let emittedBytes = 0
  let ended = false

  return {
    write: (chunk) => {
      if (ended || suppressed || emittedBytes >= maxBytes) return
      const limited = truncateUtf8(chunk, Math.max(0, maxBytes - emittedBytes))
      emittedBytes += limited.bytes
      if (limited.value) emit(limited.value)
    },
    end: () => { ended = true },
    suppress: () => { suppressed = true },
  }
}

function pick(values: Readonly<Record<string, string>>, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap((key) => values[key] === undefined ? [] : [[key, values[key]]]))
}

function assertRequiredCredentials(
  server: McpServer,
  values: Readonly<Record<string, string>>,
): void {
  const keys = server.transport.type === 'stdio'
    ? server.transport.environmentKeys
    : server.transport.headerKeys
  if (keys.some((key) => !Object.hasOwn(values, key) || typeof values[key] !== 'string' || values[key].length === 0)) {
    throw runtimeError('MCP_CONFIG_INVALID', 'Required MCP credentials are missing')
  }
}

function hash(value: string): string { return crypto.createHash('sha256').update(value).digest('hex') }

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => compareText(left, right)).map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

function stableStringifyLimited(value: unknown, maxBytes: number): string {
  const chunks: string[] = []
  let bytes = 0
  const append = (chunk: string) => {
    bytes += Buffer.byteLength(chunk)
    if (bytes > maxBytes) {
      throw runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', 'MCP schema size limit exceeded')
    }
    chunks.push(chunk)
  }
  const visit = (item: unknown) => {
    if (Array.isArray(item)) {
      append('[')
      item.forEach((value, index) => {
        if (index > 0) append(',')
        visit(value)
      })
      append(']')
      return
    }
    if (item && typeof item === 'object') {
      append('{')
      Object.entries(item as Record<string, unknown>)
        .sort(([left], [right]) => compareText(left, right))
        .forEach(([key, value], index) => {
          if (index > 0) append(',')
          append(`${JSON.stringify(key)}:`)
          visit(value)
        })
      append('}')
      return
    }
    append(JSON.stringify(item) ?? 'null')
  }
  visit(value)
  return chunks.join('')
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function schemaDepth(value: unknown, depth = 0, limit = Number.POSITIVE_INFINITY): number {
  if (!value || typeof value !== 'object') return depth
  if (depth > limit) return depth
  let maximum = depth
  for (const item of Object.values(value as Record<string, unknown>)) {
    maximum = Math.max(maximum, schemaDepth(item, depth + 1, limit))
    if (maximum > limit) return maximum
  }
  return maximum
}

/** 把本地 JSON Pointer `$ref` 展开为当前 TypeBox Value 校验器可直接消费的 Schema。 */
function normalizeInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const resolvedReferences = new Map<string, unknown>()
  const resolve = (value: unknown, refs: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((item) => resolve(item, refs))
    if (!value || typeof value !== 'object') return value
    const object = value as Record<string, unknown>
    if ('$dynamicRef' in object || '$recursiveRef' in object) {
      throw new Error('dynamic or recursive references are not supported')
    }
    if ('$ref' in object) {
      if (typeof object.$ref !== 'string' || !object.$ref.startsWith('#/')) {
        throw new Error('only local JSON Pointer references are supported')
      }
      if (refs.includes(object.$ref)) throw new Error('circular JSON Schema reference is not supported')
      let resolvedTarget = resolvedReferences.get(object.$ref)
      if (!resolvedTarget) {
        const target = resolveJsonPointer(schema, object.$ref)
        if (!target || typeof target !== 'object' || Array.isArray(target)) {
          throw new Error(`unresolved JSON Schema reference: ${object.$ref}`)
        }
        resolvedTarget = resolve(target, [...refs, object.$ref])
        resolvedReferences.set(object.$ref, resolvedTarget)
      }
      const siblings = Object.fromEntries(Object.entries(object).filter(([key]) => key !== '$ref'))
      if (Object.keys(siblings).length === 0) return resolvedTarget
      return { allOf: [resolvedTarget, resolve(siblings, refs)] }
    }
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, resolve(item, refs)]))
  }
  const normalized = resolve(schema, [])
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    throw new Error('input schema is not an object')
  }
  return normalized as Record<string, unknown>
}

function resolveJsonPointer(root: Record<string, unknown>, pointer: string): unknown {
  let current: unknown = root
  for (const rawSegment of pointer.slice(2).split('/')) {
    let segment: string
    try {
      segment = decodeURIComponent(rawSegment).replaceAll('~1', '/').replaceAll('~0', '~')
    } catch {
      return undefined
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment) || Number(segment) >= current.length) return undefined
      current = current[Number(segment)]
      continue
    }
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function assertLimits(limits: McpCatalogLimits): void {
  if (Object.values(limits).some((value) => !Number.isInteger(value) || value <= 0)) throw runtimeError('MCP_CONFIG_INVALID', 'MCP catalog limits must be positive integers')
}

function normalizeError(
  error: unknown,
  fallbackCode: string,
  timeoutCode?: string,
  secrets: readonly string[] = [],
  mapProtocolErrors = false,
): Error & { code: string } {
  const oauthMapped = mapOAuthRuntimeError(error, secrets)
  if (oauthMapped) return oauthMapped
  const message = sanitizeMessage(error instanceof Error ? error.message : String(error), secrets)
  const stableCode = findStableErrorCode(error)
  if (stableCode) return runtimeError(stableCode, message)
  if (/^MCP (?:stdio message|SSE event) exceeds \d+ bytes$/i.test(message)) {
    return runtimeError('MCP_CATALOG_LIMIT_EXCEEDED', message)
  }
  if (mapProtocolErrors && isProtocolShapeError(error)) {
    return runtimeError('MCP_PROTOCOL_ERROR', message)
  }
  if (timeoutCode && (error instanceof McpTimeoutError || /timed?\s*out|timeout/i.test(message))) {
    return runtimeError(timeoutCode, message)
  }
  return runtimeError(fallbackCode, message)
}

function findStableErrorCode(error: unknown): string | undefined {
  let current = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && (code.startsWith('MCP_') || code.startsWith('TOOL_'))) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

function isProtocolShapeError(error: unknown): boolean {
  return error instanceof SyntaxError || (
    error instanceof McpError && [
      JSON_RPC_ERROR_CODES.parseError,
      JSON_RPC_ERROR_CODES.invalidRequest,
    ].some((code) => error.code === code)
  ) || (
    error instanceof Error && (
      error.name === 'ZodError' ||
      Array.isArray((error as Error & { issues?: unknown }).issues) ||
      /invalid (?:MCP |json-rpc|response)|(?:unexpected|unsupported MCP response) content type/i.test(error.message)
    )
  )
}

function isLowLevelConnectionError(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (
      typeof code === 'string' &&
      ['ENOENT', 'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'].includes(code)
    ) {
      return true
    }
    if (current instanceof TypeError && /fetch failed/i.test(current.message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function isServerMcpError(error: unknown): error is McpError {
  // Pi 把本地超时、取消和连接关闭分为独立异常；协议形状错误仍按通信失败处理。
  return error instanceof McpError && !isProtocolShapeError(error)
}

function sanitizeMessage(message: string, secrets: readonly string[]): string {
  const sanitized = redactSecrets(message, secrets)
  return truncateUtf8(sanitized, 2 * 1024).value
}

function redactStructuredSecrets(value: unknown, secrets: readonly string[], shape: { collision: boolean; entries: number; depth: number }, depth = 0): unknown {
  if (depth > 128) throw runtimeError('MCP_RESULT_UNSUPPORTED', 'MCP structured result is too deeply nested')
  shape.depth = Math.max(shape.depth, depth)
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (Array.isArray(value)) {
    shape.entries += value.length
    return value.map((item) => redactStructuredSecrets(item, secrets, shape, depth + 1))
  }
  if (value && typeof value === 'object') {
    const keys = new Set<string>()
    const entries = Object.entries(value).map(([key, item]) => {
      const safeKey = redactSecrets(key, secrets)
      if (keys.has(safeKey)) shape.collision = true
      keys.add(safeKey)
      return [safeKey, redactStructuredSecrets(item, secrets, shape, depth + 1)] as const
    })
    shape.entries += entries.length
    return Object.fromEntries(entries)
  }
  return value
}

function runtimeError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}
