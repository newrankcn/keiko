import { registerJobRoutes } from './routes/jobs.js'
import type { JobRunner } from '../../infrastructure/job-runner.js'
import type { AgentDeletionService } from '../../infrastructure/agent-deletion-service.js'
import { registerTelemetryRoutes } from './routes/telemetry.js'
import crypto from 'node:crypto'
import cors from '@fastify/cors'
import type { FastifyCorsOptions } from '@fastify/cors'
import websocket from '@fastify/websocket'
import { registerExtensionRoutes } from './routes/extensions.js'
import type { ExtensionManager } from '../../infrastructure/extension-manager.js'
import type { FileLogger } from '../../infrastructure/file-logger.js'
import {
  createGatewayTokenPrincipal,
  principalHasPermission,
  type AuthPrincipal,
  type AuthService,
} from '../../infrastructure/rbac/auth-service.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerEventStreamRoutes } from './routes/event-stream.js'
import { registerRbacRoutes } from './routes/rbac.js'

declare module 'fastify' {
  interface FastifyContextConfig {
    publicExtensionAsset?: boolean
    publicAuth?: boolean
    managedBrowserRoute?: boolean
    /** 仅真实升级可改用路由 preHandler 消费的单次票据；普通 HTTP 仍需 Bearer。 */
    ticketUpgrade?: boolean
    authenticatedOnly?: boolean
    requiredPermission?: import('@keiko/protocol/gateway').PermissionCode | readonly import('@keiko/protocol/gateway').PermissionCode[]
  }
  interface FastifyRequest {
    authPrincipal?: AuthPrincipal
    /** 仅标记未附带凭据的首次建号请求；只跳过本请求的 Bearer 校验。 */
    bootstrapWithoutCredentials?: true
  }
}
import fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify'
import type {
  AccessMode,
  AgentConfig,
  AgentCatalog,
  AgentSummary,
  AgentMemoryPort,
  MemoryRecallPort,
  MemoryCurationPort,
  HistoryStoragePort,
  AgentListResponse,
  ResolvedSessionRoutingSettings,
  SessionRouteStore,
  SessionStore,
  TaskRuntime,
  SandboxCapabilityPort,
  SkillCatalogPort,
  SkillManagementPort,
} from '@keiko/protocol'
import { normalizeAgentId, normalizeSandboxPlatform } from '@keiko/protocol'
import type { GatewayAccessSettings, GatewayStatusResponse, UpdateAgentAccessModeInput } from '@keiko/protocol/gateway'
import { BROWSER_CONTROL_MAX_BYTES, BROWSER_STREAM_PROTOCOL, EVENT_STREAM_PROTOCOL, TERMINAL_PROTOCOL, GATEWAY_ERROR_CODES, GATEWAY_PROTOCOL_VERSION, parseGatewayAccessSettings } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'
import { isAllowedOrigin } from './security.js'
import { registerGatewayResponses } from './response.js'
import { parseIfMatch, setEntityTag } from './concurrency.js'
import type { SettingsManager } from '../../infrastructure/settings-manager.js'
import { gatewayRoutePath } from './request-path.js'
import { isWebUiRequest, registerWebUiRoutes } from './web-ui.js'
import { registerApprovalRoutes } from './routes/approvals.js'
import { registerVaultRoutes } from './routes/vault.js'
import type { VaultService } from '../../infrastructure/vault-service.js'
import { registerGatewayRoutes } from './routes/gateway.js'
import { registerGatewayAccessRoutes } from './routes/gateway-access.js'
import { registerTerminalRoutes } from './routes/terminal.js'
import { registerManagedBrowserRoutes } from './routes/browser.js'
import type { ManagedBrowser } from '../../infrastructure/browser/managed-browser.js'
import { browserAuthenticationId } from '../../infrastructure/browser/access.js'
import { registerRunRoutes } from './routes/runs.js'
import { registerSessionInputRoutes } from './routes/session-inputs.js'
import type { SessionInputService } from '../../infrastructure/session-input-service.js'
import { registerAttachmentRoutes } from './routes/attachments.js'
import type { ChatAttachmentService } from '../../infrastructure/chat-attachment-service.js'
import type { SandboxFileStore } from '../../infrastructure/sandbox/sandbox-file-store.js'
import { registerPlanRoutes } from './routes/plans.js'
import { registerTaskGroupRoutes } from './routes/task-groups.js'
import type { SessionPlanService } from '../../infrastructure/session-plan-service.js'
import { registerSessionRoutes } from './routes/sessions.js'
import { registerSystemRoutes } from './routes/system.js'
import { registerFileManagerRoutes } from './routes/file-manager.js'
import { resolveDirectoryAccessMode } from './directory-access.js'
import { registerProjectRoutes } from './routes/projects.js'
import { registerWorktreeRoutes } from './routes/worktrees.js'
import type { ProjectWorktreeService } from '../../infrastructure/project-worktree-service.js'
import { registerGitRoutes } from './routes/git.js'
import type { GitCommitService } from '../../infrastructure/git-commit-service.js'
import { registerAgentConfigurationRoutes } from './routes/agents.js'
import { buildAgentSummaryView, type AgentConfigurationService } from '../../infrastructure/agent-configuration-service.js'
import { registerModelProviderRoutes } from './routes/model-providers.js'
import { registerOrcaRoutes } from './routes/orca-token-plan.js'
import type { OrcaCatalog } from '../../infrastructure/orca-token-plan/catalog.js'
import type { ModelProviderService } from '../../infrastructure/model-provider-service.js'
import type { McpServerService } from '../../infrastructure/mcp-server-service.js'
import { registerMcpRoutes } from './routes/mcp.js'
import { registerMemoryRoutes } from './routes/memory.js'
import { registerMemoryCurationRoutes } from './routes/memory-curations.js'
import { registerSkillRoutes } from './routes/skills.js'
import type { ChannelManager } from '../../channels/channel-manager.js'
import type { ChannelConfigurationService } from '../../infrastructure/channel-configuration-service.js'
import { registerChannelRoutes } from './routes/channels.js'
import { readKeikoVersion } from '../../infrastructure/keiko-version.js'
import { resolveHomeDirectory } from '../../infrastructure/storage-path.js'
import type { SystemSettingsService } from '../../infrastructure/system-settings-service.js'
import type { WebUpdateService } from '../../infrastructure/web-update-service.js'
import type { GatewayRestartService } from '../../infrastructure/gateway-restart.js'
import type { BackupService } from '../../infrastructure/backup/backup-service.js'
import { registerBackupRoutes } from './routes/backup.js'
import type { AutomationService } from '../../infrastructure/automations/automation-service.js'
import { registerAutomationRoutes } from './routes/automations.js'

export { isAllowedOrigin } from './security.js'

// Vite 的默认开发端口。浏览器票据仍绑定浏览器实际发送的 Origin。
const LOCAL_BROWSER_DEVELOPMENT_ORIGINS = ['http://localhost:16270', 'http://127.0.0.1:16270', 'http://[::1]:16270']

/** 构建 Gateway HTTP/SSE 接入层所需的显式依赖。 */
export interface ServerDependencies {
  /** 与应用生命周期共用诊断日志；失败请求不依赖 Fastify 的独立日志开关。 */
  logger?: Pick<FileLogger, 'log'>
  /** 启动访问配置；HTTP、SSE 和 WS 共用对外 URL 与额外来源的快照。 */
  gatewayAccess?: GatewayAccessSettings
  /** 宿主显式提供时，允许读取网络设置；managed 表示配置由 AppConfig 全量接管。 */
  gatewayAccessManagement?: { settings: SettingsManager; managed: boolean }
  /** 实例级观察采集与查询；缺失时不公开系统观察能力。 */
  telemetry?: import('@keiko/protocol').TelemetryPort & import('@keiko/protocol').TraceQueryPort
  attachments?: ChatAttachmentService
  inputs?: SessionInputService
  plans?: SessionPlanService
  /** 当前 Gateway 实例共享的网页浏览器；缺失时不注册页面控制入口。 */
  managedBrowser?: ManagedBrowser
  /** 仅由开发模式且回环监听的宿主开启，允许默认 Vite 来源申请画面票据和升级。 */
  allowLocalBrowserDevelopmentOrigins?: boolean
  /** 独立更新偏好与只读版本检查；缺失时管理接口返回不可用。 */
  systemSettings?: SystemSettingsService
  /** 一次性更新协调与统一写入口门禁。 */
  systemUpdates?: WebUpdateService
  /** 独立服务重启；缺失时不开放提交。 */
  systemRestart?: Pick<GatewayRestartService, 'status' | 'operation' | 'submit' | 'isBlocked'>
  /** 整机加密备份导出与待重启恢复协调。 */
  systemBackups?: BackupService
  extensions?: ExtensionManager
  store: SessionStore
  workspaceService: WorkspaceService
  worktrees?: ProjectWorktreeService
  /** 用户显式发起的 Git 提交、推送与提交信息生成；缺失时不公开对应接口。 */
  gitCommits?: GitCommitService
  runtime: TaskRuntime
  /** 审批已人工决策后通知宿主清理重启保留的审批到期定时器。 */
  onApprovalResolved?: (approvalId: string) => void
  vault?: VaultService
  /** 内置 RBAC 与 JWT 认证服务；内存测试服务器可省略，省略时仅保留 gateway-token 超级主体。 */
  authService?: AuthService
  agentConfig: AgentConfig
  /** 已装配的多 Agent 集合。 */
  agents?: AgentCatalog
  /** Agent 的在线增删、配置详情与原子更新；缺失时不公开管理路由。 */
  agentConfiguration?: AgentConfigurationService
  jobs?: JobRunner
  agentDeletion?: AgentDeletionService
  /** 由应用保存并更新 Agent 访问模式；未装配时拒绝管理请求。 */
  updateAgentAccessMode?: (agentId: string, accessMode: AccessMode, expectedRevision?: string) => AgentSummary
  /** Gateway 当前状态快照，供健康检查、状态查询和就绪门禁使用。 */
  getGatewayStatus?: () => GatewayStatusResponse
  /** 安装健康检查可先就绪；普通业务须等待宿主完成历史任务恢复。 */
  isBusinessReady?: () => boolean
  /** 已解析的 Bearer Token；未提供时仅允许显式关闭认证的测试服务器。 */
  gatewayToken?: string
  /** 是否强制要求业务请求携带 gatewayToken。 */
  requireAuth?: boolean
  /** 可选的模型供应商配置服务；内存测试服务器可不装配。 */
  modelProviderService?: ModelProviderService
  orca?: OrcaCatalog
  /** MCP Server、Catalog 和 Agent 绑定管理服务。 */
  mcpServerService?: McpServerService
  /** 消息渠道状态、门禁与收口控制面。 */
  channelManager?: ChannelManager
  /** 企业微信非敏感设置和独立凭据管理；保存后重启连接生效。 */
  channelConfiguration?: ChannelConfigurationService
  /** Skill 查询与脱敏诊断服务。 */
  skillCatalog?: SkillCatalogPort
  /** Skill 安装、预检、详情与卸载管理服务。 */
  skillManagement?: SkillManagementPort
  /** Agent 文件记忆与开关管理，不授予任意文件访问权。 */
  memory?: AgentMemoryPort
  recall?: MemoryRecallPort
  curations?: MemoryCurationPort
  memoryFacts?: SessionStore & HistoryStoragePort
  /** 主会话当前指针与 CAS reset 能力。 */
  sessionRoutes?: SessionRouteStore
  sessionRoutingSettings?: ResolvedSessionRoutingSettings
  /** 自动化规则管理、调度预览与草稿优化服务。 */
  automations?: AutomationService
  /** 实例级本地沙盒平台检测与隔离自检端口。 */
  sandboxCapabilities?: SandboxCapabilityPort
  /** 会话级通用与沙盒文件存储服务。 */
  sandboxFiles?: SandboxFileStore
}

function safeTokenEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return (
    actualBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(actualBytes, expectedBytes)
  )
}

function createDefaultGatewayStatus(deps: Pick<
  ServerDependencies,
  'modelProviderService' | 'orca' | 'agentConfiguration' | 'jobs' | 'agentDeletion' | 'mcpServerService' | 'channelManager' | 'memory' | 'attachments' | 'sandboxFiles' | 'inputs' | 'worktrees' | 'gitCommits' | 'plans' | 'systemSettings' | 'systemUpdates' | 'systemBackups' | 'telemetry' | 'vault' | 'authService' | 'skillManagement' | 'managedBrowser' | 'requireAuth' | 'gatewayToken' | 'automations' | 'sandboxCapabilities'
>): GatewayStatusResponse {
  const sandbox = deps.sandboxCapabilities?.getSummary()
  return {
    instanceId: 'test-instance',
    pid: process.pid,
    version: readKeikoVersion(),
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    host: '127.0.0.1',
    port: 0,
    state: 'ready',
    startedAt: new Date(0).toISOString(),
    dataRoot: '',
    homeDirectory: resolveHomeDirectory(),
    executable: process.argv[1] ?? process.execPath,
    platform: sandbox?.platform ?? normalizeSandboxPlatform(process.platform),
    ...(sandbox ? { sandbox } : {}),
    capabilities: [
      'runs',
      ...(deps.sandboxCapabilities ? ['sandbox-execution' as const] : []),
      'sse',
      'event-stream-ws',
      'notifications-stream',
      'approvals',
      ...(deps.orca ? ['orca-token-plan' as const] : []),
      ...(deps.vault ? ['secret-vault' as const] : []),
      ...(deps.authService ? ['user-auth' as const] : []),
      'recovery',
      'agents',
      ...(deps.agentConfiguration ? ['agent-management' as const] : []),
      ...(deps.agentDeletion ? ['agent-permanent-deletion' as const] : []),
      ...(deps.jobs ? ['jobs' as const] : []),
      'global-sessions',
      'run-working-directory',
      'projects',
      ...(deps.worktrees ? ['project-worktrees' as const] : []),
      'file-manager',
      ...(deps.gitCommits ? ['git-commits' as const] : []),
      'agent-access-modes',
      'agent-skills',
      ...(deps.skillManagement ? ['skill-management' as const] : []),
      'conversation-history',
      ...(deps.telemetry ? ['system-traces' as const] : []),
      ...(deps.plans ? ['session-plans' as const, 'plan-implementation' as const] : []),
      'inline-commands',
      'inline-references',
      ...(deps.managedBrowser ? ['managed-browser' as const] : []),
      ...(deps.authService && (deps.requireAuth ?? Boolean(deps.gatewayToken)) ? ['workspace-terminal' as const] : []),
      ...(deps.systemSettings ? ['system-settings' as const] : []),
      ...(deps.systemUpdates ? ['system-update' as const] : []),
      ...(deps.systemBackups ? ['system-backup' as const] : []),
      ...(deps.attachments ? ['chat-images' as const] : []),
      ...(deps.attachments && deps.sandboxFiles && deps.inputs ? ['chat-attachments' as const, 'sandbox-chat-attachments' as const] : []),
      ...(deps.inputs ? ['session-input-queue' as const] : []),
      ...(deps.memory ? ['agent-memory' as const] : []),
      ...(deps.modelProviderService ? ['model-providers' as const] : []),
      ...(deps.mcpServerService ? ['mcp-management' as const, 'mcp-direct-catalog' as const] : []),
      ...(deps.channelManager ? ['message-channels' as const] : []),
      ...(deps.automations ? ['automations' as const] : []),
    ],
  }
}

/**
 * 构建 Fastify HTTP/SSE 接入服务器。
 * 全局安全策略和错误映射先注册，各资源路由随后共享同一依赖快照。
 * onCreate 在首次异步注册前交出服务器引用，装配失败时仍由调用方关闭并处理关闭失败。
 */
export async function buildServer(deps: ServerDependencies, onCreate?: (server: FastifyInstance) => void): Promise<FastifyInstance> {
  const gatewayAccess = parseGatewayAccessSettings(deps.gatewayAccess)
  const { basePath = '/', publicUrl } = gatewayAccess
  const allowedOrigins = [...new Set([
    ...(gatewayAccess.controlUi?.allowedOrigins ?? []),
    ...(publicUrl ? [new URL(publicUrl).origin] : []),
  ])]
  const app = fastify({
    logger: false, requestIdHeader: false, genReqId: () => crypto.randomUUID(), routerOptions: { maxParamLength: 256 },
    frameworkErrors: (error, _request, reply: FastifyReply) => {
      // URL 在路由匹配前被拒绝时，Fastify 的默认消息可能带整个请求目标，包括 OAuth 查询参数。
      if (error.code === 'FST_ERR_BAD_URL' || error.code === 'FST_ERR_MAX_PARAM_LENGTH') {
        return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
          .code(error.statusCode ?? 400).send({ code: error.code, message: '请求地址格式无效', statusCode: error.statusCode ?? 400 })
      }
      return reply.send(error)
    },
  })
  onCreate?.(app)
  registerGatewayResponses(app, deps.logger)
  const requireAuth = deps.requireAuth ?? Boolean(deps.gatewayToken)
  const getGatewayStatus = (): GatewayStatusResponse => ({
    ...(deps.getGatewayStatus?.() ?? createDefaultGatewayStatus(deps)),
    basePath,
  })

  if (requireAuth && !deps.gatewayToken) {
    const error = new Error('Gateway authentication token is not configured')
    ;(error as Error & { code: string }).code = GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED
    throw error
  }

  const terminalAuth = requireAuth ? deps.authService : undefined
  await app.register(websocket, {
    options: { maxPayload: BROWSER_CONTROL_MAX_BYTES, perMessageDeflate: false,
      handleProtocols: protocols => protocols.has(EVENT_STREAM_PROTOCOL) ? EVENT_STREAM_PROTOCOL
        : protocols.has(TERMINAL_PROTOCOL) ? TERMINAL_PROTOCOL
        : protocols.has(BROWSER_STREAM_PROTOCOL) ? BROWSER_STREAM_PROTOCOL : false },
    errorHandler: (_error, socket) => socket.terminate(),
    preClose: async () => {
      deps.managedBrowser?.beginDrain()
      for (const socket of app.websocketServer.clients) socket.terminate()
      await new Promise<void>((resolve, reject) => app.websocketServer.close(error => error ? reject(error) : resolve()))
    },
  })

  // 在同一 Fastify 作用域挂载全部入口，未带前缀的请求由根级 404 处理。
  await app.register(async (app) => {
    app.addHook('onRoute', (route) => {
      route.config = { ...route.config, gatewayRoutePath: route.routePath || '/' }
    })
    // 插件会关闭未通过校验的升级连接，明确告知客户端不可将该连接放回池中。
    app.addHook('onRequest', async (request, reply) => {
      if (request.ws) reply.header('Connection', 'close')
    })
    await app.register(cors, () => (request: FastifyRequest, callback: (error: Error | null, options: FastifyCorsOptions) => void) => {
      if (request.routeOptions.config.publicExtensionAsset) {
        callback(null, { origin: '*', methods: ['GET', 'HEAD'], credentials: false })
        return
      }
      callback(null, {
        origin: (origin, done) => {
          const requestPath = request.raw.url?.split('?')[0] ?? ''
          // 首个管理员初始化是刻意开放的自助入口，允许远程浏览器跨域提交。
          if ((request.method === 'POST' || request.method === 'OPTIONS') && requestPath.endsWith('/v1/auth/bootstrap')) {
            done(null, true)
          } else if (isAllowedOrigin(origin, allowedOrigins)) done(null, true)
          else done(new Error('CORS Not Allowed'), false)
        },
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        exposedHeaders: ['X-Keiko-Request-Id', 'Content-Disposition', 'ETag'],
        allowedHeaders: [
          'Content-Type',
          'Authorization',
          'Idempotency-Key',
          'If-Match',
          'If-None-Match',
          'X-Keiko-Client',
          'Last-Event-ID',
          'X-Keiko-File-Name',
        ],
      })
    })

    app.addHook('onRequest', async (request, reply) => {
      if (request.routeOptions.config.publicExtensionAsset) {
        reply.header('Access-Control-Allow-Origin', '*').header('Cross-Origin-Resource-Policy', 'cross-origin').header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      }
    })

    app.addHook('onRequest', async (request) => {
      const routePath = gatewayRoutePath(request)
      const config = request.routeOptions.config
      if (request.ws) {
        if (config.ticketUpgrade) return
        throw Object.assign(new Error('此路由不支持 WebSocket 升级'), { code: 'ROUTE_NOT_FOUND' })
      }
      if (
        config.publicAuth ||
        routePath === '/health' ||
        isWebUiRequest(request.method, routePath) ||
        config.publicExtensionAsset
      ) return

      // 唯一无 Token 的写入口是首个管理员初始化；有显式凭据时仍须通过普通 Bearer 校验。
      if (request.method === 'POST' && routePath === '/v1/auth/bootstrap' && request.headers.authorization === undefined) {
        request.bootstrapWithoutCredentials = true
        return
      }

      if (!requireAuth) {
        const authorization = request.headers.authorization
        if (deps.authService && authorization?.startsWith('Bearer ')) {
          const token = authorization.slice('Bearer '.length).trim()
          const principal = token
            ? deps.authService.authenticateBearerToken(token, {
                remoteAddress: request.raw.socket.remoteAddress,
                clientId: typeof request.headers['x-keiko-client'] === 'string' ? request.headers['x-keiko-client'] : undefined,
              })
            : null
          if (!principal) {
            throw Object.assign(new Error('Gateway authentication token is invalid'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID })
          }
          request.authPrincipal = principal
          return
        }
        request.authPrincipal = createGatewayTokenPrincipal()
        return
      }

      const authorization = request.headers.authorization
      if (!authorization || !authorization.startsWith('Bearer ')) {
        throw Object.assign(new Error('Gateway authentication token is required'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED })
      }

      const token = authorization.slice('Bearer '.length).trim()
      if (!token) {
        throw Object.assign(new Error('Gateway authentication token is invalid'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID })
      }

      if (deps.authService) {
        const principal = deps.authService.authenticateBearerToken(token, {
          remoteAddress: request.raw.socket.remoteAddress,
          clientId: typeof request.headers['x-keiko-client'] === 'string' ? request.headers['x-keiko-client'] : undefined,
        })
        if (!principal) {
          throw Object.assign(new Error('Gateway authentication token is invalid'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID })
        }
        request.authPrincipal = principal
        return
      }

      if (!safeTokenEqual(token, deps.gatewayToken!)) {
        throw Object.assign(new Error('Gateway authentication token is invalid'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID })
      }
      request.authPrincipal = createGatewayTokenPrincipal()
    })

    const assertRestartWritable = () => {
      if (deps.systemRestart?.isBlocked()) {
        throw Object.assign(new Error('服务正在重启，请稍后再试。'), { code: 'GATEWAY_RESTART_BUSY' })
      }
    }
    app.addHook('onRequest', async (request) => {
      if (request.routeOptions.config.publicExtensionAsset) return
      const requestPath = gatewayRoutePath(request) ?? ''
      if (
        !requestPath.startsWith('/v1/') ||
        requestPath === '/v1/gateway/status' ||
        requestPath === '/v1/auth/mode' ||
        requestPath === '/v1/auth/login' ||
        requestPath === '/v1/auth/me' ||
        requestPath === '/v1/auth/logout'
      ) return

      const state = getGatewayStatus().state
      if (state === 'ready' && deps.isBusinessReady?.() === false) {
        throw Object.assign(new Error('Gateway 正在完成安装或恢复历史任务，请稍后重试。'), { code: GATEWAY_ERROR_CODES.GATEWAY_NOT_READY })
      }
      const writes = request.method !== 'GET' || request.ws
      if (writes && !requestPath.endsWith('/cancel') && requestPath !== '/v1/system/restart') assertRestartWritable()
      if (deps.systemUpdates?.isBlocked() && writes && !requestPath.endsWith('/cancel') &&
          requestPath !== '/v1/system/updates/apply' && requestPath !== '/v1/system/restart') {
        throw Object.assign(new Error('Gateway 正在更新，请稍后重试。'), { code: 'KEIKO_UPDATE_BUSY' })
      }
      const allowedWhileDraining = !request.ws && (request.method === 'GET' || requestPath.endsWith('/cancel'))
      if (state === 'ready' || (state === 'draining' && allowedWhileDraining)) return

      throw Object.assign(new Error(`Keiko Gateway is ${state}`), { code: GATEWAY_ERROR_CODES.GATEWAY_NOT_READY })
    })

    // Default-Deny 路由级权限守卫：所有 /v1/* 业务路由必须显式声明 publicAuth / authenticatedOnly / requiredPermission。
    app.addHook('preHandler', async (request) => {
      const requestPath = gatewayRoutePath(request)
      if (!requestPath || !requestPath.startsWith('/v1/')) return
      const config = request.routeOptions.config
      if (config.publicAuth || config.publicExtensionAsset || (request.ws && config.ticketUpgrade) || request.bootstrapWithoutCredentials) return
      const principal = request.authPrincipal
      if (!principal) {
        throw Object.assign(new Error('Gateway authentication token is required'), { code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED })
      }
      if (config.authenticatedOnly) return
      if (config.requiredPermission && principalHasPermission(principal, config.requiredPermission)) return
      throw Object.assign(new Error('当前账号缺少执行此操作的权限'), { code: GATEWAY_ERROR_CODES.PERMISSION_DENIED })
    })

    const agentOperations = new WeakMap<FastifyRequest, () => void>()
    app.addHook('preHandler', async (request) => {
      const params = request.params as { agentId?: string; projectId?: string } | undefined
      let agentId = params?.agentId
      if (!agentId && params?.projectId) agentId = (await deps.store.getProject(params.projectId))?.agentId
      if (!agentId || !deps.agentDeletion || request.method === 'DELETE' && gatewayRoutePath(request) === '/v1/agents/:agentId' ||
          gatewayRoutePath(request) === '/v1/agents/:agentId/deletion-preview') return
      agentOperations.set(request, deps.agentDeletion.enter(agentId))
    })
    const releaseAgentOperation = (request: FastifyRequest) => { agentOperations.get(request)?.(); agentOperations.delete(request) }
    app.addHook('onResponse', async (request) => releaseAgentOperation(request))
    app.addHook('onError', async (request) => releaseAgentOperation(request))
    if (deps.jobs && deps.agentDeletion) registerJobRoutes(app, deps.jobs, deps.agentDeletion)
    if (deps.telemetry) registerTelemetryRoutes(app, deps.telemetry, deps.store)
    registerWebUiRoutes(app, basePath)
    registerGatewayRoutes(app, getGatewayStatus)
    const streamOrigins = deps.allowLocalBrowserDevelopmentOrigins
      ? [...allowedOrigins, ...LOCAL_BROWSER_DEVELOPMENT_ORIGINS]
      : allowedOrigins
    const writesAllowed = () => getGatewayStatus().state === 'ready' && deps.isBusinessReady?.() !== false &&
      !deps.systemUpdates?.isBlocked() && !deps.systemRestart?.isBlocked()
    const disconnectEventStreams = registerEventStreamRoutes(app, {
      store: deps.store,
      agentConfig: deps.agentConfig,
      agents: deps.agents,
      sandboxCapabilities: deps.sandboxCapabilities,
      inputs: deps.inputs,
      managedBrowser: deps.managedBrowser,
      automations: deps.automations,
      authService: deps.authService,
      requireAuth,
      allowedOrigins: streamOrigins,
    })
    const terminals = terminalAuth && registerTerminalRoutes(app, {
      authService: terminalAuth, allowedOrigins: streamOrigins, writesAllowed, logger: deps.logger,
      workspaceService: deps.workspaceService, agentConfig: deps.agentConfig, agents: deps.agents, store: deps.store,
    })
    if (deps.authService) {
      registerAuthRoutes(app, deps.authService, {
        onLogout(token, principal, revokeAll) {
          terminals?.logout(token, principal, revokeAll)
          disconnectEventStreams(token)
          deps.managedBrowser?.disconnectAuthentication(browserAuthenticationId(token))
        },
        onRenew(principal, token) {
          terminals?.renew(principal, token)
        },
      })
      registerRbacRoutes(app, deps.authService)
    }
    if (deps.managedBrowser) registerManagedBrowserRoutes(app, deps.managedBrowser, {
      authService: deps.authService,
      allowAnonymous: !requireAuth,
      allowedOrigins: streamOrigins, writesAllowed,
    })
    registerSystemRoutes(app, requireAuth ? deps : { ...deps, systemRestart: undefined })
    if (deps.gatewayAccessManagement) {
      registerGatewayAccessRoutes(app, { ...deps.gatewayAccessManagement, publicUrl, getStatus: getGatewayStatus })
    }
    await registerFileManagerRoutes(app)
    if (deps.gitCommits) {
      registerGitRoutes(app, {
        gitCommits: deps.gitCommits, workspaceService: deps.workspaceService, agentConfig: deps.agentConfig,
        store: deps.store, agents: deps.agents,
      })
    }
    // 仅公开选路所需的摘要，避免把提示词或模型实例暴露给客户端。
    app.get('/v1/agents', { config: { authenticatedOnly: true } }, async (): Promise<AgentListResponse> => ({
      defaultAgentId: deps.agentConfig.id,
      agents: (deps.agents ? [...deps.agents.values()] : [deps.agentConfig])
        .filter((agent) => !deps.agentDeletion?.isDeleting(agent.id))
        .map((agent) => buildAgentSummaryView(agent, deps.sandboxCapabilities)),
    }))
    if (deps.agentConfiguration) registerAgentConfigurationRoutes(app, deps.agentConfiguration)
    app.put('/v1/agents/:agentId/access-mode', { config: { requiredPermission: 'agent:manage' } }, async (request, reply) => {
      const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
      const body = request.body as Partial<UpdateAgentAccessModeInput> | undefined
      if (
        !body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== 'accessMode') ||
        (body.accessMode !== 'auto' && body.accessMode !== 'full')
      ) {
        throw Object.assign(new Error('accessMode must be either "auto" or "full"'), { code: 'INVALID_ARGUMENTS' })
      }
      if (!deps.updateAgentAccessMode) {
        throw Object.assign(new Error('Agent access mode is managed by the application host'), {
          code: GATEWAY_ERROR_CODES.AGENT_ACCESS_MODE_MANAGED_EXTERNALLY,
        })
      }
      const agent = deps.updateAgentAccessMode(agentId, body.accessMode, parseIfMatch(request))
      setEntityTag(reply, agent.revision)
      return { agent }
    })
    app.get('/v1/agents/:agentId/skills', { config: { authenticatedOnly: true } }, async (request) => {
      const agentId = normalizeAgentId((request.params as { agentId: string }).agentId)
      const agent = deps.agents?.get(agentId) ?? (deps.agentConfig.id === agentId ? deps.agentConfig : undefined)
      if (!agent) {
        throw Object.assign(new Error(`Agent not found: ${agentId}`), { code: 'AGENT_NOT_FOUND' })
      }
      if ((agent.executionMode ?? 'host') === 'sandbox') {
        return { agentId, directorySelection: 'agent' as const, skills: [], diagnostics: [] }
      }
      const query = request.query as { path?: unknown; sessionId?: unknown; permissionMode?: unknown }
      if (query.path !== undefined && typeof query.path !== 'string') {
        throw Object.assign(new Error('path must be a string'), { code: 'INVALID_ARGUMENTS' })
      }
      const mode = await resolveDirectoryAccessMode(agent, deps.store, query, {
        principal: request.authPrincipal,
        enforcePrincipal: true,
      })
      const directorySelection = query.path === undefined ? 'agent' : 'current'
      const directory = query.path === undefined ? agent.workspace : query.path
      const workingDirectory = directory
        ? deps.workspaceService.resolveWorkingDirectory(directory, mode)
        : null
      if (!deps.skillCatalog) return { agentId, directorySelection, skills: [], diagnostics: [] }
      const result = await deps.skillCatalog.list({ agentId, workingDirectory })
      return { ...result, directorySelection }
    })
    registerProjectRoutes(app, deps)
    if (deps.worktrees) registerWorktreeRoutes(app, deps.worktrees)
    registerSessionRoutes(app, deps)
    registerTaskGroupRoutes(app, deps.store)
    if (deps.plans) registerPlanRoutes(app, deps.plans)
    if (deps.attachments || deps.sandboxFiles) await registerAttachmentRoutes(app, deps.attachments, deps.sandboxFiles)
    registerRunRoutes(app, deps, allowedOrigins)
    if (deps.inputs) registerSessionInputRoutes(app, deps.inputs, deps.store, allowedOrigins, deps)
    registerApprovalRoutes(app, deps)
    if (deps.vault) registerVaultRoutes(app, deps.vault)
    if (deps.modelProviderService) {
      registerModelProviderRoutes(app, deps.modelProviderService)
    }
    if (deps.orca) registerOrcaRoutes(app, deps.orca, { publicUrl, getGatewayStatus, writesAllowed, development: deps.allowLocalBrowserDevelopmentOrigins })
    if (deps.mcpServerService) registerMcpRoutes(app, deps.mcpServerService, writesAllowed)
    if (deps.extensions) registerExtensionRoutes(app, deps.extensions)
    if (deps.channelManager) registerChannelRoutes(app, deps.channelManager, deps.channelConfiguration)
    if (deps.memory) registerMemoryRoutes(app, deps.memory, deps.recall, deps.memoryFacts)
    if (deps.curations) registerMemoryCurationRoutes(app, deps.curations)
    if (deps.skillManagement) await registerSkillRoutes(app, deps.skillManagement)
    if (deps.systemBackups) await registerBackupRoutes(app, deps.systemBackups, assertRestartWritable)
    if (deps.automations) registerAutomationRoutes(app, deps.automations)
  }, { prefix: basePath === '/' ? '' : basePath })

  return app
}
