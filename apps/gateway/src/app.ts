import { ExtensionApplication } from './infrastructure/extension-application.js'
import { VaultService } from './infrastructure/vault-service.js'
import { RbacStore } from './infrastructure/rbac/rbac-store.js'
import { AuthService } from './infrastructure/rbac/auth-service.js'
import { createVaultTools } from './infrastructure/vault-tools.js'
import { SqliteConversationEntries } from './infrastructure/database/sqlite-conversation-entries.js'
import { JobRunner } from './infrastructure/job-runner.js'
import { SqliteJobStore } from './infrastructure/database/sqlite-job-store.js'
import { unresolvedAgentDeletions } from './infrastructure/database/job-agent-gates.js'
import { agentDeleteArgs, channelCleanupArgs } from './infrastructure/job-arguments.js'
import { AgentDeletionService } from './infrastructure/agent-deletion-service.js'
import { SystemTelemetry } from './infrastructure/telemetry/service.js'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ExtensionManager } from './infrastructure/extension-manager.js'
import { AgentConfigurationService, buildAgentSummaryView } from './infrastructure/agent-configuration-service.js'
import type { FastifyInstance } from 'fastify'
import { WorkspaceService } from '@keiko/workspace'
import { McpRuntime } from '@keiko/mcp-runtime'
import { OrcaAuthorization } from './infrastructure/orca-token-plan/authorization.js'
import { OrcaCredentials } from './infrastructure/orca-token-plan/credentials.js'
import { OrcaCatalog } from './infrastructure/orca-token-plan/catalog.js'
import {
  PiModelCatalog, withOrcaModels,
  PiConversationStore,
  PiTaskRuntime,
  PiRecoveryService,
  PiToolRuntime,
  assertToolSchemaSupported,
  createPiTools,
  createWebTools,
  createMemoryTools,
  createProfileTools,
  createAttachmentDocumentReadTool, createAttachmentReadTool, createPlanTools,
  createTaskGroupTools,
  createQuestionTool,
  createSandboxTools,
  PiMemoryCurationGenerator,
  PiSessionTitleGenerator,
  PiCommitMessageGenerator,
  PiAutomationDraftOptimizer,
  type PiModelResolver,
} from '@keiko/pi-runtime'
import {
  SqliteGlobalStore,
  AgentStoreManager,
  StorageCoordinator,
  StorageFacade,
  SessionCleanupWorker,
  SessionHistoryWorker,
  resolveStoragePaths,
  resolveDefaultGatewayPort,
  createSessionStoragePathResolver,
  prepareAgentWorkingDirectory,
  expandTilde,
  resolveHomeDirectory,
  initializeStorageDirectories,
  StorageInstanceLock,
  SettingsManager,
  FileLogger,
  redactSensitiveText,
  GatewayRuntimeMetadataStore,
  readGatewayTokenFile,
  ModelCredentialStore,
  ModelProviderService,
  McpFileOAuthStore,
  McpJsonConfigStore,
  McpServerService,
  McpServerRegistry,
  ChannelCredentialStore,
  AgentProfileStore,
  AgentProfileService,
  AgentMemoryStore,
  AgentHistoryService,
  MemoryCurationStore,
  MemoryCurationService,
  MemoryCurationWorker,
  AgentSkillStore,
  SkillManagementService,
  SandboxCapabilityService,
  SandboxFileStore,
  LinuxSandboxInterpreterPool,
  type KeikoSettings,
  type ChannelBindingSetting,
  type ChannelSettings,
  type StoragePaths,
} from './infrastructure/index.js'
import type {
  AccessMode,
  AgentCatalog,
  AgentConfig,
  AgentDefinition,
  AgentSummary,
  UpdateAgentConfigurationInput,
  ChannelAdapter,
  ChannelApprovalConsumer,
  ChannelBinding,
  GatewayState,
  GatewayStatusResponse,
  ImageInputModelError,
  McpCatalogLimits,
  SessionRoutingSettings,
  RunFailureDiagnostic,
  SandboxSettings,
  SkillCatalogPort,
  SystemTimeZone,
} from '@keiko/protocol'
import {
  DEFAULT_AGENT_LIMITS, GATEWAY_ERROR_CODES, GATEWAY_PROTOCOL_VERSION, normalizeAgentId, PROFILE_TOOL_NAMES, PLAN_TOOL_NAMES, QUESTION_TOOL_NAME, VAULT_TOOL_NAMES,
} from '@keiko/protocol'
import {
  expandChannelBindings,
  normalizeWecomEndpoint,
  resolveSessionRoutingSettings,
  selectAgentDefinitions,
  selectAgentFields,
  validateSettingsSchema,
} from './infrastructure/settings-manager.js'
import { buildServer } from './transport/http/server.js'
import { getGatewayBaseUrl, parseGatewayAccessSettings, type GatewayAccessSettings } from '@keiko/protocol/gateway'
import { SessionTitleWorker } from './infrastructure/session-title-worker.js'
import { ChannelConfigurationService } from './infrastructure/channel-configuration-service.js'
import { SessionPlanService } from './infrastructure/session-plan-service.js'
import { ManagedBrowser } from './infrastructure/browser/managed-browser.js'
import { ChatAttachmentService } from './infrastructure/chat-attachment-service.js'
import { SessionInputService } from './infrastructure/session-input-service.js'
import { ProjectWorktreeService } from './infrastructure/project-worktree-service.js'
import { GitCommitService } from './infrastructure/git-commit-service.js'
import { readKeikoVersion } from './infrastructure/keiko-version.js'
import { SystemSettingsService } from './infrastructure/system-settings-service.js'
import { WebUpdateService } from './infrastructure/web-update-service.js'
import { GatewayRestartService } from './infrastructure/gateway-restart.js'
import { BackupService } from './infrastructure/backup/backup-service.js'
import { applyPendingBackupRestore } from './infrastructure/backup/backup-apply.js'
import { AutomationStore } from './infrastructure/automations/automation-store.js'
import { AutomationService } from './infrastructure/automations/automation-service.js'
import { AutomationSchedulerWorker } from './infrastructure/automations/automation-scheduler-worker.js'
import { updateError } from './infrastructure/update-error.js'
import { assertServiceStartupAllowed } from './infrastructure/service-installation.js'
import { GatewayInitializationError } from './infrastructure/gateway-initialization-error.js'
import { loadOrCreateGatewayInstanceId } from './infrastructure/gateway-identity.js'
import {
  ChannelManager,
  ChannelAccessPolicy,
  ChannelApprovalService,
  ChannelMaintenanceWorker,
  ChannelMessageDelivery,
  ChannelOrchestrator,
  ConfiguredChannelRouter,
  ChannelStorageFacade,
  ChannelIngressCoordinator,
  WecomChannelAdapter,
  type ChannelIngressAccount,
  type ChannelIngressLogEvent,
  type WecomConnectionEvent,
  type WecomIngressLogEvent,
} from './channels/index.js'

export interface AppConfig {
  /** 生命周期归属由启动入口显式注入，默认 service；桌面入口注入 desktop。 */
  runtimeMode?: 'service' | 'desktop'
  /** 仅 Windows 进程入口注入；经独立重启任务确认后复用进程的正常退出协调。 */
  requestRestartShutdown?: () => Promise<void>
  /** 监听、对外地址、挂载路径与 Web 来源；显式提供时接管 keiko.json 的整个 gateway 配置。 */
  gateway?: GatewayAccessSettings
  /** 本地系统观察设置；未提供时读取 keiko.json，重启生效。 */
  telemetry?: import('@keiko/protocol').TelemetrySettings
  /** 本地 Linux 沙盒配置覆盖；未提供时读取 keiko.json。 */
  sandbox?: SandboxSettings
  /** 测试或嵌入式宿主注入的实例级沙盒能力服务。 */
  sandboxCapabilities?: SandboxCapabilityService
  /** 显式监听端口；默认开发 16370 / 生产 16369，runGateway 还支持 PORT 覆盖。 */
  port?: number
  host?: string
  /** 显式指定的数据根目录（最高优先级） */
  dataRoot?: string
  /** 显式指定的全局 SQLite 磁盘路径（最高优先级） */
  dbPath?: string
  /** 运行环境：'production' | 'development' */
  env?: string
  /** Gateway Bearer Token；未配置时生产环境拒绝启动。 */
  gatewayToken?: string
  /** Gateway Token 文件；服务模式通过该路径读取凭据，不把明文写入服务定义。 */
  gatewayTokenFile?: string
  /** 是否强制开启 Gateway 认证，测试可显式关闭。 */
  requireAuth?: boolean
  /** Agent 时间上下文和 Gateway 生成内容使用的时区；默认跟随系统。 */
  timeZone?: SystemTimeZone
  agentConfig?: Partial<AgentConfig>
  /** 启动时装配的 Agent 列表；优先于 keiko.json，省略字段继承默认配置。 */
  agents?: AgentDefinition[]
  /** 新会话未指定 Agent 时的目标；显式指定时必须存在于 agents。 */
  defaultAgentId?: string
  /** 显式模型目录，适用于嵌入式宿主和确定性测试。 */
  modelResolver?: PiModelResolver
  /** MCP Catalog 的宿主硬上限；远端 Server 和 Agent 不得覆盖。 */
  mcpCatalogLimits?: Partial<McpCatalogLimits>
  /** 非敏感消息渠道配置；未提供时读取 keiko.json。 */
  channels?: ChannelSettings
  /** 主会话名称和私信归并默认值；未提供时读取 keiko.json。 */
  session?: SessionRoutingSettings
  /** 渠道账号默认 Agent 与用户/群精确路由；未提供时读取 keiko.json。 */
  bindings?: ChannelBindingSetting[]
  /** 宿主显式注入的渠道适配器；离线测试可使用 Fake Adapter。 */
  channelAdapters?: ChannelAdapter[]
  /** 测试或嵌入式宿主注入的 Skill 服务。 */
  skillCatalog?: SkillCatalogPort
  /** 计划内停机阶段 1（安全检查点软排空）最大等待时间（毫秒），默认 12000。 */
  shutdownDrainTimeoutMs?: number
  /** 计划内停机阶段 2（硬中止）最大等待时间（毫秒），默认 5000。 */
  shutdownHardTimeoutMs?: number
}

/**
 * Keiko Agent 根应用程序与生命周期所有者。
 * 通过显式构造函数装配依赖，并按启动逆序释放资源。
 * 构造失败若抛出 GatewayInitializationError，调用方须等待其 cleanup，失败时保留入口重试。
 */
export class KeikoApp {
  /** Run 容量释放时轮换本地与渠道持久队列，减少单入口持续抢占。 */
  /** 系统观察所有者，与业务数据库及执行事务隔离。 */
  readonly telemetry!: SystemTelemetry
  readonly extensions: ExtensionManager
  /** 数据目录的持久身份；启动时在实例锁内读取或首次生成。 */
  readonly instanceId: string
  readonly paths: StoragePaths
  readonly instanceLock?: StorageInstanceLock
  readonly settingsManager?: SettingsManager
  readonly systemSettings: SystemSettingsService
  /** 页面更新的维护门禁。 */
  readonly systemUpdates: WebUpdateService
  /** 页面重启的受理、准入及独立任务状态。 */
  readonly systemRestart: GatewayRestartService
  /** 整机加密备份导出与待重启恢复协调。 */
  readonly systemBackups: BackupService
  readonly modelProviderService?: ModelProviderService
  private readonly orca: OrcaCatalog
  readonly mcpServerService: McpServerService
  readonly mcpConfigStore?: McpJsonConfigStore
  readonly mcpRuntime: McpRuntime
  readonly logger?: FileLogger
  readonly globalStore: SqliteGlobalStore
  readonly agentStores: AgentStoreManager
  readonly storageCoordinator: StorageCoordinator
  readonly store: StorageFacade
  readonly worktrees: ProjectWorktreeService
  readonly gitCommits: GitCommitService
  readonly workspaceService: WorkspaceService
  readonly vault!: VaultService
  readonly rbacStore!: RbacStore
  readonly authService!: AuthService
  readonly automationStore!: AutomationStore
  readonly automationService!: AutomationService
  readonly automationScheduler!: AutomationSchedulerWorker
  readonly toolRuntime: PiToolRuntime
  readonly taskRuntime: PiTaskRuntime
  readonly recoveryService: PiRecoveryService
  readonly channelStore: ChannelStorageFacade
  readonly channelIngress: ChannelIngressCoordinator
  readonly channelCredentialStore: ChannelCredentialStore
  readonly channelConfiguration: ChannelConfigurationService
  readonly channelOrchestrator: ChannelOrchestrator
  readonly channelManager: ChannelManager
  /** 企业微信卡片复用持久化审批，仅允许原始任务发起人作出决策。 */
  readonly channelApprovalService: ChannelApprovalService
  /** 渠道消息的预览和正式发送，由 Gateway 统一启停。 */
  readonly channelMessageDelivery: ChannelMessageDelivery
  readonly channelMaintenanceWorker: ChannelMaintenanceWorker
  readonly chatAttachments: ChatAttachmentService
  /** 实例级本地沙盒平台检测与隔离自检服务。 */
  readonly sandboxCapabilities: SandboxCapabilityService
  /** 会话级通用与沙盒文件存储（复用 Agent 库 attachments 表 kind='file'）。 */
  readonly sandboxFiles: SandboxFileStore
  /** Linux 无 cgroup 本地 Python 解释器池。 */
  readonly sandboxPool: LinuxSandboxInterpreterPool
  readonly sessionInputs: SessionInputService
  /** 会话专属计划文档，与项目目录和通用文件工具授权独立。 */
  readonly sessionPlans: SessionPlanService
  /** 按需探测和启动的实例级网页浏览器，不归属 Agent 或会话。 */
  readonly managedBrowser: ManagedBrowser
  readonly sessionCleanupWorker: SessionCleanupWorker
  readonly sessionHistoryWorker: SessionHistoryWorker
  readonly sessionTitleWorker: SessionTitleWorker
  readonly agentConfig: AgentConfig
  /** 智能体名单与五项结构化配置的统一保存入口。 */
  readonly agentConfiguration: AgentConfigurationService
  readonly agentDeletion: AgentDeletionService
  readonly jobs: JobRunner
  /** 显式档案的固定来源加载；新 Run 重新读取，恢复使用正文快照。 */
  readonly agentProfileStore: AgentProfileStore
  /** 受控档案编辑，与普通文件及记忆工具隔离。 */
  readonly agentProfileService: AgentProfileService
  /** 当前实例的 Agent Markdown 记忆、检索与设置服务。 */
  readonly agentMemoryStore: AgentMemoryStore
  readonly agentHistoryService: AgentHistoryService
  readonly memoryCurationService: MemoryCurationService
  readonly memoryCurationWorker: MemoryCurationWorker
  /** 固定三来源的 Skill 发现、Bundle 固化与恢复校验服务。 */
  readonly skillCatalog: SkillCatalogPort
  readonly skillManagement: SkillManagementService
  /** 当前实例的 Agent 集合；业务执行与恢复共享相同的装配结果。 */
  readonly agents: AgentCatalog
  /** 当前进程解析出的主会话路由默认值。 */
  readonly sessionRoutingSettings!: import('@keiko/protocol').ResolvedSessionRoutingSettings
  readonly gatewayToken?: string
  readonly gatewayTokenFile?: string
  private serverInstance?: FastifyInstance
  private readonly startupController = new AbortController()
  private startupWork?: ReturnType<KeikoApp['startResources']>
  private startPromise?: ReturnType<KeikoApp['startResources']>
  private stopPromise?: Promise<void>
  private readonly gatewayRuntime: GatewayRuntimeMetadataStore
  private readonly requireAuth: boolean
  private readonly isDevelopment: boolean
  private gatewayAccess: GatewayAccessSettings
  private readonly gatewayAccessManaged: boolean
  private readonly version = readKeikoVersion()
  private gatewayState: GatewayState = 'starting'
  /** 健康与版本可先供安装器核验；普通业务须等安装提交和历史恢复完成。 */
  private businessReady = false
  private startupStage = 'configuration'
  private readonly channelIngressAccounts = new Map<string, ChannelIngressAccount>()
  private gatewayHost = '127.0.0.1'
  private gatewayPort: number
  private startedAt = new Date().toISOString()
  private readonly runtimeMode: 'service' | 'desktop'
  private readonly shutdownDrainTimeoutMs: number
  private readonly shutdownHardTimeoutMs: number
  private readonly fullBackupRestored: boolean = false

  constructor(input: AppConfig = {}) {
    // 嵌入式输入只读取 Agent 服务字段，不将附加数据带入默认值或宿主管理标记。
    const defaultsInput = input.agentConfig === undefined ? undefined : selectAgentFields(input.agentConfig)
    if (defaultsInput) {
      validateSettingsSchema({ version: 1, agents: [{ ...defaultsInput,
        id: defaultsInput.id === undefined ? 'main' : defaultsInput.id,
        modelId: defaultsInput.modelId === '' ? undefined : defaultsInput.modelId,
      }] })
    }
    const config: AppConfig = { ...input,
      agentConfig: defaultsInput && Object.keys(defaultsInput).length ? defaultsInput : undefined,
      agents: input.agents === undefined ? undefined : selectAgentDefinitions(input.agents),
    }
    this.runtimeMode = config.runtimeMode ?? 'service'
    this.shutdownDrainTimeoutMs = config.shutdownDrainTimeoutMs ?? 12_000
    this.shutdownHardTimeoutMs = config.shutdownHardTimeoutMs ?? 5_000
    const env = config.env ?? process.env.KEIKO_ENV
    this.isDevelopment = env === 'development'
    // 1. 解析数据根目录与各实体路径（规格 5 节）
    this.paths = resolveStoragePaths({
      dataRoot: config.dataRoot,
      dbPath: config.dbPath,
      env,
    })
    this.systemSettings = new SystemSettingsService(this.paths.dataRoot, this.version, this.runtimeMode)
    this.gatewayPort = config.port ?? resolveDefaultGatewayPort(env)
    this.gatewayHost = config.host ?? '127.0.0.1'
    this.agentProfileStore = new AgentProfileStore(this.paths.agentsPath)
    this.gatewayRuntime = new GatewayRuntimeMetadataStore(this.paths.runtimePath)
    this.gatewayTokenFile = config.gatewayTokenFile ?? process.env.KEIKO_GATEWAY_TOKEN_FILE
    this.requireAuth = config.requireAuth ?? !isTestEnvironment()

    this.skillCatalog = config.skillCatalog ??
      new AgentSkillStore({ dataRoot: this.paths.dataRoot, userHome: os.homedir() })

    // 先取得存储集合锁，所有全局和 Agent 磁盘库的打开都受该锁保护。
    let settings: KeikoSettings = { version: 1 }
    initializeStorageDirectories(this.paths)
    this.instanceLock = new StorageInstanceLock(this.paths)
    try {
      this.instanceLock.acquire()
      // 启动期如有待生效的整机恢复事务，在读取配置和打开任何数据库之前原子切换目录。
      const pendingRestoreResult = applyPendingBackupRestore(this.paths, this.instanceLock)
      this.fullBackupRestored = pendingRestoreResult?.status === 'succeeded' && !pendingRestoreResult.scopes
      const restoredToken =
        pendingRestoreResult?.status === 'succeeded' && !pendingRestoreResult.preserveGatewayToken && this.gatewayTokenFile
          ? readGatewayTokenFile(this.gatewayTokenFile)
          : undefined
      this.gatewayToken =
        restoredToken ??
        config.gatewayToken ??
        process.env.KEIKO_GATEWAY_TOKEN ??
        readGatewayTokenFile(this.gatewayTokenFile)
      this.settingsManager = new SettingsManager(this.paths.settingsFilePath)
      settings = this.settingsManager.loadSettings()
      this.gatewayAccessManaged = config.gateway !== undefined
      this.gatewayAccess = parseGatewayAccessSettings(config.gateway ?? settings.gateway)
      if (this.runtimeMode === 'desktop' && this.gatewayAccess.bind === '0.0.0.0') {
        throw Object.assign(new Error('桌面模式只允许本机回环监听；请调整 gateway.bind 或改用服务模式。'), { code: 'GATEWAY_SERVICE_CONFLICT' })
      }
      this.instanceId = loadOrCreateGatewayInstanceId(this.paths.configPath, this.instanceLock)
      const maxHistoryDays = settings.logging?.maxHistoryDays ?? 7
      const maxTotalSizeBytes = settings.logging?.maxTotalSizeMb
        ? settings.logging.maxTotalSizeMb * 1024 * 1024 : 50 * 1024 * 1024
      this.logger = new FileLogger({
        logFilePath: this.paths.logFilePath,
        level: settings.logging?.level,
        maxHistoryDays,
        maxTotalSizeBytes,
      })
      this.managedBrowser = new ManagedBrowser(this.paths, settings.browser, undefined, this.logger)
      this.logger.log('info', 'KeikoApp', `Acquired instance lock at ${this.paths.lockFilePath}`)
      if (pendingRestoreResult) {
        this.logger.log(
          pendingRestoreResult.status === 'succeeded' ? 'info' : 'error',
          'KeikoApp',
          `Applied pending backup restore ${pendingRestoreResult.restoreId}: ${pendingRestoreResult.status}${pendingRestoreResult.errorMessage ? ` (${pendingRestoreResult.errorMessage})` : ''}`,
        )
      }
    } catch (error) {
      try {
        this.instanceLock.release()
      } catch {
        // 构造未返回应用也必须向所有者交回清理入口，不能丢失尚未释放的锁。
        throw new GatewayInitializationError(error, async () => { this.instanceLock?.release() })
      }
      throw error
    }

    let openedGlobal: SqliteGlobalStore | undefined
    let openedAgents: AgentStoreManager | undefined
    let runtimeAgents: Map<string, AgentConfig> | undefined
    try {
      this.logStartupStage('global storage')
      this.globalStore = openedGlobal = new SqliteGlobalStore(this.paths, this.instanceLock)
      const deletingAgents = unresolvedAgentDeletions(this.globalStore.getDatabase())
      this.jobs = new JobRunner(new SqliteJobStore(this.globalStore.getDatabase()))
      const traceSettings = (config.telemetry ?? settings.telemetry)?.traces
      if (config.telemetry) validateSettingsSchema({ version: 1, telemetry: config.telemetry })
      this.telemetry = new SystemTelemetry({ file: path.join(this.paths.dataRoot, 'data', 'telemetry.sqlite'),
        enabled: traceSettings?.enabled ?? true,
        historyDays: traceSettings?.maxHistoryDays ?? 7, version: this.version, instanceId: this.instanceId,
        diagnostic: (code) => this.logger?.log('warn', 'Telemetry', code) })
      this.channelCredentialStore = new ChannelCredentialStore(
        this.paths.channelCredentialsFilePath,
      )
      const mcpConfigStore = this.mcpConfigStore =
        new McpJsonConfigStore(this.paths.mcpConfigFilePath)
      const configuredSandboxSettings = config.sandbox ?? settings.sandbox
      if (config.sandbox) validateSettingsSchema({ version: 1, sandbox: config.sandbox })
      if (configuredSandboxSettings?.mcpFileDeliveryThresholdBytes !== undefined || settings.sandbox?.mcpFileDeliveryThresholdBytes !== undefined) {
        this.logger?.log('warn', 'MCP', 'sandbox.mcpFileDeliveryThresholdBytes 已停用；普通和沙盒会话均按 limits.maxToolOutputBytes 转存大结果。')
      }
      this.sandboxCapabilities = config.sandboxCapabilities ?? new SandboxCapabilityService(configuredSandboxSettings, {
        logger: this.logger,
      })

      this.logStartupStage('agent configuration')
      const hasExplicitAgentConfiguration = Boolean(
        config.modelResolver ||
        config.agentConfig?.modelId ||
        config.agents,
      )
      if (this.settingsManager) {
        this.modelProviderService = new ModelProviderService(
          this.settingsManager,
          new ModelCredentialStore(this.paths.modelCredentialsFilePath),
          {
            getAgents: () => runtimeAgents
              ? [...runtimeAgents.values()].map((agent) => buildAgentSummaryView(agent, this.sandboxCapabilities))
              : [],
            ...(!hasExplicitAgentConfiguration
              ? {
                  applyAgentModel: (agentId: string, modelId: string) => {
                    const agent = runtimeAgents?.get(agentId)
                    if (!agent) return false
                    agent.modelId = modelId
                    return true
                  },
                }
              : {}),
          },
        )
      }

      // 6. 初始化模型适配器与 Agent 配置（优先 config，次选 settings，兜底默认）
      const defaults: AgentConfig = {
        id: normalizeConfiguredAgentId(config.agentConfig?.id ?? settings.defaultAgentId ?? 'main'),
        name: config.agentConfig?.name,
        modelId: config.agentConfig?.modelId ?? settings.defaultModelId ?? '',
        workspace: config.agentConfig?.workspace,
        accessMode: config.agentConfig?.accessMode ?? 'auto',
        executionMode: config.agentConfig?.executionMode ?? 'host',
        ...(config.agentConfig?.toolCapabilities ? { toolCapabilities: { ...config.agentConfig.toolCapabilities } } : {}),
        limits: {
          ...DEFAULT_AGENT_LIMITS,
          ...settings.limits,
          ...config.agentConfig?.limits,
        },
      }
      if (defaults.accessMode !== 'auto' && defaults.accessMode !== 'full') {
        throw Object.assign(new Error('Agent accessMode must be either "auto" or "full"'), { code: 'SETTINGS_INVALID' })
      }

      const rawDefinitions = config.agents ?? settings.agents
      const requestedDefaultIdRaw = config.defaultAgentId ?? config.agentConfig?.id ?? settings.defaultAgentId
      const configuredChannelSettings = config.channels ?? settings.channels
      const configuredSessionSettings = config.session ?? settings.session
      const rawChannelBindings = config.bindings ?? settings.bindings
      validateSettingsSchema({
        version: 1,
        timeZone: config.timeZone ?? settings.timeZone,
        limits: defaults.limits,
        agents: rawDefinitions,
        defaultAgentId: requestedDefaultIdRaw,
        session: configuredSessionSettings,
        channels: configuredChannelSettings,
        bindings: rawChannelBindings,
      })
      const definitions = rawDefinitions?.map((definition) => ({
        ...definition,
        id: normalizeConfiguredAgentId(definition.id),
      }))
      const requestedDefaultId = requestedDefaultIdRaw === undefined
        ? undefined
        : normalizeConfiguredAgentId(requestedDefaultIdRaw)
      const configuredChannelBindings = normalizeChannelBindings(rawChannelBindings)
      const isolatedAccounts = new Set([
        ...(configuredChannelBindings?.filter((binding) => deletingAgents.has(binding.agentId)).map((binding) => binding.match.accountId) ?? []),
        ...this.jobs.store.byType('agent.delete').filter((job) => !['succeeded', 'cancelled'].includes(job.status)).flatMap((job) => agentDeleteArgs(job).accounts),
      ])
      const channelSettings = configuredChannelSettings?.wecom ? { ...configuredChannelSettings, wecom: {
        ...configuredChannelSettings.wecom, accounts: Object.fromEntries(Object.entries(configuredChannelSettings.wecom.accounts)
          .map(([id, account]) => [id, isolatedAccounts.has(id) ? { ...account, enabled: false } : account])),
      } } : configuredChannelSettings
      const sessionRoutingSettings = resolveSessionRoutingSettings(configuredSessionSettings)
      this.sessionRoutingSettings = sessionRoutingSettings
      const channelBindings = (expandChannelBindings(configuredChannelBindings) ?? []).filter((binding) => !deletingAgents.has(binding.agentId))
      const defaultId = requestedDefaultId ?? (
        definitions ? definitions.find((agent) => agent.id === 'main')?.id ?? definitions[0].id : defaults.id
      )
      const agents = new Map<string, AgentConfig>()
      for (const definition of definitions ?? [{ id: defaultId }]) {
        if (deletingAgents.has(definition.id)) continue
        const executionMode = definition.executionMode ?? defaults.executionMode ?? 'host'
        const workspace = executionMode === 'sandbox' ? undefined : (definition.workspace ?? defaults.workspace)
        const mergedToolCapabilities = definition.toolCapabilities ?? defaults.toolCapabilities
          ? { ...(defaults.toolCapabilities ?? {}), ...(definition.toolCapabilities ?? {}) }
          : undefined
        const agent: AgentConfig = {
          id: definition.id,
          name: definition.name ?? defaults.name,
          modelId: definition.modelId ?? defaults.modelId,
          workspace: workspace === undefined ? undefined : expandTilde(workspace),
          accessMode: definition.accessMode ?? defaults.accessMode ?? 'auto',
          executionMode,
          ...(mergedToolCapabilities && Object.keys(mergedToolCapabilities).length > 0
            ? { toolCapabilities: mergedToolCapabilities }
            : {}),
          limits: { ...defaults.limits, ...definition.limits },
        }
        if (agent.accessMode !== 'auto' && agent.accessMode !== 'full') {
          throw Object.assign(new Error(`Agent ${agent.id} has an invalid accessMode`), { code: 'SETTINGS_INVALID' })
        }
        agents.set(agent.id, agent)
      }
      if (!agents.has(defaultId)) throw Object.assign(new Error('默认智能体存在未完成的删除操作，请先核对配置'), { code: 'SETTINGS_INVALID' })
      this.agents = agents
      runtimeAgents = agents
      this.agentConfig = agents.get(defaultId)!
      this.agentMemoryStore = new AgentMemoryStore(this.paths.agentsPath, this.agents, this.agentProfileStore,
        () => config.timeZone ?? this.settingsManager!.loadSettings().timeZone ?? 'system')

      const modelResolver = config.modelResolver ?? new PiModelCatalog(
        this.paths.configPath,
        () => this.modelProviderService?.getPiProviderDefinitions() ?? [],
      )
      // 既有自定义提供商（包括停用项）保留整个 ID，不能因授权或停用而改走套餐计费。
      const customProviderIds = new Set(settings.modelProviders?.map((provider) => provider.id))
      const credentials = new OrcaCredentials(this.paths.dataPath, this.instanceId)
      this.orca = new OrcaCatalog(new OrcaAuthorization(credentials), undefined, (id) =>
        customProviderIds.has(id.slice(0, id.indexOf('/'))) || config.modelResolver?.hasModel(id) === true)
      const chatModels = withOrcaModels(modelResolver, this.paths.configPath, this.orca)
      // 入站预检仅查看目录声明，运行时仍以新建或恢复时的实际模型为准。
      const imageModelError = (agentId: string, sessionModelId?: string | null): ImageInputModelError | undefined => {
        const modelId = sessionModelId ?? agents.get(agentId)?.modelId
        const supports = modelId ? chatModels.supportsImageInput(modelId) : undefined
        return supports === undefined ? 'MODEL_NOT_FOUND' : supports ? undefined : 'MODEL_IMAGE_UNSUPPORTED'
      }
      // 未绑定模型的 Agent 允许启动后配置；只校验显式指定或继承的非空模型 ID。
      for (const agent of agents.values()) {
        if (agent.modelId && !modelResolver.hasModel(agent.modelId)) {
          throw Object.assign(
            new Error(`Agent ${agent.id} references an unconfigured model: ${agent.modelId}`),
            { code: 'SETTINGS_INVALID' },
          )
        }
      }
      for (const agent of agents.values()) {
        // 沙盒智能体不准备默认宿主工作目录；本机智能体仅在启动时补齐缺省目录。
        if ((agent.executionMode ?? 'host') !== 'sandbox' && agent.workspace === undefined) {
          agent.workspace = prepareAgentWorkingDirectory(this.paths, agent.id)
        }
        // 启动时只补齐档案，正文在每次新建或恢复执行时重新装配。
        this.agentProfileStore.ensureAndLoad(agent.id)
      }

      const managedAgentFields = new Set<keyof UpdateAgentConfigurationInput>()
      for (const field of ['name', 'modelId', 'workspace', 'accessMode', 'executionMode', 'toolCapabilities'] as const) {
        if (config.agents !== undefined || config.agentConfig?.[field] !== undefined) managedAgentFields.add(field)
      }
      if (config.modelResolver) managedAgentFields.add('modelId')

      this.logStartupStage('agent storage')
      this.agentStores = openedAgents = new AgentStoreManager(
        this.paths, [...agents.keys()], deletingAgents,
      )
      this.logStartupStage('runtime assembly')
      this.storageCoordinator = new StorageCoordinator()
      let runtime: PiTaskRuntime | undefined
      const conversationEntries = new SqliteConversationEntries(this.agentStores,
        (agentId, notice) => {
          this.store?.notifyEventsCommitted(agentId, notice)
        })
      const conversationStore = new PiConversationStore(conversationEntries, () => this.chatAttachments)
      this.store = new StorageFacade(this.globalStore, this.agentStores,
        this.storageCoordinator, (sessionId) => runtime?.isSessionActive(sessionId) ?? false,
        sessionRoutingSettings.historyCleanup, (sessionId) =>
          Boolean(runtime?.isSessionPreparing(sessionId) || this.sessionInputs?.isSessionActive(sessionId) || this.chatAttachments?.isSessionActive(sessionId) || this.sessionPlans?.isSessionActive(sessionId) ||
            this.sandboxFiles?.isSessionActive(sessionId) || this.sandboxPool?.isSessionActive(sessionId) ||
            this.channelMessageDelivery?.isSessionActive(sessionId)), conversationStore)
      this.store.installNotificationStager((agentId, event) => conversationEntries.stageNotification(agentId, event))
      this.store.installAgentAdmission((agentId) => {
        this.agentStores.assertAvailable(agentId)
        if (!agents.has(agentId)) throw Object.assign(new Error('Agent not found'), { code: 'AGENT_NOT_FOUND' })
      })
      this.store.installSandboxRunAdmission((session) => {
        const targetAgent = agents.get(session.agentId)
        const sessionMode = session.executionMode ?? 'host'
        const agentMode = targetAgent?.executionMode ?? 'host'
        if (sessionMode !== agentMode) {
          throw Object.assign(
            new Error('当前会话的执行模式与智能体最新设置不一致，请新建对话继续。'),
            { code: 'SANDBOX_EXECUTION_MODE_MISMATCH' },
          )
        }
        if (sessionMode === 'sandbox') {
          this.sandboxCapabilities.assertAvailable()
        }
      })
      this.sandboxFiles = new SandboxFileStore(this.paths, this.agentStores, this.store, this.storageCoordinator)
      this.sandboxPool = new LinuxSandboxInterpreterPool(this.paths.runtimePath, this.sandboxCapabilities, this.sandboxFiles)
      this.sandboxCapabilities.installRuntimeCheck(() => this.sandboxPool.ensureEmptyWorkingDirectory())
      this.store.installToolResultFileCommitter(
        (session, ids, mcp) => this.sandboxFiles.commitStagedFilesInTransaction(session, ids, mcp),
        (session, ids) => this.sandboxFiles.discardStagedFiles(session, ids),
        (session) => this.sandboxFiles.reclaimRevokedSessionFiles(session),
      )
      this.chatAttachments = new ChatAttachmentService(this.paths, this.agentStores, this.store, this.storageCoordinator,
        imageModelError, this.sandboxFiles)
      this.channelIngress = new ChannelIngressCoordinator(
        this.agentStores, this.store, this.storageCoordinator, { attachments: this.chatAttachments, modelError: imageModelError },
      )
      this.channelStore = new ChannelStorageFacade(
        this.agentStores, this.store,
        this.storageCoordinator, this.channelIngress, this.globalStore,
      )
      this.agentProfileService = new AgentProfileService(this.paths.agentsPath, this.agentProfileStore)
      this.agentHistoryService = new AgentHistoryService(this.agentMemoryStore, this.store, this.agents)
      this.memoryCurationService = new MemoryCurationService(this.agentMemoryStore, this.store, this.store, this.agents, modelResolver,
        new MemoryCurationStore(this.paths.agentsPath, this.agents), new PiMemoryCurationGenerator(modelResolver, this.paths.configPath))
      this.agentMemoryStore.observeMutations(this.memoryCurationService.control)
      this.memoryCurationWorker = new MemoryCurationWorker(this.memoryCurationService, this.agents, (error) => {
        this.logger?.log('warn', 'MemoryCuration', (error as { code?: string })?.code ?? 'MEMORY_CURATION_UNAVAILABLE')
      }, this.telemetry)
      this.sessionPlans = new SessionPlanService(this.paths, this.store)
      this.sessionInputs = new SessionInputService(this.agentStores, this.store, this.storageCoordinator,
        conversationStore, () => this.taskRuntime, (sessionId) => Boolean(runtime?.isSessionActive(sessionId) || runtime?.isSessionPreparing(sessionId)),
        (error) => this.logger?.log('warn', 'SessionInputs', (error as { code?: string }).code ?? 'INPUT_FAILED'), this.channelStore, this.chatAttachments)
      this.agentMemoryStore.installAgentAdmission((id) => this.store.assertAgentAvailable(id))
      this.memoryCurationService.installAgentAdmission((id) => this.store.assertAgentAvailable(id))
      this.memoryCurationWorker.installAgentAdmission((id) => this.agentStores.isBlocked(id))
      this.store.installSessionCleanupAdmission((sessionId) => {
        if (this.jobs.store.byType('channel.messages_cleanup').some((job) => {
          const args = channelCleanupArgs(job)
          return args.scope === 'session' && args.sessionId === sessionId && !['succeeded','cancelled'].includes(job.status)
        })) throw Object.assign(new Error('Session ID is pending channel cleanup'),{ code:'STORAGE_ID_CONFLICT' })
      })
      this.sessionCleanupWorker = new SessionCleanupWorker(this.paths, this.store, this.jobs, this.storageCoordinator, this.agentStores,
        (runId) => this.taskRuntime.cancel(runId, 'SESSION_EXPIRED'), this.telemetry)
      this.sessionCleanupWorker.installSandboxCleanup((sessionId) => this.sandboxPool.destroySession(sessionId, 'cancelled'))
      this.jobs.register('session.delete', this.sessionCleanupWorker)
      this.store.installSessionDeletions(this.sessionCleanupWorker)
      const mcpOAuthStore = new McpFileOAuthStore(this.paths.mcpOAuthFilePath)
      const mcpRegistry = new McpServerRegistry(mcpConfigStore, this.storageCoordinator,
        (serverId) => this.store.assertMcpServerUnused(serverId))
      this.store.installMcpRunAdmission((snapshot) => mcpRegistry.assertRunSnapshotCurrent(snapshot))
      this.mcpRuntime = new McpRuntime(mcpRegistry, mcpRegistry, {
        catalogLimits: { ...settings.mcpCatalogLimits, ...config.mcpCatalogLimits },
        oauthStore: mcpOAuthStore,
        assertSchemaSupported: assertToolSchemaSupported,
        resultFileStaging: this.sandboxFiles,
        onDiagnostic: (serverId, message) => {
          this.logger?.log('warn', 'MCP', `${serverId}: ${message}`)
        },
      })
      this.mcpServerService = new McpServerService(mcpRegistry, this.mcpRuntime, this.gatewayAccess.publicUrl)
      this.workspaceService = new WorkspaceService({
        excludedRoots: [
          this.paths.dataRoot,
          this.paths.dbPath,
          `${this.paths.dbPath}-wal`,
          `${this.paths.dbPath}-shm`,
          `${this.paths.dbPath}.keiko.lock`,
        ],
        managedWorkspaceRoot: path.join(this.paths.dataRoot, 'workspace'),
        managedWorktreeRoot: path.join(this.paths.dataRoot, 'worktrees'),
      })
      this.worktrees = new ProjectWorktreeService(this.store, this.workspaceService, this.agents,
        path.join(this.paths.dataRoot, 'worktrees'), this.paths.dataRoot,
        () => runtime?.getExecutionConfigurations().flatMap((config) => config.resourceAccess.allowedRoots) ?? [])
      this.store.installDirectoryAdmission((directory) => {
        this.worktrees.assertAvailable(directory)
        this.agentDeletion?.assertDirectoryAvailable(directory)
      })
      // Git 写操作与工作树管理按仓库串行，不等待会话任务结束；提交信息使用请求解析出的会话模型。
      this.gitCommits = new GitCommitService((directory) => {
        this.worktrees.assertAvailable(directory)
        this.agentDeletion?.assertDirectoryAvailable(directory)
      },
        new PiCommitMessageGenerator(modelResolver, this.paths.configPath),
        (code) => this.logger?.log('warn', 'GitCommitMessage', code))
      this.vault = new VaultService(this.paths.vaultConfigFilePath, this.globalStore.getDatabase())
      this.rbacStore = new RbacStore(this.globalStore.getDatabase())
      this.authService = new AuthService({
        store: this.rbacStore,
        instanceId: this.instanceId,
        gatewayToken: this.gatewayToken,
        allowGatewayTokenWebLogin: this.gatewayAccess.auth?.allowGatewayTokenWebLogin,
        persistDisableGatewayTokenWebLogin: () => {
          if (this.settingsManager) {
            const current = this.settingsManager.loadSettings()
            this.settingsManager.saveSettings({
              gateway: {
                ...current.gateway,
                auth: {
                  ...current.gateway?.auth,
                  allowGatewayTokenWebLogin: false,
                },
              },
            })
          }
          this.gatewayAccess = {
            ...this.gatewayAccess,
            auth: {
              ...this.gatewayAccess.auth,
              allowGatewayTokenWebLogin: false,
            },
          }
        },
        sessionTtlHours: this.gatewayAccess.auth?.sessionTtlHours,
        logger: this.logger,
      })
      this.extensions = new ExtensionManager(this.paths, this.settingsManager, this.globalStore, {
          info: (message, fields) => this.logger?.log('info', typeof fields?.extensionId === 'string' ? `Extension:${fields.extensionId}` : 'Extension', message, fields),
          warn: (message, fields) => this.logger?.log('warn', typeof fields?.extensionId === 'string' ? `Extension:${fields.extensionId}` : 'Extension', message, fields),
          error: (message, fields) => this.logger?.log('error', typeof fields?.extensionId === 'string' ? `Extension:${fields.extensionId}` : 'Extension', message, fields),
        }, this.telemetry)
      this.toolRuntime = new PiToolRuntime(this.store,
        [...createPiTools(this.sandboxFiles), ...createWebTools(), ...createTaskGroupTools(this.store), ...createMemoryTools(this.agentMemoryStore, this.store, this.agentHistoryService),
          ...createProfileTools(this.agentProfileService, this.store, this.channelStore), createQuestionTool(),
          createAttachmentReadTool(this.chatAttachments),
          ...(this.chatAttachments.supportsDocuments ? [createAttachmentDocumentReadTool(this.chatAttachments)] : []),
          ...createPlanTools(this.sessionPlans, this.store, this.channelStore), ...createVaultTools(this.vault),
          ...createSandboxTools(this.sandboxPool, this.sandboxFiles)], this.mcpRuntime, this.telemetry, this.vault, this.extensions.runtime)

      // Pi 消费宿主确认的 Session 路径，所有运行事实仍由分库 facade 协调。
      this.taskRuntime = runtime = new PiTaskRuntime(
        this.store,
        this.toolRuntime,
        this.workspaceService,
        this.agents,
        createSessionStoragePathResolver(this.paths),
        chatModels,
        this.mcpRuntime,
        {
          conversationStore,
          sandboxCapabilities: this.sandboxCapabilities,
          sandboxEmptyWorkingDirectory: () => this.sandboxPool.ensureEmptyWorkingDirectory(),
          telemetry: this.telemetry,
          assertExecutionAdmission: () => this.assertUpdateAdmission(),
          attachments: this.chatAttachments,
          inputs: this.sessionInputs,
          plans: this.sessionPlans,
          timeZone: config.timeZone ?? settings.timeZone ?? 'system',
          sanitizeErrorDetails: (details) => this.sanitizeRunErrorDetails(details),
          onDiagnostic: (diagnostic) => this.logRunFailure(diagnostic),
          onModelDiagnostic: (diagnostic) => this.logger?.log('info', 'TaskRuntime', diagnostic.type, diagnostic),
          onExecutionCapacityAvailable: () => {
            this.sessionInputs?.capacityAvailable()
            this.automationScheduler?.wake()
          },
          automationResumeGuard: (run) => this.automationService.verifyRunResumeEligibility(run),
          onSessionRunSettled: ({ agentId, sessionId }) => {
            void this.sessionInputs?.wakeSession(agentId, sessionId)
            this.automationScheduler?.wake()
          },
          additionalTools: (execution) => [
            ...(execution.origin.kind === 'local' ? [QUESTION_TOOL_NAME] : []),
            ...(execution.origin.kind === 'local' || execution.origin.kind === 'automation' ? VAULT_TOOL_NAMES : []),
            ...PROFILE_TOOL_NAMES,
            ...PLAN_TOOL_NAMES,
          ],
        },
        this.skillCatalog,
        this.channelStore,
        this.agentMemoryStore,
      )
      this.store.installRunConfigurationReaders((run, session) => {
        const executing = this.taskRuntime.getExecutionConfiguration(run.id)
        if (executing) return executing
        const agent = this.agents.get(run.agentId)
        const modelId = session.modelId ?? agent?.modelId
        return modelId ? { modelId, contextWindow: chatModels.getContextWindow(modelId),
          limits: { ...DEFAULT_AGENT_LIMITS, ...agent?.limits } } : undefined
      }, () => this.taskRuntime.getExecutionConfigurations())
      this.store.installSessionPermissions(this.taskRuntime)
      this.automationStore = new AutomationStore(this.globalStore.getDatabase())
      this.automationService = new AutomationService({
        store: this.automationStore,
        rbacStore: this.rbacStore,
        sessionStore: this.store,
        agents: this.agents,
        defaultAgentId: defaultId,
        runtime: this.taskRuntime,
        readOriginalRun: (session, runId) => this.store.readAutomationRunState(session, runId),
        assertSessionsDeletable: (sessionIds) => this.store.assertAutomationSessionsDeletable(sessionIds),
        optimizer: new PiAutomationDraftOptimizer(modelResolver, this.paths.configPath),
        getSystemTimeZone: () => config.timeZone ?? this.settingsManager?.loadSettings().timeZone ?? 'system',
        syncSessionTitle: (sessionId, title) => this.store.syncAutomationSessionTitle(sessionId, title),
        isModelAvailable: (modelId) => modelResolver.hasModel(modelId),
      })
      this.automationScheduler = new AutomationSchedulerWorker({
        store: this.automationStore,
        service: this.automationService,
        sessionStore: this.store,
        runtime: this.taskRuntime,
        isSessionExecutorActive: (sessionId) => this.store.isSessionExecutorActive(sessionId),
        logger: this.logger,
      })
      this.automationService.setSchedulerWakeHandler(() => this.automationScheduler.wake())
      this.store.setAutomationGuards({
        assertProjectDeletable: (projectId) => this.automationService.assertProjectDeletable(projectId),
        prepareSessionDeletion: (sessionId, sessionKey) =>
          this.automationService.prepareAutomationSessionDeletion(sessionId, sessionKey),
        assertFollowupAdmission: (session, operatorId, accessMode) =>
          this.automationService.assertFollowupAdmission(session, operatorId, accessMode),
      })
      this.recoveryService = new PiRecoveryService(
        this.store,
        this.taskRuntime,
        this.agents,
        this.toolRuntime,
        this.channelStore,
        (diagnostic) => this.logRunFailure(diagnostic),
        undefined,
        (run) => this.automationService.verifyRunResumeEligibility(run),
      )
      this.channelOrchestrator = new ChannelOrchestrator(
        this.store,
        this.channelStore,
        this.taskRuntime,
        new ConfiguredChannelRouter(channelBindings, this.agents, sessionRoutingSettings),
        this.channelIngressAccounts,
        {
          telemetry: this.telemetry,
          onDiagnostic: (code) => {
            this.logger?.log('warn', 'MessageChannel', code)
          },
          onIngressLogEvent: (event) => {
            const level = event.outcome === 'blocked' || event.outcome === 'failed'
              ? 'warn'
              : 'info'
            this.logger?.log(level, 'MessageChannel', formatChannelIngressLog(event))
          },
        },
      )
      const channelAllowsWork = (channelType: string, accountId: string) => this.channelManager.isAccountAdmissionOpen(channelType, accountId)
      this.sessionInputs.installChannelDriver((session) => this.channelOrchestrator.driveSession(session), channelAllowsWork)
      this.channelOrchestrator.attachScheduler({
        wake: (agentId, sessionId) => this.sessionInputs.wakeSession(agentId, sessionId),
        available: () => this.sessionInputs.capacityAvailable(),
      })
      const createChannelAdapters = (channels: ChannelSettings | undefined, bindings: readonly ChannelBinding[],
        candidate?: { accountId: string; secret: string }) =>
        createConfiguredChannelAdapters(
          channels, bindings, this.agents, this.channelCredentialStore,
          config.timeZone ?? settings.timeZone ?? 'system',
          (accountId, code, detail) => {
            const suffix = detail ? ` detail=${JSON.stringify(detail)}` : ''
            this.logger?.log('warn', 'WeCom', `account=${accountId} diagnostic=${code}${suffix}`)
          },
          (accountId, event) => {
            const level = event === 'reconnecting' || event === 'disconnected' ? 'warn' : 'info'
            this.logger?.log(level, 'WeCom', `account=${accountId} connection=${event}`)
          },
          (accountId, event) => {
            const level = event === 'frame_parse_failed' ||
              event === 'message_format_invalid' ||
              event === 'message_dispatch_failed' ||
              event === 'unknown_frame_ignored'
              ? 'warn'
              : 'debug'
            this.logger?.log(level, 'WeCom', `account=${accountId} ingress=${event}`)
          },
          (request, isCurrent) => this.channelApprovalService.decide(request, isCurrent),
          (accountId) => this.channelManager.isAccountAdmissionOpen('wecom', accountId),
          candidate,
        )
      this.channelConfiguration = new ChannelConfigurationService(
        this.settingsManager!, this.channelCredentialStore, this.agents, this.channelStore,
        async (configuration, reconnectAccountId, beforeReplace, candidate) => {
          const channels = { wecom: configuration.configuration }
          const bindings = expandChannelBindings(configuration.bindings) ?? []
          try {
            await this.channelManager.applyConfiguration(
              { channels, bindings, adapters: createChannelAdapters(channels, bindings, candidate) },
              new ConfiguredChannelRouter(bindings, this.agents, sessionRoutingSettings),
              reconnectAccountId,
              beforeReplace,
              candidate,
            )
          } catch (error) {
            this.logger?.log('warn', 'MessageChannel', 'CHANNEL_CONFIG_APPLY_FAILED')
            throw error
          }
        },
        { channels: config.channels, bindings: config.bindings, hostManaged: config.channelAdapters !== undefined },
      )
      this.channelConfiguration.installAgentAdmission((id) => this.store.assertAgentAvailable(id))
      this.channelConfiguration.installDeletionAdmission((accountId) => this.agentDeletion.isChannelAccountBlocked(accountId))
      this.channelManager = new ChannelManager(
        this.channelStore,
        this.channelCredentialStore,
        this.agents,
        this.channelOrchestrator,
        {
          channels: channelSettings,
          bindings: channelBindings,
          adapters: config.channelAdapters ?? createChannelAdapters(channelSettings, channelBindings),
        },
      )
      this.channelApprovalService = new ChannelApprovalService(
        this.store,
        this.channelStore,
        this.taskRuntime,
        this.channelManager,
        { onDiagnostic: (code) => this.logger?.log('warn', 'MessageChannelApproval', code) },
      )
      this.channelMessageDelivery = new ChannelMessageDelivery(
        this.channelStore,
        this.store,
        this.channelManager,
        {
          telemetry: this.telemetry,
          onDiagnostic: (code) => {
            this.logger?.log('warn', 'MessageChannelDelivery', code)
          },
        },
      )
      this.channelStore.installDeliveryWake(() => this.channelMessageDelivery.wake())
      this.store.installChannelDeliveryWake(() => this.channelMessageDelivery.wake())
      this.channelStore.installSourceAdmission((source) => !this.channelManager.deliveryBlockCode(source))
      this.channelStore.installAccountAdmission(channelAllowsWork)
      this.channelStore.installWebReplyAdmission((operatorId) => {
        if (operatorId === 'system:gateway') return true
        const principal = this.rbacStore.getActivePrincipal(operatorId)
        return !!principal && principal.permissions.includes('chat:write') && principal.permissions.includes('channel:reply')
      }, (session, target, senderId) => channelAllowsWork(target.channelType, target.accountId) &&
        !this.channelManager.deliveryBlockCode({ ...target, senderId }) && this.channelOrchestrator.matchesReplyRoute(session, target))
      this.channelManager.installDeliveryWake(() => {
        this.channelMessageDelivery.wake()
        this.sessionInputs.capacityAvailable()
      })
      this.channelMaintenanceWorker = new ChannelMaintenanceWorker(this.agentStores,this.storageCoordinator,this.jobs,{
        onDiagnostic:(code) => this.logger?.log('warn','MessageChannelMaintenance',code),
      })
      this.jobs.register('channel.messages_cleanup',this.channelMaintenanceWorker)
      this.sessionCleanupWorker.installMessageCleanup((receipt) => this.channelMaintenanceWorker.enqueueSession(receipt))
      this.sessionTitleWorker = new SessionTitleWorker(this.store,
        new PiSessionTitleGenerator(modelResolver, this.paths.configPath),
        (code) => this.logger?.log('warn', 'SessionTitle', code), this.telemetry, chatModels.isOrcaModel)
      this.sessionHistoryWorker = new SessionHistoryWorker(this.store, (event, sessionId, code) => {
        this.logger?.log(event === 'failed' || event === 'retry' ? 'warn' : 'info', 'SessionHistory',
          `event=${event} session_id=${sessionId ?? '-'}${code ? ` code=${code}` : ''}`)
      })
      this.agentDeletion = new AgentDeletionService(this.paths, this.settingsManager!, agents, this.agentStores,
        this.store, this.globalStore, this.storageCoordinator, this.jobs, this.channelConfiguration, this.channelManager, this.sessionCleanupWorker, {
          defaultAgentId: defaultId,
          hostManaged: config.agents !== undefined || config.agentConfig !== undefined || config.modelResolver !== undefined || config.defaultAgentId !== undefined,
          isBusy: (id) => {
            const sessions = this.agentStores.isOpen(id) ? this.agentStores.getDatabase(id).prepare(
              'SELECT id FROM sessions').all() as { id: string }[] : []
            sessions.push(...this.sessionCleanupWorker.list(id).map(({ sessionId }) => ({ id: sessionId })))
            return sessions.some((session) => this.taskRuntime.isSessionActive(session.id) || this.taskRuntime.isSessionPreparing(session.id) ||
              this.sandboxFiles.isSessionActive(session.id) || this.sandboxPool.isSessionActive(session.id) ||
              this.sessionCleanupWorker.isSessionActive(session.id)) || this.memoryCurationWorker.isActive(id) ||
              this.memoryCurationService.hasPendingOperations(id) || this.agentMemoryStore.hasPendingOperations(id) ||
              this.agentProfileService.hasPendingOperations(id) || this.jobs.hasActive(id, 'session.delete')
          },
          isAccountBusy: (accountId, exceptAgentId) => this.taskRuntime.getExecutionConfigurations().some((execution) =>
            execution.agentId !== exceptAgentId && execution.execution.origin.kind === 'channel' &&
            execution.execution.origin.channelType === 'wecom' && execution.execution.origin.accountId === accountId),
          resourceRoots: () => this.taskRuntime.getExecutionConfigurations().flatMap((execution) => execution.resourceAccess.allowedRoots),
          forget: (id) => {
            this.agentMemoryStore.forgetAgent(id)
            this.memoryCurationWorker.forgetAgent(id)
            this.store?.notifyOverviewChanged(id)
          },
          getAutomationBlockers: (id) => this.automationService.getAgentDeletionBlockers(id),
        })
      this.jobs.register('agent.delete', this.agentDeletion)
      this.channelManager.installDeletionAdmission((channelType, accountId) =>
        channelType === 'wecom' && this.agentDeletion.isChannelAccountBlocked(accountId))
      this.skillManagement = new SkillManagementService({
        dataRoot: this.paths.dataRoot,
        cachePath: this.paths.cachePath,
        userHome: os.homedir(),
        hasAgent: (id) => Boolean(this.agents.get(id) && !this.agentDeletion.isDeleting(id)),
        enterAgentOperation: (id) => this.agentDeletion.enter(id),
      })
      this.agentConfiguration = new AgentConfigurationService(this.settingsManager!, agents,
        this.modelProviderService, managedAgentFields, {
          defaults, defaultAgentId: defaultId,
          hostManaged: config.agents !== undefined || config.agentConfig !== undefined ||
            config.modelResolver !== undefined || config.defaultAgentId !== undefined,
          prepare: (agent) => {
            if ((agent.executionMode ?? 'host') !== 'sandbox' && agent.workspace === undefined) {
              agent.workspace = prepareAgentWorkingDirectory(this.paths, agent.id)
            }
            this.agentProfileStore.ensureAndLoad(agent.id)
            this.agentStores.ensureAgent(agent.id)
            this.store?.notifyOverviewChanged(agent.id)
          },
          assertAvailable: (id) => this.agentStores.assertAvailable(id),
          assertDirectoryAvailable: (directory) => this.agentDeletion.assertDirectoryAvailable(directory),
          remove: (agentId, input) => this.agentDeletion.delete(agentId, input),
          preview: (agentId) => this.agentDeletion.preview(agentId),
          sandboxCapabilities: this.sandboxCapabilities,
          assertExecutionModeSwitchAllowed: (agentId, nextMode) => {
            if (this.taskRuntime.getExecutionConfigurations().some((cfg) => cfg.agentId === agentId)) {
              throw Object.assign(new Error('该智能体当前存在运行中的任务，请等待任务结束后再切换执行模式。'), {
                code: 'SANDBOX_AGENT_BUSY',
              })
            }
            if (this.agentStores.isOpen(agentId)) {
              const activeRow = this.agentStores.getDatabase(agentId)
                .prepare("SELECT 1 FROM runs WHERE status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling') LIMIT 1")
                .get()
              if (activeRow) {
                throw Object.assign(new Error('该智能体存在未结束的任务，请等待任务完成后再切换执行模式。'), {
                  code: 'SANDBOX_AGENT_BUSY',
                })
              }
            }
            if (nextMode === 'sandbox') {
              const currentSettings = this.settingsManager!.loadSettings()
              if (currentSettings.bindings?.some((binding) => normalizeConfiguredAgentId(binding.agentId) === agentId)) {
                throw Object.assign(new Error('该智能体已绑定消息渠道，请先解绑渠道后再切换为沙盒执行模式。'), {
                  code: 'SANDBOX_AGENT_BUSY',
                })
              }
              if (this.automationService.getAgentDeletionBlockers(agentId).length > 0) {
                throw Object.assign(new Error('该智能体仍关联自动化规则，请先修改或删除相关自动化后再切换为沙盒执行模式。'), {
                  code: 'SANDBOX_AGENT_BUSY',
                })
              }
            }
          },
          onExecutionModeSwitched: (agentId) => {
            void this.sandboxPool.reclaimAgentIdle(agentId)
          },
        }, this.agentProfileStore)
      const hasBlockingDeletion = () => this.jobs.hasActive(undefined, 'agent.delete') || this.jobs.hasActive(undefined, 'session.delete')
      const assertMaintenanceIdle = async (code: string, message: string) => {
        // 关准入后等待此前已进入的写入完成，再确认没有不能中断的删除或入站事务。
        await this.storageCoordinator.withAdmission(async () => undefined)
        if (hasBlockingDeletion() || this.channelOrchestrator.hasPendingOperations()) throw updateError(code, message)
      }
      const inspectActiveWork = async () => {
        const activeRuns = await this.store.listActiveRuns()
        const runtimeWork = this.taskRuntime.getActiveWorkSummary()
        return {
          resumableRuns: activeRuns.filter((run) => run.status !== 'cancelling').length,
          waitingRuns: activeRuns.filter((run) => run.status === 'waiting_approval' || run.status === 'waiting_input').length,
          sideEffectingTools: runtimeWork.sideEffectingTools,
          queuedInputs: this.sessionInputs.countQueuedInputs(),
          blockingJobs: Number(this.jobs.hasActive(undefined, 'agent.delete')) + Number(this.jobs.hasActive(undefined, 'session.delete')),
        }
      }
      const beginDrain = () => {
        this.automationScheduler.beginDrain()
        this.sessionInputs.pauseForUpdate()
        this.recoveryService.beginDrain()
        this.taskRuntime.enterSafePointDrain()
      }
      const revertDrain = async () => {
        if (this.startupController.signal.aborted || this.gatewayState !== 'ready') return
        this.taskRuntime.exitSafePointDrain()
        this.recoveryService.reset()
        try {
          const prepared = await this.recoveryService.prepareStartupRecovery(this.startupController.signal)
          void this.recoveryService.dispatchStartupResumes(prepared.resumeQueue, this.startupController.signal)
            .catch((error: unknown) => { this.logger?.log('warn', 'Recovery', `Maintenance revert resume failed: ${String(error)}`) })
        } finally {
          this.sessionInputs.resumeFromUpdate()
          this.automationScheduler.resumeFromMaintenance()
        }
      }
      const blockedByMaintenance = () => this.systemRestart.isBlocked() || this.systemUpdates.isBlocked()
      this.systemUpdates = new WebUpdateService(this.paths.dataRoot, this.version, this.systemSettings, () =>
        assertMaintenanceIdle('KEIKO_UPDATE_BUSY', '仍有删除任务或渠道入站事务正在执行，请完成后再更新。'), {
        inspectActiveWork, onDrainStart: beginDrain, onDrainRevert: revertDrain,
        isRestarting: () => this.systemRestart.isReserving(),
      }, this.runtimeMode)
      this.systemRestart = new GatewayRestartService(this.paths.dataRoot, {
        gateway: () => this.getGatewayStatus(), maintenanceBusy: () => this.systemUpdates.isApplying(),
        assertIdle: () => assertMaintenanceIdle('GATEWAY_RESTART_BUSY', '请等删除或入站任务完成后再重启。'),
        activeWork: inspectActiveWork, beginDrain, revertDrain,
        stopWindows: config.requestRestartShutdown,
        log: (message) => this.logger?.log('warn', 'GatewayRestart', message),
      })
      this.systemBackups = new BackupService({
        paths: this.paths,
        globalStore: this.globalStore,
        agentStores: this.agentStores,
        runtimeMode: this.runtimeMode,
        backupTelemetry: (destinationPath) => this.telemetry.backup(destinationPath),
      })
      this.jobs.installAdmission(blockedByMaintenance)
      this.storageCoordinator.installUpdateAdmission(() => { if (this.gatewayState === 'ready') this.assertUpdateAdmission() })
      this.channelOrchestrator.installUpdateAdmission(blockedByMaintenance)
      this.sessionTitleWorker.installUpdateAdmission(blockedByMaintenance)
      this.memoryCurationWorker.installUpdateAdmission(blockedByMaintenance)
      this.memoryCurationService.installUpdateAdmission(() => this.assertUpdateAdmission())
    } catch (err: unknown) {
      this.vault?.clearSecrets()
      this.logStartupFailure(err)
      throw new GatewayInitializationError(err, async () => {
        // 先等待异步观察资源退出，再关闭已打开的存储；任一失败都保留锁和重试引用。
        await this.telemetry?.close()
        let cleanupError: unknown
        for (const resource of [openedAgents, openedGlobal]) {
          try { resource?.close() }
          catch (error) { cleanupError ??= error }
        }
        if (cleanupError) throw cleanupError
        this.instanceLock?.release()
      })
    }
  }

  /**
   * 启动服务：严格按照规格 13.1 节生命周期编排：
   * 1. 锁已在前置阶段获取保护
   * 2. 初始化并校验当前数据库结构并恢复渠道关联与账号生命周期
   * 3. 收口 MCP 与扩展静态状态，启动 HTTP 健康检查并公布本次运行版本
   * 4. 等安装/更新提交后恢复 Run，再开放业务及渠道、队列和后台 Worker
   * gateway.port / bind 显式配置优先于启动参数；未配置时沿用构造值或默认监听地址。
   * 未配置 gateway.port 时，显式传入 0 可由系统分配端口；非回环监听始终启用 Bearer 认证。
   * signal 或 stop 请求禁止后续启动和就绪公布；已进入的异步阶段先收口，再执行关闭。
   */
  async start(port = this.gatewayPort, host = this.gatewayHost, signal?: AbortSignal) {
    this.startupController.signal.throwIfAborted()
    if (this.startPromise) return this.startPromise
    const startupSignal = signal
      ? AbortSignal.any([signal, this.startupController.signal]) : this.startupController.signal
    this.startupWork = this.startResources(port, host, startupSignal)
    this.startPromise = this.startupWork.catch(async (error: unknown) => {
      // 只等待原始启动工作，避免 start 的失败清理与 stop 相互等待。
      try { await this.stop() }
      catch { /* 所有者仍持有 app；清理失败保留锁，并由入口协调后续重试。 */ }
      throw error
    })
    return this.startPromise
  }

  /** 启动工作只装配资源；失败清理由外层统一协调，不并发执行启动与资源关闭。 */
  private async startResources(port: number, host: string, signal: AbortSignal) {
    port = this.gatewayAccess.port ?? port
    host = this.gatewayAccess.bind === 'loopback' ? '127.0.0.1' : this.gatewayAccess.bind ?? host
    this.gatewayHost = host
    this.gatewayPort = port
    this.startedAt = new Date().toISOString()
    this.gatewayState = 'starting'
    this.logStartupStage('startup validation')

    try {
      signal.throwIfAborted()
      if (!isLoopbackHost(host) && host !== '0.0.0.0') {
        throw Object.assign(new Error(`Gateway host must be loopback or 0.0.0.0: ${host}`), {
          code: GATEWAY_ERROR_CODES.GATEWAY_HOST_FORBIDDEN,
        })
      }
      if ((this.requireAuth || !isLoopbackHost(host)) && !this.gatewayToken) {
        throw Object.assign(new Error('Gateway authentication token is not configured'), {
          code: GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED,
        })
      }
      // 观测库在独立 Worker 中异步启动；不阻断业务启动，读写入口与关闭阶段各自等待就绪或按预算终止。
      void this.telemetry.start()
      signal.throwIfAborted()
      await this.systemUpdates.start()
      signal.throwIfAborted()
      await this.systemRestart.start()
      signal.throwIfAborted()
      await this.jobs.recover()
      signal.throwIfAborted()
      this.logStartupStage('storage reconciliation')
      // 启动时提示被隔离的渠道凭据原因；复用读取校验，避免在状态查询时重复告警。
      const credentialWarning = this.channelCredentialStore.getStartupWarning()
      if (credentialWarning) {
        const message = `${GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE} ` +
          `file=${JSON.stringify(this.paths.channelCredentialsFilePath)}: ${credentialWarning}`
        this.logger?.log('warn', 'MessageChannel', message)
        if (this.logger?.isLevelEnabled('warn')) {
          console.warn(redactSensitiveText(`[WARN] [MessageChannel] ${message}`))
        }
      }

      // 渠道接收和到期回收均在所属 Agent 库内原子提交。

      this.logStartupStage('channel reconciliation')
      // 关联已有 Run 后继续账号水位收口，避免把 starting 误判为未执行。
      await this.channelManager.populateIngressAccounts(this.channelIngressAccounts)
      signal.throwIfAborted()
      await this.channelStore.recoverDeliveryAttempts(new Date().toISOString())
      await this.channelIngress.recoverImagePreparations(new Date().toISOString())
      await this.channelOrchestrator.recoverAssociations()
      signal.throwIfAborted()
      await this.channelManager.reconcileConfiguredLifecycle()
      signal.throwIfAborted()
      // 删除门禁已在装配时恢复；渠道关联对账后补交冻结，再允许 Run/队列恢复。
      await this.sessionCleanupWorker.prepareStartup()
      signal.throwIfAborted()
      await this.sessionHistoryWorker.prepareStartup()
      signal.throwIfAborted()

      this.logStartupStage('sandbox capability probe')
      await this.sandboxCapabilities.initialize()
      signal.throwIfAborted()
      await this.sandboxFiles.reconcileOnStartup()
      signal.throwIfAborted()

      this.logStartupStage('MCP catalogs')
      // 3. 从 mcp.json 的已加载配置重建内存目录，恢复前核对稳定的配置与 Schema 身份。
      for (const failure of await this.mcpServerService.refreshEnabledCatalogs()) {
        this.logger?.log('warn', 'MCP', `${failure.serverId}: ${failure.error}`)
      }
      signal.throwIfAborted()

      this.logStartupStage('extension preparation')
      await this.extensions.prepare()
      signal.throwIfAborted()
      this.logStartupStage('HTTP assembly')
      // 安装器只依赖健康与版本；任务恢复完成前，业务接口保持关闭。
      const serverDependencies = {
        logger: this.logger,
        telemetry: this.telemetry,
        store: this.store,
        extensions: this.extensions,
        workspaceService: this.workspaceService,
        worktrees: this.worktrees,
        gitCommits: this.gitCommits,
        runtime: this.taskRuntime,
        onApprovalResolved: (approvalId: string) => this.recoveryService.cancelScheduledApprovalExpiry(approvalId),
        vault: this.vault,
        authService: this.authService,
        attachments: this.chatAttachments,
        sandboxCapabilities: this.sandboxCapabilities,
        sandboxFiles: this.sandboxFiles,
        inputs: this.sessionInputs,
        plans: this.sessionPlans,
        managedBrowser: this.managedBrowser,
        allowLocalBrowserDevelopmentOrigins: this.isDevelopment && isLoopbackHost(host),
        systemSettings: this.systemSettings,
        systemUpdates: this.systemUpdates,
        systemRestart: this.systemRestart,
        systemBackups: this.systemBackups,
        agentConfig: this.agentConfig,
        agents: this.agents,
        agentConfiguration: this.agentConfiguration,
        jobs: this.jobs,
        agentDeletion: this.agentDeletion,
        updateAgentAccessMode: (agentId, accessMode, expectedRevision) => this.updateAgentAccessMode(agentId, accessMode, expectedRevision),
        gatewayToken: this.gatewayToken,
        requireAuth: this.requireAuth || !isLoopbackHost(host),
        gatewayAccess: this.gatewayAccess,
        gatewayAccessManagement: this.settingsManager && { settings: this.settingsManager, managed: this.gatewayAccessManaged },
        getGatewayStatus: () => this.getGatewayStatus(),
        isBusinessReady: () => this.businessReady,
        modelProviderService: this.modelProviderService,
        orca: this.orca,
        mcpServerService: this.mcpServerService,
        channelManager: this.channelManager,
        channelConfiguration: this.channelConfiguration,
        skillCatalog: this.skillCatalog,
        skillManagement: this.skillManagement,
        memory: this.agentMemoryStore,
        recall: this.agentHistoryService,
        curations: this.memoryCurationService,
        memoryFacts: this.store,
        automations: this.automationService,
      } satisfies import('./transport/http/server.js').ServerDependencies
      const extensionApplication = new ExtensionApplication(serverDependencies)
      this.extensions.runtime.bindOperations((input, signal, execution) => extensionApplication.invoke(input, signal, execution))
      const server = await buildServer(serverDependencies, (created) => { this.serverInstance = created })
      signal.throwIfAborted()

      this.logStartupStage('HTTP listen')
      await server.listen({ port, host })
      signal.throwIfAborted()
      const address = server.server.address()
      this.gatewayPort = typeof address === 'object' && address ? address.port : port
      this.gatewayRuntime.write({
        runtimeMode: this.runtimeMode,
        instanceId: this.instanceId,
        pid: process.pid,
        version: this.version,
        protocolVersion: GATEWAY_PROTOCOL_VERSION,
        host: this.gatewayHost,
        port: this.gatewayPort,
        basePath: this.gatewayAccess.basePath ?? '/',
        startedAt: this.startedAt,
        executable: process.argv[1] ?? process.execPath,
      })
      this.gatewayState = 'ready'
      this.logger?.log('info', 'KeikoApp', `Keiko Gateway listening on ${getGatewayBaseUrl(this.getGatewayStatus())}`)
      // 健康检查已可用，安装器可核验版本并提交；业务执行仍受更新门禁保护。
      if (this.systemUpdates.isBlocked()) this.logStartupStage('waiting for installation commit')
      else if (this.systemRestart.isBlocked()) this.logStartupStage('waiting for restart completion')
      while (this.systemUpdates.isBlocked() || this.systemRestart.isBlocked()) {
        signal.throwIfAborted()
        assertServiceStartupAllowed()
        try { await delay(250, undefined, { signal }) }
        catch (error) { signal.throwIfAborted(); throw error }
      }
      signal.throwIfAborted()
      this.logStartupStage('run recovery')
      await this.automationScheduler.reconcileOnStartup(this.fullBackupRestored)
      signal.throwIfAborted()
      await this.sessionInputs.recover()
      signal.throwIfAborted()
      const preparedRecovery = await this.recoveryService.prepareStartupRecovery(signal)
      const report = preparedRecovery.report
      this.logger?.log('info', 'Recovery',
        `Startup recovery reconciled ${report.recoveredCount} runs ` +
        `(resume=${preparedRecovery.resumeQueue.length}, waitingApproval=${report.preservedWaitingApprovalRuns.length}, ` +
        `waitingInput=${report.preservedWaitingInputRuns.length}, failedUnknown=${report.failedUnknownRuns.length}, ` +
        `expiredApprovals=${report.expiredApprovals.length}, failedRecovery=${report.failedRecoveryRuns.length})`)
      signal.throwIfAborted()
      await this.extensions.reconcileManagement()
      signal.throwIfAborted()
      this.logStartupStage('channel connections')
      // 渠道连接与队列认领同样延后到安装提交及历史任务对账之后。
      await this.channelManager.start(signal)
      signal.throwIfAborted()
      this.businessReady = true
      this.orca.start()
      // 业务就绪后再异步受控派发待恢复 Run（由 RunConcurrencyGate 限流），避免恢复过程阻塞 HTTP/WS 就绪。
      void this.recoveryService.dispatchStartupResumes(preparedRecovery.resumeQueue, signal)
        .catch((error: unknown) => { this.logger?.log('error', 'Recovery', String(error)) })
      this.sessionInputs.start()
      this.automationScheduler.start()
      // Gateway 就绪后才激活后台客户端，避免首条对话早于 HTTP 装配。
      void this.extensions.start().catch((error: unknown) => { this.logger?.log('error', 'Extension', String(error)) })
      this.logger?.log('info', 'KeikoApp', 'Gateway business recovery completed; execution admission is open')
      this.channelMessageDelivery.start()
      this.channelMaintenanceWorker.start()
      this.jobs.start((error) => this.logger?.log('warn', 'BusinessJob', (error as { code?: string })?.code ?? 'JOB_FAILED'))
      this.chatAttachments.start((error) => this.logger?.log('warn', 'ChatAttachments', String(error)))
      this.sessionHistoryWorker.start()
      this.sessionTitleWorker.start()
      // 临时关闭记忆整理后台任务：每分钟维护会全量校验任务与记忆文件，造成周期性 CPU 尖峰，优化后恢复。
      // 关闭期间不生成自动草稿，手动创建的整理任务停留在 queued，过期任务不回收，重启不恢复 generating 状态。
      // this.memoryCurationWorker.start()

      return { server, report }
    } catch (err: any) {
      const error = normalizeGatewayStartupError(err)
      if (signal.aborted && err === signal.reason) {
        this.gatewayState = 'draining'
      } else {
        this.logStartupFailure(error)
        this.gatewayState = 'failed'
      }
      throw error
    }
  }

  /** 先原子保存访问模式，再更新共享 Agent；携带 expectedRevision 时核验乐观锁，失败不改变运行时。 */
  private updateAgentAccessMode(agentId: string, accessMode: AccessMode, expectedRevision?: string): AgentSummary {
    return this.agentConfiguration.update(agentId, { accessMode }, expectedRevision)
  }

  /** 在错误进入持久化、SSE 或文件日志前移除当前模型凭据，并保留非敏感的错误格式。 */
  private sanitizeRunErrorDetails(details: string): string {
    let safeDetails = details
    for (const provider of this.modelProviderService?.getPiProviderDefinitions() ?? []) {
      if (provider.apiKey) safeDetails = safeDetails.replaceAll(provider.apiKey, '[REDACTED]')
    }
    return redactSensitiveText(safeDetails)
  }

  /** 所有任务失败默认写入 ERROR 日志，使用任务与模型标识关联桌面反馈，不记录任务正文。 */
  private logRunFailure(diagnostic: RunFailureDiagnostic): void {
    this.logger?.log('error', 'TaskRuntime', diagnostic.type, diagnostic)
  }

  /** 在进入可能阻塞或失败的启动阶段前记录位置，便于从最后一条日志定位初始化边界。 */
  private logStartupStage(stage: string): void {
    this.startupStage = stage
    this.logger?.log('info', 'KeikoApp', `Gateway startup stage: ${stage}`)
  }

  /** 清理资源前保存启动错误及稳定错误码；复用文件日志脱敏，不写入配置或凭据快照。 */
  private logStartupFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const code = (error as { code?: unknown } | null)?.code
    this.logger?.log('error', 'KeikoApp',
      `Gateway startup failed at ${this.startupStage}${typeof code === 'string' ? ` (${code})` : ''}: ${message}`)
  }

  /** 返回可供 `/v1/gateway/status` 使用的非敏感状态快照。 */
  getGatewayStatus(): GatewayStatusResponse {
    return {
      runtimeMode: this.runtimeMode,
      instanceId: this.instanceId,
      pid: process.pid,
      version: this.version,
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      host: this.gatewayHost,
      port: this.gatewayPort,
      basePath: this.gatewayAccess.basePath ?? '/',
      state: this.gatewayState,
      startedAt: this.startedAt,
      dataRoot: this.paths.dataRoot,
      homeDirectory: resolveHomeDirectory(),
      executable: process.argv[1] ?? process.execPath,
      platform: this.sandboxCapabilities.getSummary().platform,
      sandbox: this.sandboxCapabilities.getSummary(),
      capabilities: [
        'runs',
        'sandbox-execution',
        'chat-images',
        'chat-attachments',
        'sandbox-chat-attachments',
        'session-input-queue',
        'session-plans',
        'plan-implementation',
        'inline-commands',
        'inline-references',
        'managed-browser',
        ...(this.requireAuth || !isLoopbackHost(this.gatewayHost) ? ['workspace-terminal' as const] : []),
        'questions',
        'system-settings',
        'system-update',
        'system-backup',
        'sse',
        'event-stream-ws',
        'notifications-stream',
        'approvals',
        'recovery',
        'agents',
        'agent-management',
        'agent-permanent-deletion',
        'jobs',
        'global-sessions',
        'run-working-directory',
        'projects',
        'project-worktrees',
        'file-manager',
        'git-commits',
        'agent-access-modes',
        'agent-skills',
        'skill-management',
        'agent-memory',
        'conversation-history',
        'orca-token-plan',
        ...(this.modelProviderService ? ['model-providers' as const] : []),
        'mcp-management',
        'mcp-direct-catalog',
        'secret-vault',
        'user-auth',
        'message-channels',
        'automations',
      ],
    }
  }

  /** 停机立即阻止新执行；更新维护门禁仍与服务就绪分离，允许协调器核验健康状态。 */
  private assertUpdateAdmission(): void {
    if (this.startupController.signal.aborted) {
      throw Object.assign(new Error('Gateway 正在关闭，不能开始新的执行。'), {
        code: GATEWAY_ERROR_CODES.GATEWAY_NOT_READY,
      })
    }
    if (this.systemRestart?.isBlocked()) throw updateError('GATEWAY_RESTART_BUSY', '服务正在重启，请稍后再试。')
    if (this.systemUpdates?.isBlocked()) throw updateError('KEIKO_UPDATE_BUSY', 'Gateway 正在更新，请稍后重试。')
  }

  /**
   * 按照规格 13.2 节顺序优雅关闭：
   * 1. 停止渠道入站与队列认领，再关闭 HTTP 服务
   * 2. 停止 TaskRuntime，中止所有活跃 Run 并等待任务退出
   * 3. 停止渠道 Worker/连接与 MCP 子进程
   * 4. 关闭底层 SQLite 并释放单实例锁
   *
   * 关键不变量保证：若 TaskRuntime 停止失败（有执行未能退出），
   * 严禁关闭数据库，更严禁释放单实例锁，向外抛出异常以防止并发实例启动导致物理执行重叠！
   */
  stop(timeoutMs?: number): Promise<void> {
    const hardTimeoutMs = timeoutMs ?? this.shutdownHardTimeoutMs
    const drainTimeoutMs = timeoutMs !== undefined
      ? Math.min(this.shutdownDrainTimeoutMs, Math.floor(timeoutMs * 0.6))
      : this.shutdownDrainTimeoutMs
    this.businessReady = false
    this.startupController.abort()
    if (this.gatewayState !== 'failed' && this.gatewayState !== 'stopped') this.gatewayState = 'draining'
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = (async () => {
      // 先封闭所有调度入口并通知 TaskRuntime 进入安全检查点软排空，等待尚未返回的启动工作后再两阶段停机。
      this.automationScheduler.beginDrain()
      this.channelManager.closeAdmission()
      this.recoveryService.beginDrain()
      this.managedBrowser.beginDrain()
      this.taskRuntime.enterSafePointDrain()
      this.jobs.beginDrain()
      this.sessionInputs.beginClose()
      this.sessionCleanupWorker.beginDrain()
      this.sessionHistoryWorker.beginDrain()
      this.sessionTitleWorker.beginDrain()
      this.memoryCurationWorker.beginDrain()
      this.extensions.beginClose()
      await this.startupWork?.catch(() => undefined)
      await this.stopResources(drainTimeoutMs, hardTimeoutMs)
    })().catch((error: unknown) => {
      this.stopPromise = undefined
      throw error
    })
    return this.stopPromise
  }

  /** 离线扩展管理只核对安装控制事实，不激活扩展、不请求模型或恢复普通任务。 */
  async reconcileOfflineExtensions(): Promise<void> {
    await this.extensions.reconcileManagement()
  }

  /** 两阶段串行关闭资源：先宽限等待在途副作用工具自然落盘至安全检查点，超时再硬收口；失败阶段保留库与锁。 */
  private async stopResources(drainTimeoutMs: number, hardTimeoutMs: number): Promise<void> {
    this.systemUpdates?.stop()
    this.systemRestart?.stop()
    this.systemBackups?.stop()
    if (this.gatewayState === 'stopped') return
    if (this.gatewayState !== 'failed') {
      this.gatewayState = 'draining'
    }
    this.sessionCleanupWorker.beginDrain()
    this.automationScheduler.beginDrain()
    await this.channelMaintenanceWorker.stop()
    this.jobs.beginDrain()
    await this.jobs.stop()
    this.extensions.beginClose()
    this.sessionInputs.beginClose()
    this.sessionHistoryWorker.beginDrain()
    this.sessionTitleWorker.beginDrain()
    this.memoryCurationWorker.beginDrain()
    await this.recoveryService.stop()

    // 1. 阶段一（Safe-Point 软排空）：在关闭渠道入站与 HTTP 服务的同时，允许在途副作用工具自然收口至安全检查点。
    const safePointDrain = this.taskRuntime.waitForSafePointDrain(drainTimeoutMs)
    await this.channelManager.beginDrain()

    // 2. 停止接受新任务并关闭 HTTP 服务
    if (this.serverInstance) {
      await this.serverInstance.close()
      this.serverInstance = undefined
    }

    await safePointDrain
    // 软排空结束后关闭扩展宿主，避免在途扩展工具尚未落盘时被提前销毁子进程。
    const extensionStop = this.extensions.close().then(() => undefined, (cause: unknown) => cause)

    // 3. 阶段二（硬收口）：中止仍超出宽限的长耗时任务并等待物理退出（规格 13.2 节）
    // 若未能如期停止，抛出异常，中断关闭流程，保护数据库与实例锁
    const runtimeStop = this.taskRuntime.stop().then(() => undefined, (cause: unknown) => cause)
    let stopTimer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        runtimeStop.then((cause) => { if (cause) throw cause }),
        new Promise<never>((_resolve, reject) => {
          stopTimer = setTimeout(() => {
            reject(Object.assign(
              new Error(`TaskRuntime did not stop within ${hardTimeoutMs}ms`),
              { code: 'RUNTIME_STOP_TIMEOUT' },
            ))
          }, hardTimeoutMs)
        }),
      ])
    } finally {
      if (stopTimer) clearTimeout(stopTimer)
    }

    // 4. Runtime 停止后关闭渠道投递/连接，再关闭 MCP 连接和所属子进程。
    let memoryStopTimer: NodeJS.Timeout | undefined
    try {
      await Promise.race([Promise.all([this.memoryCurationWorker.stop(), this.sessionTitleWorker.stop()]), new Promise<never>((_resolve, reject) => {
        memoryStopTimer = setTimeout(() => reject(Object.assign(new Error('Background model workers did not stop in time'), { code: 'RUNTIME_STOP_TIMEOUT' })), hardTimeoutMs)
      })])
    } finally { if (memoryStopTimer) clearTimeout(memoryStopTimer) }
    await this.channelMessageDelivery.stop()
    await this.channelMaintenanceWorker.stop()
    await this.sessionHistoryWorker.stop()
    await this.sessionPlans.stop()
    await this.managedBrowser.stop()
    await this.sessionInputs.stop()
    await this.automationScheduler.stop()
    await this.chatAttachments.stop()
    await this.sandboxPool.stop()
    await this.sandboxFiles.stop()
    await this.sessionCleanupWorker.stop()
    await this.channelManager.stop()
    await this.orca.close()
    await this.mcpRuntime.close()
    const extensionStopFailure = await extensionStop
    if (extensionStopFailure) throw extensionStopFailure

    await this.telemetry.close()
    this.vault.clearSecrets()

    // Runtime 和 Worker 全部退出后，按 Agent、全局库的逆序释放连接。
    let closeError: unknown
    for (const store of [this.agentStores, this.globalStore]) {
      try {
        store.close()
      } catch (error) {
        closeError ??= error
      }
    }
    if (closeError) throw closeError

    // 6. 释放单实例锁
    if (this.instanceLock) {
      this.gatewayRuntime.removeOwned(this.instanceId, process.pid, this.startedAt)
      this.instanceLock.release()
      this.logger?.log('info', 'KeikoApp', `Released instance lock`)
    }
    if (this.gatewayState !== 'failed') {
      this.gatewayState = 'stopped'
    }
  }
}

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1'
}

function normalizeGatewayStartupError(error: unknown): Error & { code?: string } {
  const normalized = (error instanceof Error ? error : new Error(String(error))) as Error & {
    code?: string
  }
  if ((error as { code?: string } | null)?.code === 'EADDRINUSE') {
    normalized.message = `Gateway port is already in use: ${normalized.message}`
    normalized.code = GATEWAY_ERROR_CODES.GATEWAY_PORT_IN_USE
  }
  return normalized
}

/** 将配置入口的 Agent ID 转为规范小写，并统一映射为启动配置错误。 */
function normalizeConfiguredAgentId(agentId: string): string {
  try {
    return normalizeAgentId(agentId)
  } catch {
    throw Object.assign(new Error(`Invalid Agent id: ${String(agentId)}`), {
      code: 'SETTINGS_INVALID',
    })
  }
}

/** 规范化渠道绑定的 Agent 引用，不改变账号、用户或群标识的大小写语义。 */
function normalizeChannelBindings(
  bindings: readonly ChannelBindingSetting[] | undefined,
): ChannelBindingSetting[] | undefined {
  return bindings?.map((binding) => ({
    ...binding,
    agentId: normalizeConfiguredAgentId(binding.agentId),
  }))
}

function createConfiguredChannelAdapters(
  channels: ChannelSettings | undefined,
  bindings: readonly ChannelBinding[],
  agents: AgentCatalog,
  credentials: ChannelCredentialStore,
  timeZone: SystemTimeZone,
  onDiagnostic: (accountId: string, code: string, detail?: string) => void,
  onConnectionEvent: (accountId: string, event: WecomConnectionEvent) => void,
  onIngressLogEvent: (accountId: string, event: WecomIngressLogEvent) => void,
  onApproval: ChannelApprovalConsumer,
  isAccountAdmissionOpen: (accountId: string) => boolean,
  candidate?: { accountId: string; secret: string },
): ChannelAdapter[] {
  const adapters: ChannelAdapter[] = []
  if (channels?.wecom?.enabled !== true) return adapters
  for (const [accountId, account] of Object.entries(channels.wecom.accounts)) {
    if (account.enabled !== true) continue
    if (!account.botId) {
      onDiagnostic(accountId, GATEWAY_ERROR_CODES.CHANNEL_CONFIG_INVALID)
      continue
    }
    let secret: string | undefined
    try {
      secret = candidate?.accountId === accountId ? candidate.secret : credentials.read('wecom', accountId)
    } catch {
      onDiagnostic(accountId, GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE)
      continue
    }
    if (!secret) {
      onDiagnostic(accountId, GATEWAY_ERROR_CODES.CHANNEL_CREDENTIALS_UNAVAILABLE)
      continue
    }
    const accessPolicy = new ChannelAccessPolicy(account)
    const accountBindings = bindings.filter(
      (binding) =>
        binding.match.channel === 'wecom' && binding.match.accountId === accountId,
    )
    const routeAvailable =
      accountBindings.some((binding) => !binding.match.peer) &&
      accountBindings.every((binding) => agents.has(binding.agentId))
    if (!routeAvailable) onDiagnostic(accountId, GATEWAY_ERROR_CODES.CHANNEL_ROUTE_INVALID)
    adapters.push(new WecomChannelAdapter({
      accountId,
      botId: account.botId,
      secret,
      endpoint: normalizeWecomEndpoint(account.endpoint),
      welcomeMessage: routeAvailable ? account.welcomeMessage ??
        '我是 Keiko。想了解功能或设置助手，可以发送“设置一下助手”，也可以直接交代任务。' : undefined,
      isPeerAllowed: (peer, senderId) =>
        routeAvailable && isAccountAdmissionOpen(accountId) && accessPolicy.allows(peer, senderId),
      onDiagnostic: (code, detail) => onDiagnostic(accountId, code, detail),
      onConnectionEvent: (event) => onConnectionEvent(accountId, event),
      onIngressLogEvent: (event) => onIngressLogEvent(accountId, event),
      onApproval,
      timeZone,
    }))
  }
  return adapters
}

/** 格式化入站决策日志；企业微信发送者使用供应商字段名 userid。 */
function formatChannelIngressLog(event: ChannelIngressLogEvent): string {
  const senderField = event.channelType === 'wecom' ? 'userid' : 'sender_id'
  return [
    `channel=${event.channelType}`,
    `account=${event.accountId}`,
    `${senderField}=${JSON.stringify(event.senderId)}`,
    `peer_kind=${event.peerKind}`,
    `outcome=${event.outcome}`,
    `reason=${event.reason}`,
  ].join(' ')
}
