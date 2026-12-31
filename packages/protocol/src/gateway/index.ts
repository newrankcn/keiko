import type { RunEvent } from '../domain/event.js'
import type { ToolInvocationRecord } from '../ports/store.js'
import type { McpOAuthStateSummary, McpServer, McpTransportConfig } from '../domain/mcp.js'
import type { ChannelAccountStatus } from '../domain/channel.js'
import type { AccessMode } from '../domain/agent.js'

export * from './conversation.js'
export * from './session-input.js'
export * from './channels.js'
export * from './access.js'
export * from './orca.js'
export * from './response.js'
export * from './jobs.js'
export * from './git.js'
export * from './file-manager.js'
export * from './browser.js'
export * from './terminal.js'
export * from './event-stream.js'
export * from './notifications.js'
export { compareKeikoVersions } from './semver.js'
export { KEIKO_UPDATE_STAGES } from './update.js'
export * from './release.js'
export * from './distribution.js'
export * from './runtime-resources.js'
export * from './service-installation.js'
export * from './desktop.js'
export * from './backup.js'
export * from './restart.js'
export * from './rbac.js'
export * from './automations.js'

export type { GatewayLaunchCommand, KeikoNativeManifest, KeikoNativeFile } from './native.js'
export type {
  GatewayInstalledConfiguration, KeikoDirectInstallation, KeikoUpdatePreferences, KeikoUpdateResult,
  KeikoUpdateChannel, SystemSettings, UpdateSystemSettingsInput, KeikoUpdateCheckResult,
  KeikoUpdateLauncher, KeikoUpdateProcess, KeikoUpdateTaskContext, KeikoUpdateOperation, KeikoUpdateStatus,
  KeikoUpdateActiveWorkSummary, KeikoUpdateStage, KeikoUpdateProgress,
  ApplyKeikoUpdateInput,
} from './update.js'

/**
 * Gateway 进程生命周期状态。
 * `ready` 之前不接受业务写请求，`draining` 只允许查询和必要的取消操作。
 */
export type GatewayState = 'starting' | 'ready' | 'draining' | 'stopped' | 'failed'

/** Gateway 对客户端公开的能力标识。 */
export type GatewayCapability =
  | 'runs'
  | 'sse'
  | 'event-stream-ws'
  | 'notifications-stream'
  | 'approvals'
  | 'recovery'
  | 'agents'
  | 'agent-management'
  | 'agent-permanent-deletion'
  | 'jobs'
  | 'global-sessions'
  | 'run-working-directory'
  | 'projects'
  | 'project-worktrees'
  | 'file-manager'
  | 'managed-browser'
  | 'workspace-terminal'
  | 'git-commits'
  | 'model-providers'
  | 'orca-token-plan'
  | 'mcp-management'
  | 'mcp-direct-catalog'
  | 'message-channels'
  | 'agent-access-modes'
  | 'agent-skills'
  | 'skill-management'
  | 'agent-memory'
  | 'conversation-history'
  | 'system-traces'
  | 'chat-images'
  | 'chat-attachments'
  | 'sandbox-chat-attachments'
  | 'session-input-queue'
  | 'session-plans'
  | 'plan-implementation'
  | 'inline-commands'
  | 'inline-references'
  | 'questions'
  | 'system-settings'
  | 'system-update'
  | 'system-backup'
  | 'secret-vault'
  | 'user-auth'
  | 'automations'
  | 'sandbox-execution'

/** Gateway 支持的模型调用协议；Claude 和 Gemini 使用各自原生 API。 */
export type ModelProviderApi = 'openai-responses' | 'openai-chat-completions' | 'anthropic-messages' | 'google-generative-ai'

/** 模型能力标签不替代工具权限校验；reasoning 为从思考等级派生的展示标签。 */
export type ModelCapability = 'vision' | 'reasoning' | 'tools'

/** 从 Pi 内置目录读取的模型思考与输出上限默认值；未知模型保持空等级并允许手工配置。 */
export interface ModelThinkingDefaults {
  recognized: boolean
  thinkingLevels: import('../domain/model.js').ThinkingLevel[]
  defaultThinkingLevel: import('../domain/model.js').ThinkingLevel
  thinkingMode?: import('../domain/model.js').ThinkingMode
  /** Pi 内置目录声明的最大输出 Token；未知模型省略。 */
  maxOutputTokens?: number
}

/** 单个可被 Agent 通过 `providerId/modelId` 选择的模型配置。 */
export interface ModelConfigView {
  /** Provider 内唯一且发送给供应商的实际模型 ID。 */
  id: string
  /** 控制台显示名称。 */
  name: string
  enabled: boolean
  capabilities: ModelCapability[]
  /** 本地上下文上限；省略时不限制，也不按窗口自动压缩。 */
  contextWindow?: number
  /** 单次模型响应的最大输出 Token 上限；存量配置缺失时按兼容默认值补齐。 */
  maxOutputTokens: number
  /** 可选择的 Pi 思考等级；空数组禁用思考控制。 */
  thinkingLevels?: import('../domain/model.js').ThinkingLevel[]
  /** 仅 Claude 原生协议支持；省略时尝试读取内置目录。 */
  thinkingMode?: import('../domain/model.js').ThinkingMode
  /** 新任务未显式选择时使用的等级。 */
  defaultThinkingLevel?: import('../domain/model.js').ThinkingLevel
  /** 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 */
  reasoningSummary?: import('../domain/model.js').ReasoningSummary
  /** 工具严格 Schema 校验开关；仅 google-generative-ai / openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  strictTools?: boolean
  /** 提示词缓存键发送策略；仅 openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  promptCacheKeyMode?: import('../domain/model.js').PromptCacheKeyMode
  /** 单个模型配置的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 */
  revision?: string
}

/** 客户端可见的模型供应商配置；支持回显已配置的 API Key。 */
export interface ModelProviderView {
  id: string
  name: string
  api: ModelProviderApi
  baseUrl: string
  enabled: boolean
  hasApiKey: boolean
  apiKey?: string
  models: ModelConfigView[]
  /** 供应商本体与凭据状态的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 */
  revision?: string
}

/** 创建模型供应商时可同时提交凭据；凭据由 Gateway 单独安全保存。 */
export interface CreateModelProviderInput {
  id: string
  name: string
  api: ModelProviderApi
  baseUrl: string
  enabled?: boolean
  apiKey?: string
}

/** 更新模型供应商；`apiKey: null` 表示删除已保存的凭据。 */
export interface UpdateModelProviderInput {
  name?: string
  api?: ModelProviderApi
  baseUrl?: string
  enabled?: boolean
  apiKey?: string | null
}

/** 新增模型配置；`id` 是 Provider 内唯一且发送给供应商的实际模型 ID。 */
export interface CreateModelConfigInput {
  id: string
  name: string
  enabled?: boolean
  capabilities?: ModelCapability[]
  /** 本地上下文上限；省略时不限制，也不按窗口自动压缩。 */
  contextWindow?: number
  /** 单次模型响应的最大输出 Token 上限，必须为正整数。 */
  maxOutputTokens: number
  /** 可选择的 Pi 思考等级；空数组禁用思考控制。 */
  thinkingLevels?: import('../domain/model.js').ThinkingLevel[]
  /** 仅 Claude 原生协议支持；省略时尝试读取内置目录。 */
  thinkingMode?: import('../domain/model.js').ThinkingMode
  /** 新任务未显式选择时使用的等级。 */
  defaultThinkingLevel?: import('../domain/model.js').ThinkingLevel
  /** 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 */
  reasoningSummary?: import('../domain/model.js').ReasoningSummary
  /** 工具严格 Schema 校验开关；仅 google-generative-ai / openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  strictTools?: boolean
  /** 提示词缓存键发送策略；仅 openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  promptCacheKeyMode?: import('../domain/model.js').PromptCacheKeyMode
}

/** 模型 ID 不可原地修改；`contextWindow: null` 清除上限，省略保持原值；`maxOutputTokens` 必填字段不允许清空。 */
export interface UpdateModelConfigInput {
  name?: string
  enabled?: boolean
  capabilities?: ModelCapability[]
  contextWindow?: number | null
  /** 正整数更新单次响应最大输出 Token；省略保持原值。 */
  maxOutputTokens?: number
  thinkingLevels?: import('../domain/model.js').ThinkingLevel[]
  thinkingMode?: import('../domain/model.js').ThinkingMode | null
  /** null 清除默认等级。 */
  defaultThinkingLevel?: import('../domain/model.js').ThinkingLevel | null
  /** 仅 openai-responses 协议支持；null 清除显式值并回到默认关闭。 */
  reasoningSummary?: import('../domain/model.js').ReasoningSummary | null
  /** 仅 google-generative-ai / openai-responses / openai-chat-completions 支持；null 清除显式值并回到默认。 */
  strictTools?: boolean | null
  /** 仅 openai-responses / openai-chat-completions 支持；null 清除显式值并回到默认。 */
  promptCacheKeyMode?: import('../domain/model.js').PromptCacheKeyMode | null
}

/** 模型供应商远端发现接口返回的最小模型信息。 */
export interface DiscoveredModel {
  id: string
  name?: string
  /** 远端发现接口或 Pi 内置目录可识别的建议最大输出 Token；未知时省略。 */
  maxOutputTokens?: number
}

/** 客户端可见的 Agent 摘要，不包含提示词或模型凭据。 */
export interface AgentSummary {
  id: string
  name?: string
  /** Agent 默认模型的复合 ID；空字符串表示尚未绑定模型，仍可通过管理接口完成配置。 */
  modelId: string
  /** 新 Run 将继承的目录，含 Gateway 自动创建的默认目录；沙盒模式下省略。 */
  workspace?: string
  accessMode: 'auto' | 'full'
  /** Agent 配置的执行模式；缺省为 host。 */
  executionMode?: import('../domain/sandbox.js').AgentExecutionMode
  /** Agent 可配置工具能力组；省略项按执行模式默认值生效。 */
  toolCapabilities?: import('../domain/sandbox.js').AgentToolCapabilities
  /** 运行时投影：当前 Gateway 是否支持该 Agent 配置的 executionMode（不纳入 revision）。 */
  executionModeAvailable?: boolean
  /** 运行时投影：当 executionModeAvailable 为 false 时的稳定不可用原因码（不纳入 revision）。 */
  executionModeUnavailableReason?: import('../domain/sandbox.js').SandboxCapabilityReasonCode
  /** 智能体配置的乐观锁修订令牌（不透明字符串，回传至 If-Match）。 */
  revision?: string
}

/** Agent 管理详情与摘要共享结构化字段；档案正文通过独立接口管理。 */
export type AgentConfigurationView = AgentSummary

/** Agent 默认工作约定的完整正文与字节版本；仅对应专属目录中的 AGENTS.md。 */
export interface AgentInstructionsDocument {
  content: string
  revision: string
}

/** 完整替换默认工作约定；必须携带读取时的版本，空正文表示清空。 */
export interface UpdateAgentInstructionsInput {
  content: string
  expectedRevision: string
}

/** 部分更新 Agent 配置；至少提供一项，省略项保持不变，不接受 null 或修改稳定 ID。 */
export interface UpdateAgentConfigurationInput {
  name?: string
  modelId?: string
  /** 绝对路径或 ~/；保存时校验格式，新 Run 校验目录存在性与资源授权。 */
  workspace?: string
  accessMode?: AccessMode
  executionMode?: import('../domain/sandbox.js').AgentExecutionMode
  toolCapabilities?: import('../domain/sandbox.js').AgentToolCapabilities
}

/** 创建 Agent；ID 大小写不敏感，其余字段省略时继承应用默认值，不接受 null。 */
export interface CreateAgentInput extends UpdateAgentConfigurationInput {
  id: string
}

/** GET /v1/agents 的响应；defaultAgentId 必须属于 agents。 */
export interface AgentListResponse {
  defaultAgentId: string
  agents: AgentSummary[]
}

/** 目录预览的权限上下文；已有会话从持久偏好解析，草稿可指定即将保存的偏好。 */
export interface DirectoryAccessContext {
  sessionId?: string
  permissionMode?: import('../domain/agent.js').AccessMode | null
}

/** 浏览 Gateway 宿主目录；省略路径使用服务账号的主目录，无 Agent 时固定按 Auto access 校验。 */
export interface ListSystemDirectoriesInput extends DirectoryAccessContext {
  path?: string
  /** 仅会话目录选择携带；sessionId/permissionMode 必须与 agentId 一同提供。 */
  agentId?: string
}

/** 宿主目录选择器的只读结果；仅列出真实直属目录，不跟随子项符号链接或授予工具权限。 */
export interface SystemDirectoryList {
  path: string
  /** 根目录或父级不允许访问时为 null。 */
  parentPath: string | null
  directories: { name: string; path: string }[]
  /** 达到扫描或返回数量上限时，可输入完整路径继续浏览。 */
  truncated: boolean
}

/**
 * 在已存在的宿主目录内新建单个直属文件夹；沿用浏览时的权限上下文与敏感目录排除。
 * 只创建一层，不递归、不覆盖已有条目，也不会因此授予工具权限。
 */
export interface CreateSystemDirectoryInput extends DirectoryAccessContext {
  /** 父目录的宿主绝对路径，必须已存在。 */
  path: string
  /** 单个文件夹名称：不含路径分隔符与控制字符，最长 255 个字符。 */
  name: string
  /** 仅会话目录选择携带；sessionId/permissionMode 必须与 agentId 一同提供。 */
  agentId?: string
}

/** 新建文件夹的结果；path 为创建后重新校验的真实绝对路径，可直接用于后续浏览与选择。 */
export interface CreateSystemDirectoryResult {
  name: string
  path: string
}

/** 会话资源分页可按显示名查找，不把搜索词用于文件系统寻址。 */
export type SessionFileSearchQuery = import('../domain/attachment.js').SessionFileQuery & { search?: string }

/** 文件引用候选只包含路径元数据，选中不会读取正文或扩大工具授权。 */
export interface FileMentionEntry {
  name: string
  path: string
  relativePath: string
  kind: 'file' | 'directory'
}

/** 空 query 列出直属条目，非空 query 在目录下有界搜索；truncated 表示可缩小范围继续查找。 */
export interface FileMentionList {
  directory: string
  entries: FileMentionEntry[]
  truncated: boolean
}

/** 已授权目录内文件的当前 UTF-8 正文；仅供只读预览，不代表历史操作时的内容。 */
export interface FilePreview {
  path: string
  content: string
  format: 'markdown' | 'text'
}

/** 当前目录的只读 Git 状态；未安装 Git、命令超时或读取失败均为 unavailable。 */
export type GitStatus =
  | { status: 'branch'; branch: string }
  | { status: 'detached'; commit: string }
  | { status: 'not_repository' | 'unavailable' }

export { SKILL_UPLOAD_LIMITS } from '../domain/skill.js'
export type {
  AgentLocalSkillListResponse,
  GlobalSkillListResponse,
  ManagedSkillFileEntry,
  ManagedSkillItem,
  SkillDetailResponse,
  SkillDiagnostic,
  SkillInstallCommitInput,
  SkillInstallCommitItemResult,
  SkillInstallCommitResponse,
  SkillInstallScope,
  SkillInstallStageResponse,
  SkillInstallTarget,
  SkillListResponse,
  SkillLockEntry,
  SkillLockSourceType,
  SkillSource,
  SkillStageCandidate,
  SkillSummary,
  SkillUploadInitResponse,
} from '../domain/skill.js'
export type {
  MemoryInfo, MemoryDocument, MemoryDocumentSummary, MemoryMutationResult,
  WriteMemoryDocumentInput, DeleteMemoryDocumentInput,
} from '../domain/memory.js'

/** 当前进程是否已认证当前配置的身份；重启或更换机器人后重新进入 unbound。 */
export type ChannelIdentityStatus = 'unbound' | 'verified'

/** GET /v1/channels 返回的单账号非敏感状态。 */
export interface ChannelAccountSummary {
  channelType: string
  accountId: string
  configured: boolean
  enabled: boolean
  defaultAgentId: string | null
  agentIds: string[]
  peerBindingCount: number
  status: ChannelAccountStatus
  identityStatus: ChannelIdentityStatus
  hasCredentials: boolean
  ingressBlockedCode: string | null
  queueBlockedCode: string | null
  deliveryBlockedCode: string | null
  queuedCount: number
  startingCount: number
  activeRunCount: number
  noRunTerminalCount: number
  ingressRecordLimitReached: boolean
  pendingDeliveryCount: number
  failedDeliveryCount: number
  abandonedDeliveryCount: number
  interruptedRunCount: number
  waitingApprovalRunCount: number
  lastConnectedAt: string | null
  lastErrorCode: string | null
  /** 脱敏后的最近错误摘要；无错误或无可用摘要时为 null。 */
  lastErrorMessage: string | null
  lastErrorAt: string | null
}

export interface ChannelAccountListResponse {
  accounts: ChannelAccountSummary[]
}

/** 将已配置模型分配给 Agent；只修改模型 ID，不修改 Session 绑定。 */
export interface UpdateAgentModelInput {
  modelId: string
}

/** 更新 Agent 共享的访问模式；后续新 Run 生效，已接管执行的策略保持至下次恢复。 */
export interface UpdateAgentAccessModeInput {
  accessMode: AccessMode
}

/** MCP Server 管理 API 的非敏感视图与请求 DTO。 */
export interface McpServerView extends McpServer {
  hasCredentials: boolean
  connectionStatus: 'disconnected' | 'connected'
  environmentKeys?: readonly string[]
  headerKeys?: readonly string[]
  /** 仅 streamable-http Server 返回；包含非敏感 OAuth 授权摘要，不含密钥或 Token。 */
  oauth?: McpOAuthStateSummary
  /** 当使用 Gateway HTTPS 自动回调时，返回可在 OAuth 提供方登记的完整 redirect_uri。 */
  publicOAuthRedirectUrl?: string
}

export interface CreateMcpServerInput {
  id: string
  name: string
  transport: McpTransportConfig
}

export interface UpdateMcpServerInput {
  expectedVersion: number
  name?: string
  enabled?: boolean
  transport?: McpTransportConfig
  credentials?: Readonly<Record<string, string>> | null
  /** 单独更新或清除预注册 OAuth Client Secret；不得与 name/enabled/transport 混合提交。 */
  oauthClientSecret?: string | null
}

/** 显式重载 mcp.json 时单个 Server 的运行时清理或自动发现失败；不回滚已提交配置。 */
export interface ReloadMcpServersFailure {
  serverId: string
  error: string
  /** 失败时的稳定错误码（如 MCP_AUTH_REQUIRED、MCP_CONNECTION_FAILED）；非网关异常时省略。 */
  code?: string
}

/** 显式重载 mcp.json 后的脱敏视图与变更摘要。 */
export interface ReloadMcpServersResult {
  servers: McpServerView[]
  /** 新文件中新增的 Server ID，按文件登记顺序。 */
  added: string[]
  /** 名称、启用状态或配置指纹发生变化的 Server ID。 */
  updated: string[]
  /** 新文件中已移除的 Server ID。 */
  removed: string[]
  /** 已提交配置后运行时清理或自动发现失败的条目，不回滚本次重载。 */
  failures: ReloadMcpServersFailure[]
}

/** 进行中的 MCP OAuth 授权会话状态；仅保存在内存，永不返回 codeVerifier 或 Token。 */
export type McpOAuthFlowStatus = 'pending' | 'completed' | 'failed' | 'cancelled' | 'expired'

export interface McpOAuthFlowView {
  flowId: string
  serverId: string
  status: McpOAuthFlowStatus
  /** 待用户在浏览器打开的授权页面 URL（仅 pending 状态返回）。 */
  authorizationUrl?: string
  /** 本次授权实际使用的 HTTPS 或本机回环回调地址，不含响应参数。 */
  redirectUrl?: string
  /** 本次授权请求的 Scope（空格分隔）。 */
  scope?: string
  /** 授权会话过期时间（ISO-8601）。 */
  expiresAt: string
  /** 失败时的脱敏错误说明（仅 failed 状态返回）。 */
  error?: string
  /** 失败时的稳定错误码（仅 failed 状态返回）。 */
  errorCode?: string
  /** 授权是否已完成。 */
  authorized?: boolean
}

export interface StartMcpOAuthResult {
  /** authorized 表示已有 refresh_token 续签成功无需交互；redirect 表示需在浏览器完成授权。 */
  kind: 'authorized' | 'redirect'
  server: McpServerView
  /** kind === 'redirect' 时返回内存授权会话详情。 */
  flow?: McpOAuthFlowView
}

export interface CompleteMcpOAuthInput {
  /** 无法自动回调时从浏览器地址栏粘贴的本次授权完整回调 URL。 */
  redirectUrl: string
}

export interface CompleteMcpOAuthResult {
  server: McpServerView
  flow: McpOAuthFlowView
}

export interface DisconnectMcpOAuthResult {
  server: McpServerView
}

/** 创建会话的可选路由；agentId 与 SessionKey 前缀同时提供时必须一致。 */
export interface CreateSessionOptions {
  agentId?: string
  sessionKey?: import('../domain/session-key.js').SessionKey
  /** 仅普通本地会话可关联项目，创建后不可改绑；省略时新建未归组会话。 */
  projectId?: string | null
  /** 会话显式选择的目录路径；省略或 null 时依次继承所属项目、Agent 默认目录。 */
  workDirectory?: string | null
  /** 会话模型覆盖；null 或缺失时继承当前 Agent。 */
  modelId?: string | null
  /** 会话思考等级；null 或缺失时继承当前模型默认值。 */
  thinkingLevel?: import('../domain/model.js').ThinkingLevel | null
  /** 初始工作模式；省略时为 normal，复用已有会话不覆盖当前模式。 */
  mode?: import('../domain/planning.js').SessionMode
  /** 会话权限覆盖；省略或 null 继承 Agent，复用已有会话不覆盖偏好。 */
  permissionMode?: import('../domain/agent.js').AccessMode | null
  /** 可选初始会话标题；省略时为未命名会话，在首次发起任务时自动从输入生成。 */
  title?: string | null
}

export type { UpdateSessionInput } from '../domain/session.js'

/** HTTP 创建 Run 的公开输入；来源与执行身份由宿主派生，不允许客户端注入。 */
export interface StartRunRequest {
  input: string
  attachmentIds?: readonly string[]
  /** 有序引用快照；正文、附件与引用至少一项非空。 */
  references?: readonly import('../domain/content-reference.js').ContentReference[]
  /** 用户确认的命令在原文中的位置。 */
  commandSpans?: readonly import('../domain/command.js').CommandSpan[]
}

/** 编辑时可省略附件或旧格式引用；改写带行内引用或命令的正文须同时提交相应位置，空数组清除。 */
export type EditRunRequest = StartRunRequest

/** 点击实施时固定当前方案修订；不接受聊天正文或调用方指定来源。 */
export interface ImplementSessionPlanRequest {
  expectedRevision: string
}

/** 受理后返回 Run 句柄与当前会话设置，不等待模型完成。 */
export interface ImplementSessionPlanResponse {
  run: import('../domain/session.js').RunHandle
  session: import('../domain/session.js').Session
}

/** Session 入口能力；由 Gateway 根据会话来源与生命周期计算。 */
export interface SessionCapabilities {
  canStartRun: boolean
  /** 外部会话从统一输入队列追加独立的 Web 任务。 */
  canQueueWebInput?: boolean
  /** 是否为自动化专属会话。 */
  isAutomation?: boolean
  /** 仅自动化专属会话提供所属规则 ID（供会话页只读关联）。 */
  automationId?: string
  /** 独立输出续聊能力，按当前操作者投影；就绪仍须经过忙碌和写入准入校验。 */
  automationFollowup?: 'ready' | 'not_ready' | 'needs_review'
}

/** Session 列表条目；能力仅是服务端计算的入口视图，不写入 Session 实体。 */
export type SessionListItem = import('../domain/session.js').Session & {
  capabilities: SessionCapabilities
  /** 当前未结束 Run 的状态；无活跃 Run 为 null。 */
  activeRunStatus: import('../domain/session.js').RunStatus | null
}

/** CLI 与管理界面读取的 Session 实体活动摘要。 */
export type SessionSummaryItem = import('../domain/session.js').SessionSummary

/** 主会话获取/reset 与普通 Session 详情共用的响应。 */
export interface SessionRouteResponse {
  session: import('../domain/session.js').Session
  activeRunId: string | null
  capabilities: SessionCapabilities
}

/** 历史消息的只读来源视图；由所属 Run 从 Session 与入站关联派生的 execution 投影。 */
export type SessionMessageView = import('../domain/session.js').Message & {
  /** 乐观消息尚未持久化时可省略；持久化来源不可验证时为 null。 */
  origin?: import('../domain/session.js').RunExecutionSnapshot['origin'] | null
}

/** Gateway 运行时文件中保存的非敏感进程元数据。 */
export interface GatewayRuntimeMetadata {
  /** 生命周期归属由启动入口注入，缺省历史记录按 service 处理。 */
  runtimeMode?: 'service' | 'desktop'
  /** 数据目录的持久实例标识；首次启动生成 16 个 URL 安全随机字符，重启和迁移保持不变。 */
  instanceId: string
  /** Gateway 进程 ID。 */
  pid: number
  /** Gateway 版本。 */
  version: string
  /** HTTP/SSE 协议版本。 */
  protocolVersion: number
  /** 实际绑定的主机。 */
  host: string
  /** 实际监听端口。 */
  port: number
  /** 实际 HTTP 挂载路径；新记录始终返回规范化值，历史记录省略时按 / 处理。 */
  basePath?: string
  /** 进程启动时间（ISO 8601）。 */
  startedAt: string
  /** 启动入口路径。 */
  executable: string
}

/** `/v1/gateway/status` 返回的 Gateway 状态。 */
export interface GatewayStatusResponse extends GatewayRuntimeMetadata {
  /** 当前生命周期状态。 */
  state: GatewayState
  /** Gateway 使用的数据根目录。 */
  dataRoot: string
  /** Gateway 服务账号的用户主目录真实路径（`~` 展开结果）；旧版本服务端可能省略。 */
  homeDirectory?: string
  /** Gateway 进程所在操作系统平台；旧版本服务端可能省略。 */
  platform?: import('../domain/sandbox.js').SandboxPlatform
  /** 实例级本地沙盒能力摘要（非敏感运行时状态，不暴露宿主路径）；旧版本服务端可能省略。 */
  sandbox?: import('../domain/sandbox.js').SandboxCapabilitySummary
  /** 当前服务支持的能力。 */
  capabilities: readonly GatewayCapability[]
}

/** Gateway HTTP 层使用的稳定错误码。 */
export const GATEWAY_ERROR_CODES = {
  KEIKO_RUNTIME_PLATFORM_UNSUPPORTED: 'KEIKO_RUNTIME_PLATFORM_UNSUPPORTED',
  KEIKO_RUNTIME_NODE_UNSUPPORTED: 'KEIKO_RUNTIME_NODE_UNSUPPORTED',
  KEIKO_RUNTIME_SQLITE_UNAVAILABLE: 'KEIKO_RUNTIME_SQLITE_UNAVAILABLE',
  KEIKO_RUNTIME_RG_UNAVAILABLE: 'KEIKO_RUNTIME_RG_UNAVAILABLE',
  KEIKO_RUNTIME_RG_INVALID: 'KEIKO_RUNTIME_RG_INVALID',
  KEIKO_RUNTIME_TOOLS_INVALID: 'KEIKO_RUNTIME_TOOLS_INVALID',
  KEIKO_RUNTIME_PREPARE_BUSY: 'KEIKO_RUNTIME_PREPARE_BUSY',
  KEIKO_RUNTIME_DOWNLOAD_INVALID: 'KEIKO_RUNTIME_DOWNLOAD_INVALID',
  KEIKO_RUNTIME_DOWNLOAD_FAILED: 'KEIKO_RUNTIME_DOWNLOAD_FAILED',
  QUESTION_NOT_FOUND: 'QUESTION_NOT_FOUND',
  QUESTION_CONFLICT: 'QUESTION_CONFLICT',
  QUESTION_FORBIDDEN: 'QUESTION_FORBIDDEN',
  SYSTEM_SETTINGS_UNAVAILABLE: 'SYSTEM_SETTINGS_UNAVAILABLE',
  KEIKO_UPDATE_PREFERENCES_INVALID: 'KEIKO_UPDATE_PREFERENCES_INVALID',
  KEIKO_UPDATE_PREFERENCES_BUSY: 'KEIKO_UPDATE_PREFERENCES_BUSY',
  KEIKO_UPDATE_PREFERENCES_WRITE_FAILED: 'KEIKO_UPDATE_PREFERENCES_WRITE_FAILED',
  KEIKO_UPDATE_REGISTRY_INVALID: 'KEIKO_UPDATE_REGISTRY_INVALID',
  KEIKO_REGISTRY_AUTH_INVALID: 'KEIKO_REGISTRY_AUTH_INVALID',
  KEIKO_REGISTRY_AUTH_REQUIRED: 'KEIKO_REGISTRY_AUTH_REQUIRED',
  KEIKO_UPDATE_DOWNLOAD_FAILED: 'KEIKO_UPDATE_DOWNLOAD_FAILED',
  KEIKO_UPDATE_REGISTRY_NOT_FOUND: 'KEIKO_UPDATE_REGISTRY_NOT_FOUND',
  KEIKO_UPDATE_CHANNEL_NOT_FOUND: 'KEIKO_UPDATE_CHANNEL_NOT_FOUND',
  KEIKO_UPDATE_INVALID_VERSION: 'KEIKO_UPDATE_INVALID_VERSION',
  KEIKO_UPDATE_INVALID_RESULT: 'KEIKO_UPDATE_INVALID_RESULT',
  KEIKO_UPDATE_DOWNLOAD_INVALID: 'KEIKO_UPDATE_DOWNLOAD_INVALID',
  KEIKO_UPDATE_CHECK_TIMEOUT: 'KEIKO_UPDATE_CHECK_TIMEOUT',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',
  PLAN_VERSION_CONFLICT: 'PLAN_VERSION_CONFLICT',
  PLAN_INVALID: 'PLAN_INVALID',
  PLAN_LIMIT_EXCEEDED: 'PLAN_LIMIT_EXCEEDED',
  PLAN_UNAVAILABLE: 'PLAN_UNAVAILABLE',
  PLAN_OUTPUT_LIMIT: 'PLAN_OUTPUT_LIMIT',
  PLAN_FORBIDDEN: 'PLAN_FORBIDDEN',
  ATTACHMENT_INVALID: 'ATTACHMENT_INVALID',
  ATTACHMENT_TOO_LARGE: 'ATTACHMENT_TOO_LARGE',
  ATTACHMENT_STORAGE_FULL: 'ATTACHMENT_STORAGE_FULL',
  ATTACHMENT_READ_UNAVAILABLE: 'ATTACHMENT_READ_UNAVAILABLE',
  ATTACHMENT_LIMIT_EXCEEDED: 'ATTACHMENT_LIMIT_EXCEEDED',
  ATTACHMENT_NOT_FOUND: 'ATTACHMENT_NOT_FOUND',
  ATTACHMENT_ALREADY_BOUND: 'ATTACHMENT_ALREADY_BOUND',
  MODEL_IMAGE_UNSUPPORTED: 'MODEL_IMAGE_UNSUPPORTED',
  GATEWAY_NOT_READY: 'GATEWAY_NOT_READY',
  GATEWAY_PORT_IN_USE: 'GATEWAY_PORT_IN_USE',
  GATEWAY_HOST_FORBIDDEN: 'GATEWAY_HOST_FORBIDDEN',
  GATEWAY_AUTH_REQUIRED: 'GATEWAY_AUTH_REQUIRED',
  GATEWAY_AUTH_INVALID: 'GATEWAY_AUTH_INVALID',
  GATEWAY_PROTOCOL_MISMATCH: 'GATEWAY_PROTOCOL_MISMATCH',
  GATEWAY_CREDENTIALS_UNAVAILABLE: 'GATEWAY_CREDENTIALS_UNAVAILABLE',
  GATEWAY_SERVICE_CONFLICT: 'GATEWAY_SERVICE_CONFLICT',
  GATEWAY_SERVICE_ALREADY_INSTALLED: 'GATEWAY_SERVICE_ALREADY_INSTALLED',
  GATEWAY_SERVICE_NOT_INSTALLED: 'GATEWAY_SERVICE_NOT_INSTALLED',
  GATEWAY_SERVICE_COMMAND_FAILED: 'GATEWAY_SERVICE_COMMAND_FAILED',
  GATEWAY_SERVICE_INVALID: 'GATEWAY_SERVICE_INVALID',
  GATEWAY_SERVICE_UNSUPPORTED: 'GATEWAY_SERVICE_UNSUPPORTED',
  GATEWAY_RESTART_UNAVAILABLE: 'GATEWAY_RESTART_UNAVAILABLE',
  GATEWAY_RESTART_BUSY: 'GATEWAY_RESTART_BUSY',
  GATEWAY_RESTART_CHANGED: 'GATEWAY_RESTART_CHANGED',
  MODEL_PROVIDER_NOT_FOUND: 'MODEL_PROVIDER_NOT_FOUND',
  MODEL_PROVIDER_CONFLICT: 'MODEL_PROVIDER_CONFLICT',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  MODEL_ID_CONFLICT: 'MODEL_ID_CONFLICT',
  MODEL_IN_USE: 'MODEL_IN_USE',
  MODEL_PROVIDER_REQUEST_FAILED: 'MODEL_PROVIDER_REQUEST_FAILED',
  MODEL_CREDENTIALS_UNAVAILABLE: 'MODEL_CREDENTIALS_UNAVAILABLE',
  ORCA_AUTH_REQUIRED: 'ORCA_AUTH_REQUIRED',
  ORCA_MODEL_UNAVAILABLE: 'ORCA_MODEL_UNAVAILABLE',
  ORCA_POINTS_UNAVAILABLE: 'ORCA_POINTS_UNAVAILABLE',
  ORCA_PERMISSION_DENIED: 'ORCA_PERMISSION_DENIED',
  ORCA_REQUEST_FAILED: 'ORCA_REQUEST_FAILED',
  ORCA_FLOW_INVALID: 'ORCA_FLOW_INVALID',
  ORCA_CALLBACK_REQUIRED: 'ORCA_CALLBACK_REQUIRED',
  ORCA_AUTH_FAILED: 'ORCA_AUTH_FAILED',
  ORCA_RATE_LIMITED: 'ORCA_RATE_LIMITED',
  ORCA_REQUEST_CONFLICT: 'ORCA_REQUEST_CONFLICT',
  ORCA_REQUEST_TOO_LARGE: 'ORCA_REQUEST_TOO_LARGE',
  ORCA_INVALID_REQUEST: 'ORCA_INVALID_REQUEST',
  ORCA_CREDENTIALS_UNAVAILABLE: 'ORCA_CREDENTIALS_UNAVAILABLE',
  ORCA_RESPONSE_INCOMPLETE: 'ORCA_RESPONSE_INCOMPLETE',
  MODEL_BINDING_MANAGED_EXTERNALLY: 'MODEL_BINDING_MANAGED_EXTERNALLY',
  AGENT_ACCESS_MODE_MANAGED_EXTERNALLY: 'AGENT_ACCESS_MODE_MANAGED_EXTERNALLY',
  AGENT_CONFIGURATION_MANAGED_EXTERNALLY: 'AGENT_CONFIGURATION_MANAGED_EXTERNALLY',
  AGENT_ID_CONFLICT: 'AGENT_ID_CONFLICT',
  AGENT_IN_USE: 'AGENT_IN_USE',
  AGENT_IS_DEFAULT: 'AGENT_IS_DEFAULT',
  SESSION_BUSY: 'SESSION_BUSY',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  WORKSPACE_BUSY: 'WORKSPACE_BUSY',
  SESSION_ROUTE_CHANGED: 'SESSION_ROUTE_CHANGED',
  SESSION_CHANNEL_MISMATCH: 'SESSION_CHANNEL_MISMATCH',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  CHANNEL_CONFIG_INVALID: 'CHANNEL_CONFIG_INVALID',
  CHANNEL_ROUTE_INVALID: 'CHANNEL_ROUTE_INVALID',
  CHANNEL_ACCOUNT_NOT_FOUND: 'CHANNEL_ACCOUNT_NOT_FOUND',
  CHANNEL_ACCOUNT_BUSY: 'CHANNEL_ACCOUNT_BUSY',
  CHANNEL_ACCOUNT_ID_RETIRED: 'CHANNEL_ACCOUNT_ID_RETIRED',
  CHANNEL_ACCOUNT_IDENTITY_MISMATCH: 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH',
  CHANNEL_ACCOUNT_DISABLED: 'CHANNEL_ACCOUNT_DISABLED',
  CHANNEL_ACCOUNT_REMOVED: 'CHANNEL_ACCOUNT_REMOVED',
  CHANNEL_ACCOUNT_RECONFIGURED: 'CHANNEL_ACCOUNT_RECONFIGURED',
  CHANNEL_ACCESS_REVOKED: 'CHANNEL_ACCESS_REVOKED',
  CHANNEL_CREDENTIALS_UNAVAILABLE: 'CHANNEL_CREDENTIALS_UNAVAILABLE',
  CHANNEL_AUTH_FAILED: 'CHANNEL_AUTH_FAILED',
  CHANNEL_CONNECTION_FAILED: 'CHANNEL_CONNECTION_FAILED',
  CHANNEL_CONNECTION_REPLACED: 'CHANNEL_CONNECTION_REPLACED',
  CHANNEL_MESSAGE_INVALID: 'CHANNEL_MESSAGE_INVALID',
  CHANNEL_EVENT_IGNORED: 'CHANNEL_EVENT_IGNORED',
  CHANNEL_CALLBACK_CACHE_FULL: 'CHANNEL_CALLBACK_CACHE_FULL',
  CHANNEL_INGRESS_FAILED: 'CHANNEL_INGRESS_FAILED',
  CHANNEL_MESSAGE_ID_CONFLICT: 'CHANNEL_MESSAGE_ID_CONFLICT',
  CHANNEL_RUN_CONTROL_FORBIDDEN: 'CHANNEL_RUN_CONTROL_FORBIDDEN',
  CHANNEL_INPUT_EMPTY: 'CHANNEL_INPUT_EMPTY',
  CHANNEL_INPUT_TOO_LARGE: 'CHANNEL_INPUT_TOO_LARGE',
  CHANNEL_QUEUE_FULL: 'CHANNEL_QUEUE_FULL',
  CHANNEL_INGRESS_RECORD_LIMIT: 'CHANNEL_INGRESS_RECORD_LIMIT',
  CHANNEL_MESSAGE_UNSUPPORTED: 'CHANNEL_MESSAGE_UNSUPPORTED',
  CHANNEL_NEW_SESSION_CREATED: 'CHANNEL_NEW_SESSION_CREATED',
  CHANNEL_RUN_STOP_REQUESTED: 'CHANNEL_RUN_STOP_REQUESTED',
  CHANNEL_NO_ACTIVE_RUN: 'CHANNEL_NO_ACTIVE_RUN',
  CHANNEL_REPLY_ACK_TIMEOUT: 'CHANNEL_REPLY_ACK_TIMEOUT',
  CHANNEL_REPLY_REJECTED: 'CHANNEL_REPLY_REJECTED',
  CHANNEL_REPLY_OUTCOME_UNKNOWN: 'CHANNEL_REPLY_OUTCOME_UNKNOWN',
  CHANNEL_DELIVERY_FAILED: 'CHANNEL_DELIVERY_FAILED',
  MCP_SERVER_NOT_FOUND: 'MCP_SERVER_NOT_FOUND',
  MCP_SERVER_CONFLICT: 'MCP_SERVER_CONFLICT',
  MCP_SERVER_IN_USE: 'MCP_SERVER_IN_USE',
  MCP_SERVER_DISABLED: 'MCP_SERVER_DISABLED',
  MCP_CONFIG_INVALID: 'MCP_CONFIG_INVALID',
  MCP_VERSION_CONFLICT: 'MCP_VERSION_CONFLICT',
  MCP_CONNECTION_FAILED: 'MCP_CONNECTION_FAILED',
  MCP_INITIALIZE_FAILED: 'MCP_INITIALIZE_FAILED',
  MCP_DISCOVERY_FAILED: 'MCP_DISCOVERY_FAILED',
  MCP_CATALOG_LIMIT_EXCEEDED: 'MCP_CATALOG_LIMIT_EXCEEDED',
  MCP_TOOL_CATALOG_STALE: 'MCP_TOOL_CATALOG_STALE',
  MCP_TOOL_NOT_FOUND: 'MCP_TOOL_NOT_FOUND',
  MCP_TOOL_CHANGED: 'MCP_TOOL_CHANGED',
  MCP_SERVER_UNAVAILABLE: 'MCP_SERVER_UNAVAILABLE',
  MCP_PROTOCOL_ERROR: 'MCP_PROTOCOL_ERROR',
  MCP_TIMEOUT: 'MCP_TIMEOUT',
  MCP_RESULT_UNSUPPORTED: 'MCP_RESULT_UNSUPPORTED',
  MCP_RESULT_DELIVERY_FAILED: 'MCP_RESULT_DELIVERY_FAILED',
  MCP_CREDENTIALS_UNAVAILABLE: 'MCP_CREDENTIALS_UNAVAILABLE',
  MCP_AUTH_REQUIRED: 'MCP_AUTH_REQUIRED',
  MCP_OAUTH_FAILED: 'MCP_OAUTH_FAILED',
  MCP_OAUTH_FLOW_NOT_FOUND: 'MCP_OAUTH_FLOW_NOT_FOUND',
  MCP_OAUTH_FLOW_CONFLICT: 'MCP_OAUTH_FLOW_CONFLICT',
  MCP_OAUTH_CALLBACK_INVALID: 'MCP_OAUTH_CALLBACK_INVALID',
  SKILL_NOT_FOUND: 'SKILL_NOT_FOUND',
  SKILL_INVALID: 'SKILL_INVALID',
  SKILL_NAME_CONFLICT: 'SKILL_NAME_CONFLICT',
  SKILL_SOURCE_UNAVAILABLE: 'SKILL_SOURCE_UNAVAILABLE',
  SKILL_SOURCE_CHANGED: 'SKILL_SOURCE_CHANGED',
  SKILL_CATALOG_TOO_LARGE: 'SKILL_CATALOG_TOO_LARGE',
  SKILL_STAGE_NOT_FOUND: 'SKILL_STAGE_NOT_FOUND',
  SKILL_DOWNLOAD_FAILED: 'SKILL_DOWNLOAD_FAILED',
  SKILL_ARCHIVE_INVALID: 'SKILL_ARCHIVE_INVALID',
  SKILL_READ_ONLY: 'SKILL_READ_ONLY',
  MEMORY_NOT_FOUND: 'MEMORY_NOT_FOUND',
  MEMORY_VERSION_CONFLICT: 'MEMORY_VERSION_CONFLICT',
  MEMORY_CAPACITY_EXCEEDED: 'MEMORY_CAPACITY_EXCEEDED',
  MEMORY_DISABLED: 'MEMORY_DISABLED',
  MEMORY_UNAVAILABLE: 'MEMORY_UNAVAILABLE',
  CONTEXT_DOCUMENT_INVALID: 'CONTEXT_DOCUMENT_INVALID',
  CONTEXT_DOCUMENT_UNAVAILABLE: 'CONTEXT_DOCUMENT_UNAVAILABLE',
  RUN_DEPENDENCY_CHANGED: 'RUN_DEPENDENCY_CHANGED',
  VAULT_UNAVAILABLE: 'VAULT_UNAVAILABLE',
  VAULT_LOCKED: 'VAULT_LOCKED',
  VAULT_UNLOCK_FAILED: 'VAULT_UNLOCK_FAILED',
  VAULT_ALREADY_INITIALIZED: 'VAULT_ALREADY_INITIALIZED',
  VAULT_NOT_INITIALIZED: 'VAULT_NOT_INITIALIZED',
  VAULT_ITEM_NOT_FOUND: 'VAULT_ITEM_NOT_FOUND',
  VAULT_SECRET_INPUT_REQUIRED: 'VAULT_SECRET_INPUT_REQUIRED',
  VAULT_NAME_CONFLICT: 'VAULT_NAME_CONFLICT',
  BACKUP_BUSY: 'BACKUP_BUSY',
  BACKUP_PASSPHRASE_REQUIRED: 'BACKUP_PASSPHRASE_REQUIRED',
  BACKUP_PASSPHRASE_INVALID: 'BACKUP_PASSPHRASE_INVALID',
  BACKUP_ARCHIVE_INVALID: 'BACKUP_ARCHIVE_INVALID',
  BACKUP_VERSION_INCOMPATIBLE: 'BACKUP_VERSION_INCOMPATIBLE',
  BACKUP_SESSION_NOT_FOUND: 'BACKUP_SESSION_NOT_FOUND',
  BACKUP_FAILED: 'BACKUP_FAILED',
  RESOURCE_VERSION_CONFLICT: 'RESOURCE_VERSION_CONFLICT',
  PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED',
  FILE_ALREADY_EXISTS: 'FILE_ALREADY_EXISTS',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_NOT_TEXT: 'FILE_NOT_TEXT',
  DIRECTORY_NOT_EMPTY: 'DIRECTORY_NOT_EMPTY',
  UPLOAD_TOO_LARGE: 'UPLOAD_TOO_LARGE',
  UPLOAD_BUSY: 'UPLOAD_BUSY',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  USER_DISABLED: 'USER_DISABLED',
  AUTH_RATE_LIMITED: 'AUTH_RATE_LIMITED',
  AUTH_ALREADY_INITIALIZED: 'AUTH_ALREADY_INITIALIZED',
  AUTH_NOT_INITIALIZED: 'AUTH_NOT_INITIALIZED',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_ID_CONFLICT: 'USER_ID_CONFLICT',
  USERNAME_CONFLICT: 'USERNAME_CONFLICT',
  ROLE_NOT_FOUND: 'ROLE_NOT_FOUND',
  ROLE_NAME_CONFLICT: 'ROLE_NAME_CONFLICT',
  ROLE_ADMIN_PROTECTED: 'ROLE_ADMIN_PROTECTED',
  ROLE_IN_USE: 'ROLE_IN_USE',
  LAST_ADMIN_PROTECTED: 'LAST_ADMIN_PROTECTED',
  PASSWORD_POLICY_VIOLATION: 'PASSWORD_POLICY_VIOLATION',
  BROWSER_NOT_AVAILABLE: 'BROWSER_NOT_AVAILABLE',
  BROWSER_NOT_RUNNING: 'BROWSER_NOT_RUNNING',
  BROWSER_BUSY: 'BROWSER_BUSY',
  BROWSER_TAKEOVER_REQUIRED: 'BROWSER_TAKEOVER_REQUIRED',
  BROWSER_STREAM_TICKET_INVALID: 'BROWSER_STREAM_TICKET_INVALID',
  BROWSER_PAGE_CHANGED: 'BROWSER_PAGE_CHANGED',
  BROWSER_PROCESS_FAILED: 'BROWSER_PROCESS_FAILED',
  BROWSER_STREAM_LIMIT: 'BROWSER_STREAM_LIMIT',
  BROWSER_INSTALL_FAILED: 'BROWSER_INSTALL_FAILED',
  TERMINAL_TICKET_INVALID: 'TERMINAL_TICKET_INVALID',
  TERMINAL_LIMIT: 'TERMINAL_LIMIT',
  TERMINAL_SESSION_ENDED: 'TERMINAL_SESSION_ENDED',
  STREAM_TICKET_INVALID: 'STREAM_TICKET_INVALID',
  STREAM_LIMIT: 'STREAM_LIMIT',
  AUTOMATION_NOT_FOUND: 'AUTOMATION_NOT_FOUND',
  AUTOMATION_LOG_NOT_FOUND: 'AUTOMATION_LOG_NOT_FOUND',
  AUTOMATION_SCHEDULE_INVALID: 'AUTOMATION_SCHEDULE_INVALID',
  AUTOMATION_TIMEZONE_INVALID: 'AUTOMATION_TIMEZONE_INVALID',
  AUTOMATION_ONE_SHOT_IN_PAST: 'AUTOMATION_ONE_SHOT_IN_PAST',
  AUTOMATION_DST_NONEXISTENT: 'AUTOMATION_DST_NONEXISTENT',
  AUTOMATION_STATE_CONFLICT: 'AUTOMATION_STATE_CONFLICT',
  AUTOMATION_BUSY: 'AUTOMATION_BUSY',
  AUTOMATION_TARGET_LOCKED: 'AUTOMATION_TARGET_LOCKED',
  AUTOMATION_SESSION_UNAVAILABLE: 'AUTOMATION_SESSION_UNAVAILABLE',
  AUTOMATION_FORBIDDEN: 'AUTOMATION_FORBIDDEN',
  AUTOMATION_REAL_USER_REQUIRED: 'AUTOMATION_REAL_USER_REQUIRED',
  AUTOMATION_OPTIMIZE_BUSY: 'AUTOMATION_OPTIMIZE_BUSY',
  AUTOMATION_OPTIMIZE_TIMEOUT: 'AUTOMATION_OPTIMIZE_TIMEOUT',
  AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED: 'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED',
  SANDBOX_PLATFORM_UNSUPPORTED: 'SANDBOX_PLATFORM_UNSUPPORTED',
  SANDBOX_UNAVAILABLE: 'SANDBOX_UNAVAILABLE',
  SANDBOX_EXECUTION_MODE_MISMATCH: 'SANDBOX_EXECUTION_MODE_MISMATCH',
  SANDBOX_AGENT_BUSY: 'SANDBOX_AGENT_BUSY',
  SANDBOX_CAPACITY_EXCEEDED: 'SANDBOX_CAPACITY_EXCEEDED',
  SANDBOX_QUOTA_EXCEEDED: 'SANDBOX_QUOTA_EXCEEDED',
  SANDBOX_FILE_DELIVERY_FAILED: 'SANDBOX_FILE_DELIVERY_FAILED',
} as const

export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[keyof typeof GATEWAY_ERROR_CODES]

export type { HistorySearchInput, HistoryGetInput, HistorySearchResult, HistoryFragment, RecallSearchInput, RecallGetInput, RecallSearchResult, MemoryExplainInput, MemoryExplanation } from '../domain/history.js'
export type { CreateCurationInput, ApplyCurationInput, CurationJobSummary, CurationPreview, CurationControlSummary } from '../domain/memory-curation.js'

export type { MemoryFragment } from '../domain/memory.js'

export type { MemoryRecallAudit } from '../domain/history.js'

export type { TelemetryAttributes, TelemetryContext, TelemetryEvent, TelemetryLink, TelemetryResource, TelemetryScope, TelemetrySpan, TelemetryTrace, TelemetryQuery, TelemetryTracePage, TelemetrySpanPage, TelemetryEventPage, TelemetryStatus, SessionPerformance } from '../domain/trace.js'

/** 普通 Run 事件的 JSON 分页，与 SSE 共用原始序号和持久结果；不用于业务重放。 */
export interface RunEventPage {
  events: readonly RunEvent[]
  tools: readonly ToolInvocationRecord[]
  nextCursor: number
  done: boolean
}
