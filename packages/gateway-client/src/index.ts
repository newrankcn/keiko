import { RUN_EVENT_TYPES } from '@keiko/protocol/domain'
import type {
  AccessMode,
  ContentReference,
  CommandSpan,
  Approval,
  ApprovalDecision,
  ChatAttachmentUploadLimits,
  CreateProjectInput,
  CreateProjectWorktreeInput,
  GitWorktree,
  ProjectWorktrees,
  RemoveProjectWorktreeInput,
  WorktreeRemovalPreview,
  UpdateSessionInput,
  UpdateProjectInput,
  Project,
  McpToolDescriptor,
  Run,
  RunEvent,
  RunHandle,
  RunQuestion,
  ResolveQuestionInput,
  SandboxCapabilitySummary,
  Session,
  SessionPlanDocument,
  SessionPlanSummary,
  SessionTaskGroup,
  SessionTaskGroupPage,
  SessionKey,
  SkillDiagnostic,
  VaultApprovalInput,
  VaultPasswordChangeInput,
  VaultPasswordInput,
  VaultView,
} from '@keiko/protocol/domain'
import type {
  GatewayErrorData,
  AgentDeletionPreview, DeleteAgentInput, DeleteAgentResponse, JobSummary, JobListInput,
  SystemSettings,
  UpdateSystemSettingsInput,
  GatewayAccessView,
  UpdateGatewayAccessInput,
  KeikoUpdateCheckResult,
  KeikoUpdateStatus,
  ApplyKeikoUpdateInput,
  GatewayRestartInput,
  GatewayRestartOperation,
  GatewayRestartStatus,
  BackupExportInput,
  BackupStatusResponse,
  BackupUploadInitResponse,
  BackupUploadChunkResponse,
  BackupRestoreInspectInput,
  BackupRestoreInspection,
  BackupRestoreApplyInput,
  AgentListResponse,
  AgentSummary,
  AgentConfigurationView,
  AgentInstructionsDocument,
  UpdateAgentInstructionsInput,
  CreateAgentInput,
  UpdateAgentConfigurationInput,
  ChannelAccountListResponse,
  ChannelAccountSummary,
  WecomChannelConfiguration,
  UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput,
  UpdateWecomChannelCredentialResult,
  CreateModelConfigInput,
  CreateModelProviderInput,
  CreateMcpServerInput,
  CreateSessionOptions,
  StartRunRequest,
  ImplementSessionPlanRequest,
  ImplementSessionPlanResponse,
  EditRunRequest,
  DiscoveredModel,
  GatewayStatusResponse,
  GitStatus,
  GitStatusBatchResult,
  GitChanges,
  GitChangesBatchResult,
  BatchGitDirectoriesInput,
  GitDirectoryInput,
  GitFileDiffInput,
  GitFileDiff,
  CreateGitCommitInput,
  GitCommitResult,
  PushGitBranchInput,
  GitPushResult,
  GenerateGitCommitMessageInput,
  GitCommitMessageResult,
  FileMentionList,
  ListSystemDirectoriesInput,
  SystemDirectoryList,
  CreateSystemDirectoryInput,
  CreateSystemDirectoryResult,
  DirectoryAccessContext,
  FilePreview,
  ListDirectoryInput,
  DirectoryListing,
  FileSearchInput,
  FileSearchResult,
  ReadFileInput,
  FileDocument,
  FileWriteInput,
  FileWriteResult,
  FileUploadInput,
  FileUploadResult,
  CreateDirectoryInput,
  FileEntry,
  RenameFileEntryInput,
  RenameFileEntryResult,
  DeleteFileEntryInput,
  DeleteFileEntryResult,
  ModelConfigView,
  ModelProviderView,
  OrcaStatus,
  OrcaFlowStart,
  OrcaFlowView,
  OrcaFlowAction,
  OrcaModelOption,
  McpOAuthFlowView,
  McpServerView,
  StartMcpOAuthResult,
  CompleteMcpOAuthInput,
  CompleteMcpOAuthResult,
  DisconnectMcpOAuthResult,
  ReloadMcpServersResult,
  UpdateMcpServerInput,
  UpdateModelConfigInput,
  UpdateModelProviderInput,
  SkillListResponse,
  GlobalSkillListResponse,
  AgentLocalSkillListResponse,
  SkillDetailResponse,
  SkillInstallTarget,
  SkillInstallStageResponse,
  SkillInstallCommitInput,
  SkillInstallCommitResponse,
  SkillUploadInitResponse,
  SkillSource,
  SessionRouteResponse,
  SessionListItem,
  SessionSummaryItem,
  SessionMessageView,
  TelemetryTracePage, TelemetrySpanPage, TelemetryEventPage, TelemetryQuery, TelemetryStatus,
  ConversationSnapshotInput,
  ConversationSnapshotResponse,
  SessionDiagnosticPage,
  SessionModelStatisticsResponse,
  MemoryRecallAudit, RecallGetInput, MemoryFragment, HistorySearchInput, HistoryGetInput, HistorySearchResult, HistoryFragment, RecallSearchInput, RecallSearchResult, MemoryExplainInput, MemoryExplanation, CreateCurationInput, ApplyCurationInput, CurationJobSummary, CurationPreview, CurationControlSummary,
  MemoryInfo,
  MemoryDocument,
  MemoryDocumentSummary,
  MemoryMutationResult,
  WriteMemoryDocumentInput,
  AuthModeResponse,
  AuthPrincipalView,
  BootstrapAdminInput,
  ChangeMyPasswordInput,
  ChangeMyPasswordResponse,
  CreateRoleInput,
  CreateUserInput,
  LoginInput,
  LoginResponse,
  LogoutInput,
  RenewSessionResponse,
  PermissionCatalogResponse,
  ResetUserPasswordInput,
  RoleView,
  UpdateRoleInput,
  UpdateUserInput,
  UserView,
  AutomationView,
  AutomationLogView,
  AutomationListResponse,
  AutomationLogListResponse,
  CreateAutomationInput,
  UpdateAutomationInput,
  EnableAutomationInput,
  ListAutomationsQuery,
  PreviewAutomationScheduleInput,
  PreviewAutomationScheduleResponse,
  OptimizeAutomationDraftInput,
  OptimizeAutomationDraftResponse,
  RunAutomationNowResponse,
  DeleteAutomationResponse,
} from '@keiko/protocol/gateway'
import type { SessionInputSnapshot, WebReplyTarget } from '@keiko/protocol/domain'
import type { EditSessionInputRequest, SessionInputResponse, SteerSessionInputRequest, SubmitWebSessionInput } from '@keiko/protocol/gateway'
import type { ExtensionClientCallRequest, ExtensionClientCallResponse, ExtensionClientCatalog, ExtensionInstallPreview, ExtensionInstallRequest, ExtensionListResponse, ExtensionRemoveRequest, ExtensionSettingsPatch, ExtensionSettingsPatchResponse, ExtensionHostOperation, ExtensionHostRestartRequest, ExtensionHostOperationResponse, ExtensionHostStatus } from '@keiko/protocol/extension/host'
import { GATEWAY_ERROR_CODES, GATEWAY_PROTOCOL_VERSION, SKILL_UPLOAD_LIMITS, getGatewayHttpErrorName, isGatewayResponse } from '@keiko/protocol/gateway'
import type { BrowserOpenInput, BrowserReleaseInput, BrowserStateView, BrowserStreamInput, BrowserStreamTicket, BrowserStreamTicketInput, BrowserTakeoverInput, BrowserTakeoverResult, InstallManagedBrowserInput, UpdateBrowserSelectionInput } from '@keiko/protocol/gateway'
import {
  connectBrowserFrames,
  type BrowserFrameConnection, type BrowserFrameOptions,
} from './browser-stream.js'
import type { EventStreamTicket, TerminalSessionAccess, TerminalTicket, TerminalTicketInput } from '@keiko/protocol/gateway'
import { isTerminalTicket, openTerminalStream, type TerminalConnection, type TerminalStreamEvent } from './terminal-stream.js'
export type { TerminalConnection, TerminalStreamEvent } from './terminal-stream.js'
export { parseBrowserVideoFrame } from './browser-stream.js'
export type { BrowserFrameConnection, BrowserFrameOptions, BrowserVideoFrame } from './browser-stream.js'
export {
  EventStreamChannelError,
  EventStreamClient,
  defaultEventStreamBackoffMs,
  type AutomationsSubscriptionHandlers,
  type BrowserStatusSubscriptionHandlers,
  type EventStreamClientOptions,
  type NotificationsSubscriptionHandlers,
  type SessionEventsSubscriptionOptions,
  type SessionOverviewSubscriptionHandlers,
} from './event-stream.js'
import {
  EventStreamClient,
  type AutomationsSubscriptionHandlers,
  type BrowserStatusSubscriptionHandlers,
  type NotificationsSubscriptionHandlers,
  type SessionEventsSubscriptionOptions,
  type SessionOverviewSubscriptionHandlers,
} from './event-stream.js'

/** Gateway HTTP 端点和客户端身份。 */
export interface GatewayEndpoint {
  /** Gateway 基础 URL，例如 `http://127.0.0.1:16369`。 */
  baseUrl: string
  /** 期望使用的协议版本；仅用于宿主发现和兼容性提示。 */
  protocolVersion?: number
  /** Gateway Bearer Token；不放入 URL。 */
  token?: string
  /** 可选凭据提供器；适用于 Desktop 宿主的 OS 凭据存储。 */
  credentialProvider?: CredentialProvider
  /** `X-Keiko-Client` 客户端标识。 */
  clientId?: 'web' | 'adapter' | 'test'
}

/**
 * Gateway 凭据读取边界。
 * 实现可以来自 OS credential store、测试内存存储或宿主注入环境；客户端不持久化 Token。
 */
export interface CredentialProvider {
  /** 读取当前 Gateway Token；缺失时返回 undefined。 */
  getGatewayToken(): string | undefined | Promise<string | undefined>
}

/** HTTP 和 SSE 共同校验浏览器快照。缺失或非 Selkies 后端时拒绝连接，避免协议错配。 */
function requireBrowserState(state: BrowserStateView): BrowserStateView {
  if (!state || state.videoBackend !== 'selkies' ||
      !state.install || (state.environment !== null && !Array.isArray(state.environment?.videoCodecs)) ||
      (state.status === 'running' && !state.environment?.selkies?.maxBitrateKbps)) {
    throw new GatewayConnectionError('托管浏览器协议不匹配，请同步更新 Gateway 和工作台。', 'GATEWAY_PROTOCOL_MISMATCH')
  }
  return state
}

/** Gateway 连接或稳定 HTTP 错误。 */
export class GatewayConnectionError extends Error {
  readonly code: string
  readonly status?: number
  readonly unavailableAttachmentIds?: readonly string[]
  readonly diagnostics?: readonly SkillDiagnostic[]
  /** HTTP 响应中的固定数字业务码；网络或本地凭据错误没有该值。 */
  readonly responseCode?: number
  /** 配置修订冲突时由服务端返回，调用方须重新读取并合并。 */
  readonly settingsRevision?: string
  /** 乐观锁冲突时服务端返回的最新资源修订令牌。 */
  readonly currentRevision?: string
  readonly job?: JobSummary
  readonly extensionError?: import('@keiko/protocol/extension').KeikoErrorDetails
  /** 与 Gateway 文件日志一致的请求标识；网络失败时可能不存在。 */
  readonly requestId?: string
  /** 服务端已建立的宿主操作标识，与业务调用的幂等键无关。 */
  readonly operationId?: string

  constructor(
    message: string,
    code = 'GATEWAY_CONNECTION_FAILED',
    status?: number,
    diagnostics?: readonly SkillDiagnostic[],
    responseCode?: number,
    settingsRevision?: string,
    job?: JobSummary,
    extensionError?: import('@keiko/protocol/extension').KeikoErrorDetails,
    requestId?: string,
    operationId?: string,
    currentRevision?: string,
    unavailableAttachmentIds?: readonly string[],
  ) {
    super(message)
    this.name = 'GatewayConnectionError'
    this.code = code
    this.status = status
    this.diagnostics = diagnostics
    this.responseCode = responseCode
    this.settingsRevision = settingsRevision
    this.currentRevision = currentRevision
    this.unavailableAttachmentIds = unavailableAttachmentIds
    this.job = job
    this.extensionError = extensionError
    this.requestId = requestId
    this.operationId = operationId
  }
}

export interface RunEventStreamOptions {
  /** 从该序号之后开始续读。 */
  after?: number
  /** 取消读取的信号。 */
  signal?: AbortSignal
  /** 收到按序去重后的事件回调。 */
  onEvent: (event: RunEvent) => void
}

/** 服务端计算的 Session 入口能力；不属于可变 Session 实体。 */
/**
 * Gateway HTTP/SSE 客户端。
 * 该类只封装协议，不依赖 Gateway 宿主、SQLite、Pi Runtime 或具体工具实现。
 */
export class KeikoGatewayClient {
  /** 扩展管理请求固定到此客户端的 Gateway，不在调用时重新绑定页面连接。 */
  listExtensions(signal?: AbortSignal): Promise<ExtensionListResponse> { return this.request('/v1/extensions', { signal }) }
  extensionCatalog(signal?: AbortSignal): Promise<ExtensionClientCatalog> { return this.request('/v1/extensions/client-catalog', { signal }) }
  installExtension(input: ExtensionInstallRequest): Promise<ExtensionInstallPreview> {
    const { expectedRevision, ...body } = input
    return this.request('/v1/extensions/install', {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }
  /** 通过 POST + If-Match 保存期望设置及可选只写输入；正文不进入普通配置，Host 变更须重启扩展生效。 */
  patchExtension(id: string, input: ExtensionSettingsPatch): Promise<ExtensionSettingsPatchResponse> {
    const { expectedRevision, ...body } = input
    return this.request(`/v1/extensions/${encodeURIComponent(id)}/settings`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }
  /** 宿主状态给出当前最新配置的目标指纹，重启操作不自动重试。 */
  extensionHost(signal?: AbortSignal): Promise<ExtensionHostStatus> { return this.request('/v1/extension-host', { signal }) }
  restartExtensionHost(input: ExtensionHostRestartRequest): Promise<ExtensionHostOperationResponse> {
    const { expectedRevision, ...body } = input
    return this.request('/v1/extension-host/restart', {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }
  extensionHostOperation(operationId: string): Promise<ExtensionHostOperation> { return this.request(`/v1/extension-host/operations/${encodeURIComponent(operationId)}`) }
  removeExtension(id: string, input: ExtensionRemoveRequest): Promise<void> {
    return this.request(`/v1/extensions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(input.expectedRevision),
    })
  }
  /** 显式调用扩展命令，不自动重试；signal 取消 fetch，不承诺外部写入回滚。 */
  callExtension(id: string, localId: string, input: ExtensionClientCallRequest, signal?: AbortSignal): Promise<ExtensionClientCallResponse> {
    return this.request(`/v1/extensions/${encodeURIComponent(id)}/commands/${encodeURIComponent(localId)}`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  private readonly endpoint: GatewayEndpoint
  private eventStream: EventStreamClient | null = null

  constructor(endpoint: GatewayEndpoint) {
    this.endpoint = {
      ...endpoint,
      baseUrl: endpoint.baseUrl.replace(/\/$/, ''),
      clientId: endpoint.clientId ?? 'web',
      protocolVersion: endpoint.protocolVersion ?? GATEWAY_PROTOCOL_VERSION,
    }
  }

  private getEventStream(): EventStreamClient {
    if (!this.eventStream) {
      this.eventStream = new EventStreamClient({
        getEndpoint: () => {
          const page = (globalThis as { location?: { href: string } }).location
          return new URL(this.endpoint.baseUrl + '/v1/streams/events', page?.href)
        },
        issueTicket: (signal) => this.issueEventStreamTicket(signal),
        validateBrowserState: requireBrowserState,
      })
    }
    return this.eventStream
  }

  /** 为控制面多路复用事件流申请一次性短票据（普通 HTTP POST，不进入 /v1/streams/ 前缀）。 */
  issueEventStreamTicket(signal?: AbortSignal): Promise<EventStreamTicket> {
    return this.request<EventStreamTicket>('/v1/events/tickets', {
      method: 'POST', signal, cache: 'no-store', redirect: 'error',
    })
  }

  /** 通过控制面单条 WebSocket 订阅全局会话概览（新建、改名、删会话与忙闲态）。 */
  subscribeSessionOverview(handlers: SessionOverviewSubscriptionHandlers): () => void {
    return this.getEventStream().subscribeOverview(handlers)
  }

  /** 通过控制面单条 WebSocket 订阅单个会话的 Run 事件、输入队列与会话状态。 */
  subscribeSessionEvents(sessionId: string, options: SessionEventsSubscriptionOptions): () => void {
    return this.getEventStream().subscribeSession(sessionId, options)
  }

  /** 通过控制面单条 WebSocket 订阅托管浏览器运行状态。 */
  subscribeBrowserStatus(handlers: BrowserStatusSubscriptionHandlers): () => void {
    return this.getEventStream().subscribeBrowserStatus(handlers)
  }

  /** 通过控制面单条 WebSocket 订阅实时消息通知与待处理提醒状态。 */
  subscribeNotifications(handlers: NotificationsSubscriptionHandlers): () => void {
    return this.getEventStream().subscribeNotifications(handlers)
  }

  /** 通过控制面单条 WebSocket 订阅自动化规则与执行日志变更唤醒事件。 */
  subscribeAutomations(handlers: AutomationsSubscriptionHandlers): () => void {
    return this.getEventStream().subscribeAutomations(handlers)
  }

  /** 显式断开当前控制面 WebSocket 并取消重连（用于登出或切换实例）。 */
  disconnectEventStream(): void {
    this.eventStream?.disconnect()
  }

  /** 凭据轮换后主动以最新凭据重建控制面 WebSocket。 */
  reconnectEventStream(): void {
    this.eventStream?.reconnect()
  }

  async health(): Promise<{ status: string; service: string; ready: boolean }> {
    return this.request('/health', { auth: false })
  }

  /** 为当前管理员申请首次附着或恢复的单次票据。调用方须在握手前保留同页恢复凭据。 */
  async issueTerminalTicket(input: TerminalTicketInput, signal?: AbortSignal): Promise<TerminalTicket> {
    const ticket = await this.request<TerminalTicket>('/v1/terminal/tickets', {
      method: 'POST', body: JSON.stringify(input), signal, cache: 'no-store', redirect: 'error',
    })
    if (!isTerminalTicket(ticket) || 'terminalId' in input &&
        (ticket.terminalId !== input.terminalId || ticket.resumeToken !== input.resumeToken)) {
      throw new GatewayConnectionError('终端协议不匹配，请同步更新 Gateway 和工作台', 'GATEWAY_PROTOCOL_MISMATCH')
    }
    return ticket
  }

  /** 用已签发的票据附着一次。取消连接时由 Gateway 保留原终端。 */
  connectTerminal(ticket: TerminalTicket, onEvent: (event: TerminalStreamEvent) => void, signal?: AbortSignal): TerminalConnection {
    const page = (globalThis as { location?: { href: string } }).location
    const endpoint = new URL(this.endpoint.baseUrl + '/v1/streams/terminal', page?.href)
    if (!isTerminalTicket(ticket)) throw new GatewayConnectionError('终端连接票据无效', 'TERMINAL_TICKET_INVALID')
    return openTerminalStream(endpoint, ticket, onEvent, signal)
  }

  /** 显式结束同页终端。关闭页面时也尽力交付，服务端保留期限负责失联后的回收。 */
  async closeTerminal({ terminalId, resumeToken }: TerminalSessionAccess): Promise<void> {
    await this.request('/v1/terminal/close', {
      method: 'POST', body: JSON.stringify({ terminalId, resumeToken }), cache: 'no-store', redirect: 'error', keepalive: true,
    })
  }

  private async browserStateRequest(path: string, init: RequestInit): Promise<BrowserStateView> {
    return requireBrowserState(await this.request<BrowserStateView>(path, init))
  }

  /** 读取共享页面和进程状态。首次探测由调用方按需触发。 */
  getManagedBrowser(signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/status', { signal, cache: 'no-store' })
  }

  /** 重读 Gateway 宿主的浏览器环境，返回可启动性诊断。 */
  detectManagedBrowser(signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/detect', { method: 'POST', signal })
  }

  /** 在线保存默认浏览器选择，仅在未运行态生效。 */
  updateManagedBrowserSelection(input: UpdateBrowserSelectionInput, signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/selection', { method: 'PUT', body: JSON.stringify(input), signal })
  }

  /** 按指定或默认下载源在线安装内置托管浏览器，安装进度通过状态 SSE 持续推送。 */
  installManagedBrowser(input: InstallManagedBrowserInput = {}, signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/install', { method: 'POST', body: JSON.stringify(input), signal })
  }

  /** 取消正在进行的内置托管浏览器安装任务。 */
  cancelManagedBrowserInstall(signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/install/cancel', { method: 'POST', signal })
  }

  /** 卸载已安装的内置托管浏览器，保留持久化 Profile 登录态。 */
  uninstallManagedBrowser(signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/install', { method: 'DELETE', signal })
  }

  /** 启动本实例的共享浏览器，调用者须持有观看与操作权限；可选传入初始视口尺寸。 */
  openManagedBrowser(input: BrowserOpenInput = {}, signal?: AbortSignal): Promise<BrowserStateView> {
    const body = input.viewport ? JSON.stringify({ viewport: input.viewport }) : undefined
    return this.browserStateRequest('/v1/browser/open', { method: 'POST', ...(body ? { body } : {}), signal })
  }

  /** 关闭本实例的共享浏览器及画面连接。 */
  stopManagedBrowser(signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/stop', { method: 'POST', signal })
  }

  /** 为当前 Web 页面申请写租约，显式 force 才允许替换已有持有者。 */
  takeOverManagedBrowser(input: BrowserTakeoverInput, signal?: AbortSignal): Promise<BrowserTakeoverResult> {
    return this.request('/v1/browser/takeover', { method: 'POST', body: JSON.stringify(input), signal })
  }

  /** 仅释放当前页面绑定的指定租约代际。 */
  releaseManagedBrowser(input: BrowserReleaseInput, signal?: AbortSignal): Promise<BrowserStateView> {
    return this.browserStateRequest('/v1/browser/release', { method: 'POST', body: JSON.stringify(input), signal })
  }

  /** 用当前 Bearer 获取新票据并打开画面连接，已消费的票据不会重试或写入 URL。 */
  async connectManagedBrowser(input: BrowserStreamInput, options: BrowserFrameOptions, signal?: AbortSignal): Promise<BrowserFrameConnection> {
    const page = (globalThis as { location?: { href: string } }).location
    const endpoint = new URL(this.endpoint.baseUrl + '/v1/streams/browser/media', page?.href)
    const request: BrowserStreamTicketInput = { ...input, purpose: 'stream', codec: input.codec ?? 'h264' }
    const ticket = await this.request<BrowserStreamTicket>('/v1/browser/tickets', {
      method: 'POST', body: JSON.stringify(request), signal, cache: 'no-store', redirect: 'error',
    })
    signal?.throwIfAborted()
    if (ticket.purpose !== 'stream' || ticket.mode !== input.mode || ticket.codec !== 'h264') {
      throw new GatewayConnectionError('浏览器画面模式不匹配或 Gateway 未提供 H.264', 'GATEWAY_PROTOCOL_MISMATCH')
    }
    return connectBrowserFrames(endpoint, ticket, options, signal)
  }

  /** 接收有界的浏览器状态全量快照；调用方控制重新订阅及退出。 */
  async consumeManagedBrowser(onState: (state: BrowserStateView) => void, signal?: AbortSignal): Promise<void> {
    const response = await this.rawRequest('/v1/browser/events', { signal, headers: { Accept: 'text/event-stream' }, cache: 'no-store' })
    if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
      throw new GatewayConnectionError('Invalid managed browser status stream', 'SSE_EMPTY_BODY')
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return
        buffer += decoder.decode(chunk.value, { stream: true })
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          if (end > 2 * 1024 * 1024) throw new GatewayConnectionError('Browser state exceeds limit', 'SSE_INVALID_JSON')
          const event = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const prefix = 'event: state\ndata: '
          if (event.startsWith(prefix)) onState(requireBrowserState(JSON.parse(event.slice(prefix.length)) as BrowserStateView))
        }
        if (buffer.length > 2 * 1024 * 1024) throw new GatewayConnectionError('Browser state exceeds limit', 'SSE_INVALID_JSON')
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  }

  async status(signal?: AbortSignal): Promise<GatewayStatusResponse> {
    const status = await this.request<GatewayStatusResponse>('/v1/gateway/status', { signal, cache: 'no-store' })
    if (
      this.endpoint.protocolVersion !== undefined &&
      status.protocolVersion !== this.endpoint.protocolVersion
    ) {
      throw new GatewayConnectionError(
        `Gateway protocol version ${status.protocolVersion} is incompatible with ${this.endpoint.protocolVersion}`,
        GATEWAY_ERROR_CODES.GATEWAY_PROTOCOL_MISMATCH,
      )
    }
    return status
  }

  /** 读取连接的 Gateway 版本与更新偏好，不访问发布源。 */
  getSystemSettings(signal?: AbortSignal): Promise<SystemSettings> {
    return this.request('/v1/system/settings', { signal })
  }

  /** 重新执行实例级沙盒隔离自检并热刷新服务端状态摘要；需持有 system:manage 权限。 */
  async probeSandboxCapabilities(signal?: AbortSignal): Promise<SandboxCapabilitySummary> {
    return (await this.request<{ sandbox: SandboxCapabilitySummary }>('/v1/system/sandbox/probe', {
      method: 'POST',
      body: JSON.stringify({}),
      signal,
      cache: 'no-store',
    })).sandbox
  }

  /** 查询网络访问的已保存值、当前监听与已生效的对外地址。 */
  getGatewayAccess(signal?: AbortSignal): Promise<GatewayAccessView> {
    return this.request('/v1/system/gateway-access', { signal })
  }

  /** 原子保存对外地址，不改变本次连接；要求当前配置修订。 */
  updateGatewayAccess(input: UpdateGatewayAccessInput, expectedRevision: string): Promise<GatewayAccessView> {
    return this.request('/v1/system/gateway-access', { method: 'PUT', headers: ifMatchHeaders(expectedRevision), body: JSON.stringify(input) })
  }

  /** 读取当前待重启恢复事务与最近一次启动期恢复结果。 */
  getBackupStatus(signal?: AbortSignal): Promise<BackupStatusResponse> {
    return this.request('/v1/system/backups/status', { signal })
  }

  /** 发起在线备份并返回二进制流；省略范围时导出全部数据，兼容原有仅传口令的调用。 */
  exportBackup(input?: BackupExportInput | string, signal?: AbortSignal): Promise<Response> {
    const payload = typeof input === 'string' ? { passphrase: input } : input ?? {}
    return this.rawRequest('/v1/system/backups/export', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    })
  }

  /** 以 ≤ 768 KiB 分片顺序上传加密备份文件；失败或取消时自动清理服务端临时会话。 */
  async uploadBackupArchive(
    file: Blob,
    fileName: string,
    options?: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void },
  ): Promise<BackupUploadInitResponse> {
    const total = file.size
    const session = await this.request<BackupUploadInitResponse>('/v1/system/backups/restore/uploads', {
      method: 'POST',
      body: JSON.stringify({ fileName, totalBytes: total }),
      signal: options?.signal,
    })
    const chunkSize = session.chunkSize
    const totalChunks = session.totalChunks
    let uploaded = 0
    options?.onProgress?.(0, total)
    try {
      for (let index = 0; index < totalChunks; index++) {
        options?.signal?.throwIfAborted()
        const start = index * chunkSize
        const end = Math.min(total, start + chunkSize)
        const slice = file.slice(start, end)
        await this.request<BackupUploadChunkResponse>(
          `/v1/system/backups/restore/uploads/${encodeURIComponent(session.uploadId)}/chunks/${index}`,
          {
            method: 'PUT',
            body: slice,
            signal: options?.signal,
            headers: { 'Content-Type': 'application/octet-stream' },
          },
        )
        uploaded = end
        options?.onProgress?.(uploaded, total)
      }
      return session
    } catch (error) {
      await this.abortBackupUpload(session.uploadId).catch(() => undefined)
      throw error
    }
  }

  /** 取消并清理未完成的备份上传会话。 */
  abortBackupUpload(uploadId: string): Promise<void> {
    return this.request(`/v1/system/backups/restore/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'DELETE',
    })
  }

  /** 使用备份口令解密已上传归档到隔离暂存区并执行底线预检。 */
  inspectBackupRestore(input: BackupRestoreInspectInput, signal?: AbortSignal): Promise<BackupRestoreInspection> {
    return this.request('/v1/system/backups/restore/inspect', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 提交待重启生效的恢复事务；数据将在下次启动持锁后、开库前原子切换。 */
  applyBackupRestore(
    restoreId: string,
    input: BackupRestoreApplyInput,
    idempotencyKey: string,
  ): Promise<BackupStatusResponse> {
    return this.request(`/v1/system/backups/restore/${encodeURIComponent(restoreId)}/apply`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(input),
    })
  }

  /** 撤销已提交但尚未重启生效的待恢复标记。 */
  cancelPendingBackupRestore(): Promise<BackupStatusResponse> {
    return this.request('/v1/system/backups/restore/pending', { method: 'DELETE' })
  }

  /** 即时保存页面选择的更新通道，保留服务端其他偏好；携带 expectedRevision 时通过 If-Match 校验乐观锁。 */
  updateSystemSettings(input: UpdateSystemSettingsInput, signal?: AbortSignal, expectedRevision?: string): Promise<SystemSettings> {
    return this.request('/v1/system/settings', {
      method: 'PUT',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 按已保存通道手动检查新版本，不安装更新；离开页面可取消请求。 */
  checkForUpdates(signal?: AbortSignal): Promise<KeikoUpdateCheckResult> {
    return this.request('/v1/system/updates/check', { method: 'POST', signal })
  }

  /** 获取能否重启及本次确认快照，不启动系统任务。 */
  getRestartStatus(signal?: AbortSignal): Promise<GatewayRestartStatus> {
    return this.request('/v1/system/restart', { signal, cache: 'no-store', redirect: 'error' })
  }

  /** 只查同一操作，提交响应丢失时也不自动重发。 */
  async getRestartOperation(key: string, signal?: AbortSignal): Promise<GatewayRestartOperation | null> {
    return await this.request<GatewayRestartOperation | undefined>(`/v1/system/restart?key=${encodeURIComponent(key)}`,
      { signal, cache: 'no-store', redirect: 'error' }) ?? null
  }

  /** 提交当前服务的单次重启，服务端复核确认时的进程与待恢复备份。 */
  restart(key: string, input: GatewayRestartInput, signal?: AbortSignal): Promise<GatewayRestartOperation> {
    return this.request('/v1/system/restart', { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(input),
      signal, cache: 'no-store', redirect: 'error' })
  }

  /** 查询独立更新执行器及最近结果，Gateway 重启后仍可恢复读取。 */
  getUpdateStatus(signal?: AbortSignal): Promise<KeikoUpdateStatus> {
    return this.request('/v1/system/updates/status', { signal })
  }

  /** 提交一次更新；固定页面已确认的版本，响应未知的重试必须复用同一键与快照。 */
  applyUpdate(idempotencyKey: string, input: ApplyKeikoUpdateInput, signal?: AbortSignal): Promise<KeikoUpdateStatus> {
    return this.request('/v1/system/updates/apply', { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(input), signal })
  }

  /** 查询宿主目录的 Git 状态；可按会话或未提交草稿的权限偏好解析。 */
  getGitStatus(agentId: string, path: string, signal?: AbortSignal, access?: DirectoryAccessContext): Promise<GitStatus> {
    const query = new URLSearchParams({ agentId, path })
    if (access?.sessionId) query.set('sessionId', access.sessionId)
    if (access?.permissionMode != null) query.set('permissionMode', access.permissionMode)
    return this.request(`/v1/system/git-status?${query}`, { signal })
  }

  /** 批量查询多个目录的只读 Git 分支状态；单目录不可访问时返回 unavailable。 */
  getGitStatusBatch(input: BatchGitDirectoriesInput, signal?: AbortSignal): Promise<GitStatusBatchResult> {
    return this.request('/v1/system/git-status/batch', { method: 'POST', body: JSON.stringify(input), signal })
  }

  /** 读取已授权目录的未提交改动摘要；只读，不修改暂存区。 */
  getGitChanges(input: GitDirectoryInput, signal?: AbortSignal): Promise<GitChanges> {
    const query = new URLSearchParams({ agentId: input.agentId, path: input.path })
    if (input.sessionId) query.set('sessionId', input.sessionId)
    if (input.permissionMode != null) query.set('permissionMode', input.permissionMode)
    return this.request(`/v1/system/git-changes?${query}`, { signal })
  }

  /** 批量读取多个已授权目录的未提交改动摘要；单目录失败不影响其余目录返回。 */
  getGitChangesBatch(input: BatchGitDirectoriesInput, signal?: AbortSignal): Promise<GitChangesBatchResult> {
    return this.request('/v1/system/git-changes/batch', { method: 'POST', body: JSON.stringify(input), signal })
  }

  /** 读取单个未提交文件相对 HEAD 的差异；只读，受保护目录内的文件会被拒绝。 */
  getGitFileDiff(input: GitFileDiffInput, signal?: AbortSignal): Promise<GitFileDiff> {
    const query = new URLSearchParams({ agentId: input.agentId, path: input.path, file: input.file })
    if (input.sessionId) query.set('sessionId', input.sessionId)
    if (input.permissionMode != null) query.set('permissionMode', input.permissionMode)
    return this.request(`/v1/system/git-diff?${query}`, { signal })
  }

  /** 在仓库根目录创建一次本地提交；不自动重试，结果未知时由调用方刷新改动核对。 */
  createGitCommit(input: CreateGitCommitInput): Promise<GitCommitResult> {
    return this.request('/v1/system/git-commit', { method: 'POST', body: JSON.stringify(input) })
  }

  /** 推送当前分支到已配置上游或指定的已有远端；不使用 force。 */
  pushGitBranch(input: PushGitBranchInput): Promise<GitPushResult> {
    return this.request('/v1/system/git-push', { method: 'POST', body: JSON.stringify(input) })
  }

  /** 使用会话（或草稿指定）模型生成提交信息；只返回文本，不写入仓库，signal 可取消生成。 */
  async generateGitCommitMessage(input: GenerateGitCommitMessageInput, signal?: AbortSignal): Promise<string> {
    return (await this.request<GitCommitMessageResult>('/v1/system/git-commit-message', {
      method: 'POST', body: JSON.stringify(input), signal,
    })).message
  }

  /** 列出或搜索 Gateway 宿主目录中的文件引用候选；不读取文件正文。 */
  listFileMentions(agentId: string, path: string, query = '', signal?: AbortSignal, access?: DirectoryAccessContext): Promise<FileMentionList> {
    const parameters = new URLSearchParams({ agentId, path, query })
    if (access?.sessionId) parameters.set('sessionId', access.sessionId)
    if (access?.permissionMode != null) parameters.set('permissionMode', access.permissionMode)
    return this.request(`/v1/system/file-mentions?${parameters}`, { signal })
  }

  /** 读取指定 Agent 已授权目录内文件的当前正文；仅用于只读预览，可取消请求。 */
  getFilePreview(agentId: string, directory: string, path: string, signal?: AbortSignal, access?: DirectoryAccessContext): Promise<FilePreview> {
    const parameters = new URLSearchParams({ agentId, directory, path })
    if (access?.sessionId) parameters.set('sessionId', access.sessionId)
    if (access?.permissionMode != null) parameters.set('permissionMode', access.permissionMode)
    return this.request(`/v1/system/file-preview?${parameters}`, { signal })
  }

  /** 懒加载列出单个目录下的直属条目（含目录、文件与只读符号链接占位），支持取消。 */
  listDirectory(input: ListDirectoryInput, signal?: AbortSignal): Promise<DirectoryListing> {
    const parameters = new URLSearchParams({ root: input.root })
    if (input.path) parameters.set('path', input.path)
    return this.request(`/v1/file-manager/tree?${parameters}`, { signal })
  }

  /** 跨多个根目录按文件名与相对路径搜索，支持随时取消。 */
  searchFiles(input: FileSearchInput, signal?: AbortSignal): Promise<FileSearchResult> {
    return this.request('/v1/file-manager/search', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 读取单文件 UTF-8 正文与 SHA-256 修订令牌，供预览与在线编辑使用。 */
  readFile(input: ReadFileInput, signal?: AbortSignal): Promise<FileDocument> {
    const parameters = new URLSearchParams({ root: input.root, path: input.path })
    return this.request(`/v1/file-manager/content?${parameters}`, { signal })
  }

  /**
   * 新建或保存单个文本文件；不自动重试。
   * expectedRevision 为 null 发送 If-None-Match: *（仅新建），非空发送 If-Match 按单文件版本校验。
   */
  writeFile(input: FileWriteInput): Promise<FileWriteResult> {
    const { expectedRevision, ...body } = input
    const headers: Record<string, string> = expectedRevision === null
      ? { 'If-None-Match': '*' }
      : { 'If-Match': `"${expectedRevision}"` }
    return this.request('/v1/file-manager/content', {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    })
  }

  /** 直传单个文件的原始字节；条件头限定仅新建或按上传版本覆盖，调用方负责重试。 */
  uploadFile(input: FileUploadInput, file: Blob, signal?: AbortSignal): Promise<FileUploadResult> {
    const parameters = new URLSearchParams({ root: input.root, path: input.path })
    if (input.directory) parameters.set('directory', input.directory)
    const headers = new Headers({ 'Content-Type': 'application/octet-stream' })
    if (input.expectedRevision === null) headers.set('If-None-Match', '*')
    else headers.set('If-Match', `"${input.expectedRevision}"`)
    return this.request(`/v1/file-manager/uploads?${parameters}`, { method: 'POST', headers, body: file, signal })
  }

  /** 在指定根目录下新建目录（支持嵌套路径，不覆盖已有项）。 */
  createDirectory(input: CreateDirectoryInput): Promise<FileEntry> {
    return this.request('/v1/file-manager/directories', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  /** 在同一根目录内重命名或移动文件/目录；不覆盖已有目标。 */
  renameFileEntry(input: RenameFileEntryInput): Promise<RenameFileEntryResult> {
    return this.request('/v1/file-manager/rename', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  /** 删除文件或目录；非空目录须显式传 recursive: true，已打开文件可附带 If-Match。 */
  deleteFileEntry(input: DeleteFileEntryInput): Promise<DeleteFileEntryResult> {
    const parameters = new URLSearchParams({ root: input.root, path: input.path })
    if (input.recursive) parameters.set('recursive', 'true')
    return this.request(`/v1/file-manager/entry?${parameters}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(input.expectedRevision),
    })
  }

  /** 列出会话专属计划；读取不依赖项目目录，可取消页面请求。 */
  async listSessionPlans(sessionId: string, signal?: AbortSignal): Promise<SessionPlanSummary[]> {
    return (await this.request<{ plans: SessionPlanSummary[] }>(`/v1/sessions/${encodeURIComponent(sessionId)}/plans`, { signal })).plans
  }

  /** 直接实施固定修订；不得降级为聊天消息，结果未知时显式复用原幂等键。 */
  async implementSessionPlan(sessionId: string, planId: string, input: ImplementSessionPlanRequest,
    idempotencyKey: string, signal?: AbortSignal): Promise<ImplementSessionPlanResponse> {
    return this.request<ImplementSessionPlanResponse>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/plans/${encodeURIComponent(planId)}/implement`,
      { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(input), signal },
    )
  }

  /** 读取计划当前正文；ID 必须归属指定会话。 */
  async getSessionPlan(sessionId: string, planId: string, signal?: AbortSignal): Promise<SessionPlanDocument> {
    return (await this.request<{ plan: SessionPlanDocument }>(`/v1/sessions/${encodeURIComponent(sessionId)}/plans/${encodeURIComponent(planId)}`, { signal })).plan
  }

  /** 下载原始 Markdown；Token 仅放在请求头，不附加到文档链接。 */
  async downloadSessionPlan(sessionId: string, planId: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.rawRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/plans/${encodeURIComponent(planId)}/download`, { signal })
    return response.blob()
  }

  /** 查询可归组会话的项目；项目资料不暴露版本字段。 */
  async listProjects(agentId?: string): Promise<Project[]> {
    const query = agentId ? `?${new URLSearchParams({ agentId })}` : ''
    return (await this.request<{ projects: Project[] }>(`/v1/projects${query}`)).projects
  }

  /** 查询项目的 Git 工作树；读取不创建目录，可随页面退出取消。 */
  listProjectWorktrees(projectId: string, signal?: AbortSignal): Promise<ProjectWorktrees> {
    return this.request(`/v1/projects/${encodeURIComponent(projectId)}/worktrees`, { signal })
  }

  /** 显式创建新分支及工作树；失败后由调用方刷新列表，不自动重试。 */
  async createProjectWorktree(projectId: string, input: CreateProjectWorktreeInput): Promise<GitWorktree> {
    return (await this.request<{ worktree: GitWorktree }>(`/v1/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: 'POST', body: JSON.stringify(input),
    })).worktree
  }

  /** 读取目录引用、本地文件与删除状态的当前修订。 */
  async previewWorktreeRemoval(projectId: string, path: string): Promise<WorktreeRemovalPreview> {
    return (await this.request<{ preview: WorktreeRemovalPreview }>(`/v1/projects/${encodeURIComponent(projectId)}/worktrees/removal-preview`, {
      method: 'POST', body: JSON.stringify({ path }),
    })).preview
  }

  /** 按预览修订删除干净且无引用的工作树；不会强制删除或移除分支。 */
  async removeProjectWorktree(projectId: string, input: RemoveProjectWorktreeInput): Promise<void> {
    await this.request(`/v1/projects/${encodeURIComponent(projectId)}/worktrees`, { method: 'DELETE', body: JSON.stringify(input) })
  }

  /** 读取项目资料；不存在时返回 Gateway 的 PROJECT_NOT_FOUND 错误。 */
  async getProject(projectId: string): Promise<Project> {
    return (await this.request<{ project: Project }>(`/v1/projects/${encodeURIComponent(projectId)}`)).project
  }

  /** 登记现有目录，不创建磁盘资源。 */
  async createProject(input: CreateProjectInput): Promise<Project> {
    return (await this.request<{ project: Project }>('/v1/projects', {
      method: 'POST', body: JSON.stringify(input),
    })).project
  }

  /** 仅提交需改变的字段；有关联会话时禁止改变 Agent 范围，携带 expectedRevision 时发送 If-Match。 */
  async updateProject(projectId: string, input: UpdateProjectInput, expectedRevision?: string): Promise<Project> {
    return (await this.request<{ project: Project }>(`/v1/projects/${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(input),
    })).project
  }

  /** 一并删除空闲的归属会话；仍有进行中的会话时返回 SESSION_BUSY。不删除物理目录。 */
  async deleteProject(projectId: string, expectedRevision?: string): Promise<void> {
    await this.request(`/v1/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 获取可选择的 Agent 与默认目标，不包含提示词或模型凭据。 */
  async listAgents(): Promise<AgentListResponse> {
    return this.request('/v1/agents')
  }

  /** 创建并立即登记 Agent；省略配置继承应用默认值，不改变默认目标。 */
  async createAgent(input: CreateAgentInput): Promise<AgentConfigurationView> {
    const response = await this.request<{ agent: AgentConfigurationView }>('/v1/agents',
      { method: 'POST', body: JSON.stringify(input) })
    return response.agent
  }

  /** 获取永久删除影响范围，供用户核对后提交删除。 */
  async getAgentDeletionPreview(agentId: string): Promise<AgentDeletionPreview> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/deletion-preview`)
  }

  /** 同步等待清理完成；断线不取消服务端执行，原幂等身份可用于核对结果。 */
  async deleteAgent(agentId: string, input: DeleteAgentInput): Promise<DeleteAgentResponse> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE',
      headers: { 'If-Match': input.impactRevision, 'Idempotency-Key': input.idempotencyKey } })
  }

  /** 智能体移除后仍能查询原操作；不会对内部 args 进行反序列化投影。 */
  async getJob(id: string): Promise<JobSummary> {
    return (await this.request<{ job: JobSummary }>(`/v1/jobs/${encodeURIComponent(id)}`)).job
  }
  /** 按类型/状态有界分页，before 使用上一页末项 ID。 */
  async listJobs(input: JobListInput = {}): Promise<{ jobs: JobSummary[]; nextCursor: string | null }> {
    const query = new URLSearchParams(Object.entries(input).map<[string, string]>(([key, value]) => [key, String(value)]))
    return this.request(`/v1/jobs?${query}`)
  }
  /** 异常连接时按原请求身份查询；普通删除流程不轮询。 */
  async findAgentDeletion(agentId: string, idempotencyKey: string): Promise<JobSummary | null> {
    const query = new URLSearchParams({ type: 'agent.delete', agentId, idempotencyKey })
    const result = await this.request<{ jobs: JobSummary[] }>(`/v1/jobs?${query}`)
    return result.jobs[0] ?? null
  }
  /** 使用原参数重新执行；Agent 删除重试同步返回最终结果。 */
  async retryJob(id: string): Promise<JobSummary> {
    return (await this.request<{ job: JobSummary }>(`/v1/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' })).job
  }
  /** 仅业务核验可安全撤销时生效，配置已移除的删除不可取消。 */
  async cancelJob(id: string): Promise<JobSummary> {
    return (await this.request<{ job: JobSummary }>(`/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })).job
  }

  /** 读取既有 Agent 的有效结构化配置，不包含档案或模型凭据。 */
  async getAgentConfiguration(agentId: string): Promise<AgentConfigurationView> {
    const response = await this.request<{ agent: AgentConfigurationView }>(`/v1/agents/${encodeURIComponent(agentId)}`)
    return response.agent
  }

  /** 原子保存 Agent 的部分配置；省略项保持不变，携带 expectedRevision 时发送 If-Match。 */
  async updateAgentConfiguration(
    agentId: string,
    input: UpdateAgentConfigurationInput,
    expectedRevision?: string,
  ): Promise<AgentConfigurationView> {
    const response = await this.request<{ agent: AgentConfigurationView }>(`/v1/agents/${encodeURIComponent(agentId)}`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(input),
    })
    return response.agent
  }

  /** 读取 Agent 专属 AGENTS.md 的完整正文和版本，不返回工作区规则。 */
  async getAgentInstructions(agentId: string, signal?: AbortSignal): Promise<AgentInstructionsDocument> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/instructions`, { signal })
  }

  /** 基于读取版本通过 If-Match 保存完整工作约定；版本冲突或结果未知时不自动重试。 */
  async updateAgentInstructions(agentId: string, input: UpdateAgentInstructionsInput): Promise<AgentInstructionsDocument> {
    const { expectedRevision, ...body } = input
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/instructions`, {
      method: 'PUT',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }

  /** 查询技能预览；目录省略时使用 Agent 默认值，null 显式不使用目录。 */
  async listAgentSkills(agentId: string, directory?: string | null, signal?: AbortSignal, access?: DirectoryAccessContext): Promise<SkillListResponse> {
    const query = new URLSearchParams()
    if (directory !== undefined) query.set('path', directory ?? '')
    if (access?.sessionId) query.set('sessionId', access.sessionId)
    if (access?.permissionMode != null) query.set('permissionMode', access.permissionMode)
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/skills${query.size ? `?${query}` : ''}`, { signal })
  }

  /** 查询全局技能管理列表（~/.agents/skills 与只读 builtin）。 */
  async listGlobalSkills(signal?: AbortSignal): Promise<GlobalSkillListResponse> {
    return this.request('/v1/skills/global', { signal })
  }

  /** 查询指定 Agent 的本地专属技能列表。 */
  async listAgentLocalSkills(agentId: string, signal?: AbortSignal): Promise<AgentLocalSkillListResponse> {
    return this.request(`/v1/skills/agents/${encodeURIComponent(agentId)}`, { signal })
  }

  /** 读取单个技能详情、文件清单与 SKILL.md 正文。 */
  async getSkillDetail(
    target: SkillInstallTarget,
    name: string,
    options?: { source?: Extract<SkillSource, 'agent' | 'user' | 'builtin'>; signal?: AbortSignal },
  ): Promise<SkillDetailResponse> {
    const query = new URLSearchParams({ scope: target.scope, name })
    if (target.scope === 'agent') query.set('agentId', target.agentId)
    if (options?.source) query.set('source', options.source)
    return this.request(`/v1/skills/detail?${query.toString()}`, { signal: options?.signal })
  }

  /** 卸载指定目标下的可写技能并同步清理锁记录。 */
  async removeSkill(target: SkillInstallTarget, name: string, signal?: AbortSignal): Promise<void> {
    await this.request('/v1/skills', {
      method: 'DELETE',
      body: JSON.stringify({ target, name }),
      signal,
    })
  }

  /**
   * 上传本地技能文件（.zip / .tar.gz / .tgz / SKILL.md）并执行预检。
   * 文件 ≤ 512 KiB 单次直传；超过 512 KiB 自动分片上传以适配默认 1 MiB 反向代理限制。
   */
  async stageSkillFile(
    file: Blob & { name?: string },
    options?: { fileName?: string; onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
  ): Promise<SkillInstallStageResponse> {
    const fileName = options?.fileName ?? file.name ?? 'skill.zip'
    const total = file.size
    if (total <= 0) {
      throw new GatewayConnectionError('所选文件为空', GATEWAY_ERROR_CODES.SKILL_ARCHIVE_INVALID)
    }
    if (total > SKILL_UPLOAD_LIMITS.maxUploadBytes) {
      throw new GatewayConnectionError(
        `文件超过 ${Math.floor(SKILL_UPLOAD_LIMITS.maxUploadBytes / (1024 * 1024))} MiB 大小限制`,
        GATEWAY_ERROR_CODES.SKILL_CATALOG_TOO_LARGE,
      )
    }

    if (total <= SKILL_UPLOAD_LIMITS.chunkBytes) {
      options?.onProgress?.(0, total)
      const staged = await this.request<SkillInstallStageResponse>('/v1/skills/install/stage/upload', {
        method: 'POST',
        body: file,
        signal: options?.signal,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Keiko-File-Name': encodeURIComponent(fileName),
        },
      })
      options?.onProgress?.(total, total)
      return staged
    }

    const session = await this.request<SkillUploadInitResponse>('/v1/skills/install/uploads', {
      method: 'POST',
      body: JSON.stringify({ fileName, totalBytes: total }),
      signal: options?.signal,
    })
    const chunkSize = session.chunkSize
    const totalChunks = Math.ceil(total / chunkSize)
    let uploaded = 0
    options?.onProgress?.(0, total)
    try {
      for (let index = 0; index < totalChunks; index++) {
        options?.signal?.throwIfAborted()
        const start = index * chunkSize
        const end = Math.min(total, start + chunkSize)
        const slice = file.slice(start, end)
        await this.request<{ receivedBytes: number }>(
          `/v1/skills/install/uploads/${encodeURIComponent(session.uploadId)}/chunks/${index}`,
          {
            method: 'PUT',
            body: slice,
            signal: options?.signal,
            headers: { 'Content-Type': 'application/octet-stream' },
          },
        )
        uploaded = end
        options?.onProgress?.(uploaded, total)
      }
      return await this.request<SkillInstallStageResponse>(
        `/v1/skills/install/uploads/${encodeURIComponent(session.uploadId)}/complete`,
        { method: 'POST', signal: options?.signal },
      )
    } catch (error) {
      await this.request(`/v1/skills/install/uploads/${encodeURIComponent(session.uploadId)}`, {
        method: 'DELETE',
      }).catch(() => undefined)
      throw error
    }
  }

  /** 从公网 HTTP(S) 地址拉取技能来源并执行预检发现。 */
  async stageSkillFromHttp(url: string, signal?: AbortSignal): Promise<SkillInstallStageResponse> {
    return this.request('/v1/skills/install/stage/http', {
      method: 'POST',
      body: JSON.stringify({ url }),
      signal,
    })
  }

  /** 提交确认安装：按选定技能子集与目标列表执行 copy 模式原子落盘。 */
  async commitSkillInstall(input: SkillInstallCommitInput, signal?: AbortSignal): Promise<SkillInstallCommitResponse> {
    return this.request('/v1/skills/install/commit', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 放弃待确认的预检暂存会话并清理服务端临时目录。 */
  async discardSkillStage(stageId: string): Promise<void> {
    await this.request(`/v1/skills/install/stages/${encodeURIComponent(stageId)}`, { method: 'DELETE' })
  }

  /** 返回内置常开记忆的有效时区和容量，不提供设置修改入口。 */
  async getMemoryInfo(agentId: string, signal?: AbortSignal): Promise<MemoryInfo> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/info`, { signal })
  }

  /** 列出记忆源文件摘要，不自动读取全部详情正文。 */
  async listMemoryDocuments(agentId: string, signal?: AbortSignal): Promise<MemoryDocumentSummary[]> {
    const response = await this.request<{ documents: MemoryDocumentSummary[] }>(
      `/v1/agents/${encodeURIComponent(agentId)}/memory/documents`, { signal },
    )
    return response.documents
  }

  /** 获取指定记忆文件原文与 revision，供完整编辑。 */
  async getMemoryDocument(agentId: string, path: string, signal?: AbortSignal): Promise<MemoryDocument> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/document?${new URLSearchParams({ path })}`, { signal })
  }

  /** 保存完整 Markdown；新建发送 If-None-Match: *，更新发送 If-Match，不自动重放写入。 */
  async writeMemoryDocument(agentId: string, input: WriteMemoryDocumentInput): Promise<MemoryMutationResult> {
    const { path, expectedRevision, content } = input
    const headers: Record<string, string> = expectedRevision === null
      ? { 'If-None-Match': '*' }
      : { 'If-Match': `"${expectedRevision}"` }
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/document?${new URLSearchParams({ path })}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content }),
    })
  }

  /** 通过 If-Match 删除当前 revision 的源文件；其他摘要和索引引用需分别处理。 */
  async deleteMemoryDocument(agentId: string, path: string, expectedRevision: string): Promise<MemoryMutationResult> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/document?${new URLSearchParams({ path })}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 管理诊断按需查看现有执行事实，引用不代表正确性。 */
  getMemoryRecallAudit(agentId: string, runId: string, signal?: AbortSignal): Promise<MemoryRecallAudit> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/recall-audit?${new URLSearchParams({ runId })}`, { signal })
  }
  /** 混合召回仅返回定位片段；正文必须继续 get，signal 用于切换 Agent 时取消。 */
  searchMemory(agentId: string, input: RecallSearchInput, signal?: AbortSignal): Promise<RecallSearchResult> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/search`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 文件/历史统一有界下钻，不能拼接不同 revision。 */
  getMemoryFragment(agentId: string, input: RecallGetInput, signal?: AbortSignal): Promise<MemoryFragment | HistoryFragment> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/get`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 每次读取重新验证原历史，续读绑定同一 revision。 */
  getMemoryHistory(agentId: string, input: HistoryGetInput, signal?: AbortSignal): Promise<HistoryFragment> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/history/get`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 显式历史搜索，不将片段或助手回答视为当前确认。 */
  searchMemoryHistory(agentId: string, input: HistorySearchInput, signal?: AbortSignal): Promise<HistorySearchResult> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/history/search`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 解释当前段落的时间和可读依据，缺失来源不会补缓存正文。 */
  explainMemory(agentId: string, input: MemoryExplainInput, signal?: AbortSignal): Promise<MemoryExplanation> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/explain`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 只创建维护意图，不自动接受模型推导。 */
  createMemoryCuration(agentId: string, input: CreateCurationInput, signal?: AbortSignal): Promise<CurationJobSummary> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations`, { method: 'POST', body: JSON.stringify(input), signal })
  }
  /** 列表不预载候选正文。 */
  listMemoryCurations(agentId: string, signal?: AbortSignal): Promise<{ jobs: CurationJobSummary[]; nextCursor: string | null; control: CurationControlSummary }> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations`, { signal })
  }
  /** 预览重新验证来源、起点和目标版本。 */
  previewMemoryCuration(agentId: string, jobId: string, signal?: AbortSignal): Promise<CurationPreview> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations/${encodeURIComponent(jobId)}`, { signal })
  }
  /** 逐文件接受，不在请求中断后自动重放；通过 If-Match 校验任务版本。 */
  applyMemoryCuration(agentId: string, jobId: string, input: ApplyCurationInput, signal?: AbortSignal): Promise<CurationPreview> {
    const { expectedRevision, ...body } = input
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations/${encodeURIComponent(jobId)}/apply`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
      signal,
    })
  }
  /** 取消生成或丢弃未接受内容；通过 If-Match 校验任务版本，已保存正文独立保留。 */
  updateMemoryCuration(agentId: string, jobId: string, action: 'cancel' | 'discard', expectedRevision: string, signal?: AbortSignal): Promise<CurationJobSummary> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations/${encodeURIComponent(jobId)}/${action}`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedRevision),
      signal,
    })
  }
  /** 外部编辑后显式从现在继续，不回扫被放弃的旧输入。 */
  rebaselineMemoryCurations(agentId: string, signal?: AbortSignal): Promise<CurationControlSummary> {
    return this.request(`/v1/agents/${encodeURIComponent(agentId)}/memory/curations/rebaseline`, { method: 'POST', signal })
  }

  /** 查询消息渠道账号的脱敏连接、积压与投递状态。 */
  async listChannels(signal?: AbortSignal): Promise<ChannelAccountSummary[]> {
    const response = await this.request<ChannelAccountListResponse>('/v1/channels', { signal })
    return response.accounts
  }

  /** 读取企业微信配置和凭据存在性；不会取得 Secret 正文。 */
  getWecomChannelConfiguration(signal?: AbortSignal): Promise<WecomChannelConfiguration> {
    return this.request('/v1/channels/wecom/config', { signal })
  }

  /** 按 If-Match 修订保存并在线应用企业微信配置和路由；applyErrorCode 表示已保存但应用失败。 */
  updateWecomChannelConfiguration(input: UpdateWecomChannelConfigurationInput): Promise<WecomChannelConfiguration> {
    const { expectedRevision, ...body } = input
    return this.request('/v1/channels/wecom/config', {
      method: 'PUT',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }

  /** 通过 If-Match 写入或移除已保存账号的独立 Secret 并在线重建连接，不回显正文。 */
  updateWecomChannelCredential(accountId: string, input: UpdateWecomChannelCredentialInput): Promise<UpdateWecomChannelCredentialResult> {
    const { expectedRevision, ...body } = input
    return this.request(`/v1/channels/wecom/accounts/${encodeURIComponent(accountId)}/credentials`, {
      method: 'PUT',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(body),
    })
  }

  /** 将已配置模型分配给 Agent；后续新 Run 使用新的 modelId，携带 expectedRevision 时发送 If-Match。 */
  async updateAgentModel(agentId: string, modelId: string, expectedRevision?: string): Promise<AgentSummary> {
    const response = await this.request<{ agent: AgentSummary }>(
      `/v1/agents/${encodeURIComponent(agentId)}/model`,
      { method: 'PUT', headers: ifMatchHeaders(expectedRevision), body: JSON.stringify({ modelId }) },
    )
    return response.agent
  }

  /** 保存 Agent 共享的访问模式，后续新 Run 使用新策略；携带 expectedRevision 时发送 If-Match。 */
  async updateAgentAccessMode(agentId: string, accessMode: AccessMode, expectedRevision?: string): Promise<AgentSummary> {
    const response = await this.request<{ agent: AgentSummary }>(
      `/v1/agents/${encodeURIComponent(agentId)}/access-mode`,
      { method: 'PUT', headers: ifMatchHeaders(expectedRevision), body: JSON.stringify({ accessMode }) },
    )
    return response.agent
  }

  /** 查询 MCP 摘要；沙盒选择器可限于具有原生直调工具的服务。 */
  async listMcpServers(signal?: AbortSignal, directOnly = false): Promise<McpServerView[]> {
    const response = await this.request<{ servers: McpServerView[] }>(directOnly ? '/v1/mcp/servers?directOnly=true' : '/v1/mcp/servers', { signal })
    return response.servers
  }

  /** 显式重新读取并校验 mcp.json；提交成功后退役旧连接，并自动发现已启用的未就绪目录。 */
  async reloadMcpServers(): Promise<ReloadMcpServersResult> {
    return this.request<ReloadMcpServersResult>('/v1/mcp/reload', { method: 'POST' })
  }

  /** 创建默认禁用且不含凭据的 MCP Server。 */
  async createMcpServer(input: CreateMcpServerInput): Promise<McpServerView> {
    const response = await this.request<{ server: McpServerView }>('/v1/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return response.server
  }

  /** 查询 MCP Server 详情与缓存 Tool。 */
  async getMcpServer(serverId: string): Promise<{ server: McpServerView; tools: McpToolDescriptor[] }> {
    return this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}`)
  }

  /** 通过 If-Match 更新 Server 配置或独立凭据载荷。 */
  async updateMcpServer(serverId: string, input: UpdateMcpServerInput): Promise<McpServerView> {
    const { expectedVersion, ...body } = input
    const response = await this.request<{ server: McpServerView }>(`/v1/mcp/servers/${encodeURIComponent(serverId)}`, {
      method: 'POST',
      headers: ifMatchHeaders(expectedVersion),
      body: JSON.stringify(body),
    })
    return response.server
  }

  /** 通过 If-Match 删除未被活动 Run 引用的 MCP Server。 */
  async deleteMcpServer(serverId: string, expectedVersion: number): Promise<void> {
    await this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedVersion),
    })
  }

  /** 测试 Transport 与 MCP 初始化，不刷新 Tool Catalog。 */
  async testMcpServer(serverId: string): Promise<{ protocolVersion: string; serverName?: string }> {
    const response = await this.request<{ connection: { protocolVersion: string; serverName?: string } }>(
      `/v1/mcp/servers/${encodeURIComponent(serverId)}/test`,
      { method: 'POST' },
    )
    return response.connection
  }

  /** 显式发现并刷新 Server 的 Tool Catalog。 */
  async discoverMcpTools(serverId: string): Promise<{ tools: McpToolDescriptor[]; warnings: string[] }> {
    return this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}/discover`, { method: 'POST' })
  }

  /** 查询持久化的 Tool Catalog 与当前有效性状态。 */
  async listMcpTools(serverId: string): Promise<{ catalogStatus: McpServerView['catalogStatus']; tools: McpToolDescriptor[] }> {
    return this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}/tools`)
  }

  /** 发起指定 Streamable HTTP MCP Server 的本机 Loopback OAuth 登录流程。 */
  async startMcpOAuth(serverId: string): Promise<StartMcpOAuthResult> {
    return this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, { method: 'POST' })
  }

  /** 轮询查询指定 MCP OAuth 授权会话当前状态与最新脱敏 Server 视图。 */
  async getMcpOAuthFlow(
    serverId: string,
    flowId: string,
    signal?: AbortSignal,
  ): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> {
    return this.request(
      `/v1/mcp/servers/${encodeURIComponent(serverId)}/oauth/flows/${encodeURIComponent(flowId)}`,
      { signal },
    )
  }

  /** 远程部署场景提交浏览器地址栏粘贴的完整回调 URL 完成授权换码。 */
  async completeMcpOAuth(
    serverId: string,
    flowId: string,
    input: CompleteMcpOAuthInput,
  ): Promise<CompleteMcpOAuthResult> {
    return this.request(
      `/v1/mcp/servers/${encodeURIComponent(serverId)}/oauth/flows/${encodeURIComponent(flowId)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    )
  }

  /** 取消挂起的 MCP OAuth 授权会话并释放临时本机回调监听端口。 */
  async cancelMcpOAuth(
    serverId: string,
    flowId: string,
  ): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> {
    return this.request(
      `/v1/mcp/servers/${encodeURIComponent(serverId)}/oauth/flows/${encodeURIComponent(flowId)}/cancel`,
      { method: 'POST' },
    )
  }

  /** 断开指定 MCP Server 的 OAuth 授权并清理本地保存的 Token 与发现缓存。 */
  async disconnectMcpOAuth(serverId: string): Promise<DisconnectMcpOAuthResult> {
    return this.request(`/v1/mcp/servers/${encodeURIComponent(serverId)}/oauth/disconnect`, { method: 'POST' })
  }

  /** 读取实例本地的 Orca 授权与套餐摘要，不触发上游查询。 */
  getOrcaStatus(signal?: AbortSignal): Promise<OrcaStatus> {
    return this.request('/v1/orca-token-plan/status', { signal })
  }

  /** 发起公开客户端授权；由调用窗口临时持有流程证明。 */
  startOrcaOAuth(): Promise<OrcaFlowStart> {
    return this.request('/v1/orca-token-plan/oauth/start', { method: 'POST' })
  }

  /** 同一登录轮询授权进度，回调不会向窗口传递授权码。 */
  getOrcaFlow(id: string, signal?: AbortSignal): Promise<OrcaFlowView> {
    return this.request(`/v1/orca-token-plan/oauth/flows/${encodeURIComponent(id)}`, { signal })
  }

  /** 原窗口确认本次授权或取消等待，证明仅通过正文提交。 */
  updateOrcaFlow(id: string, action: 'complete' | 'cancel', input: OrcaFlowAction): Promise<OrcaFlowView> {
    return this.request(`/v1/orca-token-plan/oauth/flows/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', body: JSON.stringify(input),
    })
  }

  /** 主动刷新有效套餐、积分及模型。 */
  syncOrcaPackages(): Promise<OrcaStatus> {
    return this.request('/v1/orca-token-plan/sync', { method: 'POST' })
  }

  /** 撤销本实例的授权，远端暂不可用时仍禁用本地调用。 */
  disconnectOrca(): Promise<OrcaStatus> {
    return this.request('/v1/orca-token-plan/disconnect', { method: 'POST' })
  }

  /** 仅获取本地选模目录，不请求管理员视图或刷新远端权益。 */
  async listOrcaModels(signal?: AbortSignal): Promise<OrcaModelOption[]> {
    const result = await this.request<{ models: OrcaModelOption[] }>('/v1/orca-token-plan/models', { signal })
    return result.models
  }

  /** 查询脱敏后的模型供应商配置。 */
  async listModelProviders(): Promise<ModelProviderView[]> {
    const response = await this.request<{ providers: ModelProviderView[] }>('/v1/model-providers')
    return response.providers
  }

  /** 新建模型供应商；API Key 只通过受认证请求传递。 */
  async createModelProvider(input: CreateModelProviderInput): Promise<ModelProviderView> {
    const response = await this.request<{ provider: ModelProviderView }>('/v1/model-providers', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return response.provider
  }

  /** 更新模型供应商的非敏感配置及可选凭据；携带 expectedRevision 时发送 If-Match。 */
  async updateModelProvider(
    providerId: string,
    input: UpdateModelProviderInput,
    expectedRevision?: string,
  ): Promise<ModelProviderView> {
    const response = await this.request<{ provider: ModelProviderView }>(
      `/v1/model-providers/${encodeURIComponent(providerId)}`,
      { method: 'POST', headers: ifMatchHeaders(expectedRevision), body: JSON.stringify(input) },
    )
    return response.provider
  }

  /** 删除未被 Agent 引用的供应商及其模型；携带 expectedRevision 时发送 If-Match。 */
  async deleteModelProvider(providerId: string, expectedRevision?: string): Promise<void> {
    await this.request(`/v1/model-providers/${encodeURIComponent(providerId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 从供应商的 OpenAI 兼容 `/models` 端点发现模型。 */
  async discoverModels(providerId: string): Promise<DiscoveredModel[]> {
    const response = await this.request<{ models: DiscoveredModel[] }>(
      `/v1/model-providers/${encodeURIComponent(providerId)}/discover-models`,
      { method: 'POST' },
    )
    return response.models
  }

  /** 在指定供应商下创建一个全局唯一的 modelId。 */
  async createModel(
    providerId: string,
    input: CreateModelConfigInput,
  ): Promise<ModelConfigView> {
    const response = await this.request<{ model: ModelConfigView }>(
      `/v1/model-providers/${encodeURIComponent(providerId)}/models`,
      { method: 'POST', body: JSON.stringify(input) },
    )
    return response.model
  }

  /** 更新模型的远端名称、展示元数据或启用状态；携带 expectedRevision 时发送 If-Match。 */
  async updateModel(
    providerId: string,
    modelId: string,
    input: UpdateModelConfigInput,
    expectedRevision?: string,
  ): Promise<ModelConfigView> {
    const response = await this.request<{ model: ModelConfigView }>(
      `/v1/model-providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}`,
      { method: 'POST', headers: ifMatchHeaders(expectedRevision), body: JSON.stringify(input) },
    )
    return response.model
  }

  /** 删除未被 Agent 引用的模型配置；携带 expectedRevision 时发送 If-Match。 */
  async deleteModel(providerId: string, modelId: string, expectedRevision?: string): Promise<void> {
    await this.request(
      `/v1/model-providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}`,
      { method: 'DELETE', headers: ifMatchHeaders(expectedRevision) },
    )
  }

  /** 创建本地 Desktop 会话；外部渠道 Session 只能由对应入站事务创建。 */
  async createSession(options?: string | CreateSessionOptions): Promise<Session> {
    const params = typeof options === 'string' ? { sessionKey: options } : options
    const response = await this.request<{ session: Session }>('/v1/sessions', {
      method: 'POST',
      ...(params !== undefined ? { body: JSON.stringify(params) } : {}),
    })
    return response.session
  }

  /** 按稳定 SessionKey 获取本地或外部来源会话。 */
  async getSessionByKey(sessionKey: SessionKey): Promise<SessionRouteResponse> {
    const query = new URLSearchParams({ sessionKey })
    return this.request(`/v1/sessions/by-key?${query.toString()}`)
  }

  /** 获取全部 Session；列表与 Run 的工作目录选择解耦。 */
  async listSessions(projectId?: string): Promise<SessionListItem[]> {
    const query = projectId === undefined ? '' : `?${new URLSearchParams({ projectId })}`
    const response = await this.request<{ sessions: SessionListItem[] }>(`/v1/sessions${query}`)
    return response.sessions
  }

  /** 读取按最近活动排序的 Session 实体摘要，默认仅返回当前路由。 */
  async listSessionSummaries(options: { all?: boolean; limit?: number; projectId?: string } = {}): Promise<SessionSummaryItem[]> {
    const query = new URLSearchParams({
      scope: options.all ? 'all' : 'current',
      limit: String(options.limit ?? 100),
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    })
    const response = await this.request<{ sessions: SessionSummaryItem[] }>(
      `/v1/sessions/summary?${query.toString()}`,
    )
    return response.sessions
  }

  /** 删除没有未结束 Run 的 Session 及其关联历史；携带 expectedRevision 时发送 If-Match。 */
  async deleteSession(sessionId: string, expectedRevision?: string): Promise<void> {
    await this.request(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 局部更新会话标题、工作树或工作模式；目录与模式只能在会话空闲时切换，携带 expectedRevision 时发送 If-Match。 */
  async updateSession(sessionId: string, input: UpdateSessionInput, expectedRevision?: string): Promise<Session> {
    const response = await this.request<{ session: Session }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'POST',
        headers: ifMatchHeaders(expectedRevision),
        body: JSON.stringify(input),
      },
    )
    return response.session
  }

  async getSession(sessionId: string): Promise<SessionRouteResponse> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}`)
  }

  /** 系统观察与业务 Run 解耦，筛选游标由服务器核验。 */
  listSystemTraces(input: TelemetryQuery = {}, signal?: AbortSignal): Promise<TelemetryTracePage> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value))
    return this.request(`/v1/system/traces?${query}`, { signal })
  }

  /** 一个 Run 可有多个执行段；Run 必须仍可访问。 */
  listRunTraces(runId: string, input: { cursor?: string; limit?: number } = {}, signal?: AbortSignal): Promise<TelemetryTracePage> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value))
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/traces?${query}`, { signal })
  }

  /** runId 限定返回关联 Span 与必要祖先骨架。 */
  getSystemTrace(traceId: string, input: { cursor?: string; limit?: number; runId?: string } = {}, signal?: AbortSignal): Promise<TelemetrySpanPage> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value))
    return this.request(`/v1/system/traces/${encodeURIComponent(traceId)}?${query}`, { signal })
  }

  /** Event 游标为原始数组位置，首条下标是 0。 */
  getTelemetryEvents(traceId: string, spanId: string, input: { after?: number; limit?: number } = {}, signal?: AbortSignal): Promise<TelemetryEventPage> {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(input)) if (value !== undefined && !(key === 'after' && value === -1)) query.set(key, String(value))
    return this.request(`/v1/system/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}/events?${query}`, { signal })
  }

  getTelemetryStatus(signal?: AbortSignal): Promise<TelemetryStatus> { return this.request('/v1/system/telemetry', { signal }) }

  /** 明确清除当前已接纳观察；不改变业务记录或取消执行。 */
  clearSystemTraces(): Promise<void> { return this.request('/v1/system/traces', { method: 'DELETE' }) }

  /** 读取事务一致的对话快照；before / after 仅接受同一 Session 返回的游标，anchorRunId 定位指定 Run 窗口。 */
  getConversation(sessionId: string, input: ConversationSnapshotInput = {}, signal?: AbortSignal): Promise<ConversationSnapshotResponse> {
    const query = new URLSearchParams()
    if (input.before !== undefined) query.set('before', input.before)
    if (input.after !== undefined) query.set('after', input.after)
    if (input.anchorRunId !== undefined) query.set('anchorRunId', input.anchorRunId)
    if (input.limit !== undefined) query.set('limit', String(input.limit))
    if (input.includeStatistics !== undefined) query.set('includeStatistics', String(input.includeStatistics))
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/conversation?${query.toString()}`, { signal })
  }

  /** 单独读取会话统计；观测繁忙或不可用时返回可区分的 Gateway 错误。 */
  getSessionModelStatistics(sessionId: string, signal?: AbortSignal): Promise<SessionModelStatisticsResponse> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/model-statistics`, { signal })
  }

  /** 分页读取当前会话的诊断记录，按 Run 创建顺序组装 JSON。任一页失败则不返回文件。 */
  async downloadSessionDiagnostics(sessionId: string, signal?: AbortSignal): Promise<Blob> {
    const path = `/v1/sessions/${encodeURIComponent(sessionId)}/diagnostics`
    const readPage = (before?: string) => this.request<SessionDiagnosticPage>(
      before === undefined ? path : `${path}?${new URLSearchParams({ before })}`, { signal },
    )
    let page = await readPage()
    const { version, exportedAt, gatewayVersion, session, activeRunId } = page
    // 逐页序列化，长会话仅在内存中保留一页已解析的记录。
    const batches: Blob[] = []
    while (true) {
      signal?.throwIfAborted()
      if (page.runs.length) batches.push(new Blob([JSON.stringify(page.runs).slice(1, -1)]))
      if (page.nextCursor === null) break
      page = await readPage(page.nextCursor)
    }
    const header = JSON.stringify({ version, exportedAt, gatewayVersion, session, activeRunId })
    const parts: (string | Blob)[] = [header.slice(0, -1), ',\n"runs":[\n']
    for (const [index, batch] of batches.reverse().entries()) {
      if (index > 0) parts.push(',\n')
      parts.push(batch)
    }
    return new Blob([...parts, '\n]\n}\n'], { type: 'application/json' })
  }

  /** 分页读取当前会话任务组摘要；游标失效时服务端返回 TASK_GROUP_CURSOR_INVALID。 */
  listSessionTaskGroups(sessionId: string, cursor?: string, signal?: AbortSignal): Promise<SessionTaskGroupPage> {
    const query = new URLSearchParams()
    if (cursor !== undefined) query.set('cursor', cursor)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/task-groups${suffix}`, { signal })
  }

  /** 读取当前会话指定任务组的完整步骤列表与状态。 */
  async getSessionTaskGroup(sessionId: string, groupId: string, signal?: AbortSignal): Promise<SessionTaskGroup> {
    const response = await this.request<{ taskGroup: SessionTaskGroup }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/task-groups/${encodeURIComponent(groupId)}`,
      { signal },
    )
    return response.taskGroup
  }

  /** 按正式提交记录 ID 续读消息；after 使用精确十进制字符串，起点为 "0"。 */
  async getMessages(sessionId: string, after = '0', limit = 100): Promise<SessionMessageView[]> {
    const query = new URLSearchParams({ after: String(after), limit: String(limit) })
    const response = await this.request<{ messages: SessionMessageView[] }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/messages?${query.toString()}`,
    )
    return response.messages
  }

  /** 从服务端 Pi 内置目录获取模型思考默认值，不发起远端模型请求。 */
  async getModelThinkingDefaults(providerId: string, modelId: string, signal?: AbortSignal): Promise<import('@keiko/protocol/gateway').ModelThinkingDefaults> {
    return this.request<import('@keiko/protocol/gateway').ModelThinkingDefaults>(`/v1/model-providers/${encodeURIComponent(providerId)}/model-thinking-defaults?modelId=${encodeURIComponent(modelId)}`, { signal })
  }

  /** 创建本地任务；回执丢失时用原键和原有序清单核实受理结果。 */
  async startRun(
    sessionId: string,
    input: string,
    idempotencyKey: string,
    attachmentIds?: readonly string[],
    references?: readonly ContentReference[],
    commandSpans?: readonly CommandSpan[],
  ): Promise<RunHandle> {
    const body: StartRunRequest = { input,
      ...(attachmentIds?.length ? { attachmentIds } : {}),
      ...(references?.length ? { references } : {}),
      ...(commandSpans?.length ? { commandSpans } : {}) }
    const response = await this.request<{ run: RunHandle }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/runs`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(body),
      },
    )
    return response.run
  }

  /** 覆盖最后一轮原始输入并重新生成；保留原 runId，不保存编辑版本。 */
  async editRun(runId: string, input: string, idempotencyKey: string, attachmentIds?: readonly string[], references?: readonly ContentReference[], commandSpans?: readonly CommandSpan[]): Promise<RunHandle> {
    const body: EditRunRequest = { input, ...(attachmentIds !== undefined ? { attachmentIds } : {}),
      ...(references !== undefined ? { references } : {}),
      ...(commandSpans !== undefined ? { commandSpans } : {}) }
    const response = await this.request<{ run: RunHandle }>(`/v1/runs/${encodeURIComponent(runId)}/input`, {
      method: 'POST', headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(body),
    })
    return response.run
  }

  /** 显式继续最后一个失败或停止的 Run；不创建 Run 或用户消息。 */
  async continueRun(runId: string, idempotencyKey: string): Promise<RunHandle> {
    const response = await this.request<{ run: RunHandle }>(`/v1/runs/${encodeURIComponent(runId)}/continue`, {
      method: 'POST', headers: { 'Idempotency-Key': idempotencyKey },
    })
    return response.run
  }

  /** 统一上传入口只返回单项描述；调用者按草稿位置记住受理 ID。 */
  async uploadAttachment(sessionId: string, file: Blob, fileName: string, options?: { idempotencyKey?: string; signal?: AbortSignal }): Promise<import('@keiko/protocol/domain').ChatAttachment> {
    const result = await this.request<{ attachment: import('@keiko/protocol/domain').ChatAttachment }>(
      '/v1/sessions/' + encodeURIComponent(sessionId) + '/attachments', {
        method: 'POST', body: file, signal: options?.signal,
        headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Keiko-File-Name': encodeURIComponent(fileName),
          ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}) },
      })
    return result.attachment
  }

  /** 兼容旧图片入口，只负责收窄返回类型。 */
  async uploadImage(sessionId: string, file: Blob, fileName: string, signal?: AbortSignal): Promise<import('@keiko/protocol/domain').ImageAttachment> {
    const item = await this.uploadAttachment(sessionId, file, fileName, { signal })
    if (item.kind !== 'image') throw new Error('所选附件不是图片')
    return item
  }

  /** 新端按能力读取统一限制；旧 Gateway 仍使用 getImageLimits。 */
  async getAttachmentLimits(signal?: AbortSignal): Promise<Required<ChatAttachmentUploadLimits>> {
    const result = await this.request<{ attachmentLimits?: Required<ChatAttachmentUploadLimits> }>('/v1/attachments/limits', { signal })
    if (!result.attachmentLimits) throw new Error('请升级 Gateway 后再添加文件')
    return result.attachmentLimits
  }

  /** 新 Gateway 两边声明同一限制；旧 Gateway 仍返回独立的沙盒限制。 */
  async getSandboxAttachmentLimits(signal?: AbortSignal): Promise<ChatAttachmentUploadLimits> {
    const result = await this.request<{ sandboxAttachmentLimits?: ChatAttachmentUploadLimits }>(
      '/v1/attachments/limits', { signal },
    )
    if (!result.sandboxAttachmentLimits) throw new Error('请升级 Gateway 后再发送沙盒附件')
    return result.sandboxAttachmentLimits
  }

  /** 返回带鉴权的图片 Blob，不能把 Token 嵌入 img URL。 */
  async getImage(sessionId: string, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.rawRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { signal })
    return response.blob()
  }

  /** 读取宿主当前的图片类型及大小限制。 */
  async getImageLimits(signal?: AbortSignal): Promise<typeof import('@keiko/protocol/domain').CHAT_IMAGE_LIMITS> {
    const result = await this.request<{ limits: typeof import('@keiko/protocol/domain').CHAT_IMAGE_LIMITS }>('/v1/attachments/limits', { signal })
    return result.limits
  }

  /** 显式分页，可按文件显示名搜索；旧服务若返回完整结果则没有续页。 */
  async listSessionFilePage(sessionId: string, query: import('@keiko/protocol/gateway').SessionFileSearchQuery = {}, signal?: AbortSignal): Promise<import('@keiko/protocol/domain').SessionFilePage> {
    const params = new URLSearchParams({ limit: String(query.limit ?? 30) })
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.search) params.set('search', query.search)
    const result = await this.request<{ files: readonly import('@keiko/protocol/domain').FileAttachment[]; nextCursor?: string | null }>(
      '/v1/sessions/' + encodeURIComponent(sessionId) + '/files?' + params, { signal })
    return { items: result.files, nextCursor: result.nextCursor ?? null }
  }

  /** 列出指定会话已提交（ready）的通用/沙盒文件附件（含上传数据集、MCP 交付文件、脚本与报告）。 */
  async listSessionFiles(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly import('@keiko/protocol/domain').FileAttachment[]> {
    const result = await this.request<{ files: readonly import('@keiko/protocol/domain').FileAttachment[] }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/files`,
      { signal },
    )
    return result.files
  }

  /** 向指定会话上传数据文件（用于沙盒 /inputs/ 分析）；支持 Idempotency-Key 幂等重试。 */
  async uploadSessionFile(
    sessionId: string,
    file: Blob,
    fileName: string,
    options?: { idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<import('@keiko/protocol/domain').FileAttachment> {
    const result = await this.request<{ file: import('@keiko/protocol/domain').FileAttachment }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/files`,
      {
        method: 'POST',
        body: file,
        signal: options?.signal,
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-Keiko-File-Name': encodeURIComponent(fileName),
          ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        },
      },
    )
    return result.file
  }

  /** 带鉴权下载指定会话已提交文件二进制内容（复用附件内容端点并附带安全下载响应头）。 */
  async downloadSessionFile(sessionId: string, fileId: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.rawRequest(
      `/v1/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(fileId)}/content`,
      { signal },
    )
    return response.blob()
  }

  async getRun(runId: string): Promise<{ run: Run; pendingApproval: Approval | null; pendingQuestion?: RunQuestion | null }> {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}`)
  }

  /** 向原问题提交完整答案或跳过；相同答复重试幂等，不创建新 Run。 */
  async resolveQuestion(runId: string, questionId: string, input: ResolveQuestionInput, signal?: AbortSignal): Promise<RunQuestion> {
    const response = await this.request<{ question: RunQuestion }>(`/v1/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(questionId)}/answer`, { method: 'POST', body: JSON.stringify(input), signal })
    return response.question
  }

  async cancelRun(runId: string): Promise<RunHandle> {
    const response = await this.request<{ run: RunHandle }>(
      `/v1/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
    )
    return response.run
  }

  async resumeRun(runId: string): Promise<RunHandle> {
    const response = await this.request<{ run: RunHandle }>(
      `/v1/runs/${encodeURIComponent(runId)}/resume`,
      { method: 'POST' },
    )
    return response.run
  }

  async resolveApproval(approvalId: string, decision: ApprovalDecision, vault?: VaultApprovalInput): Promise<Approval> {
    const response = await this.request<{ approval: Approval }>(
      `/v1/approvals/${encodeURIComponent(approvalId)}/decision`,
      { method: 'POST', body: JSON.stringify({ decision, ...(vault ? { vault } : {}) }) },
    )
    return response.approval
  }

  /** 保险库设置只返回状态与元数据；口令和秘密值均为只写输入。 */
  async getVault(signal?: AbortSignal): Promise<VaultView> {
    return (await this.request<{ vault: VaultView }>('/v1/vault', { signal })).vault
  }

  async initializeVault(input: VaultPasswordInput): Promise<VaultView> {
    return (await this.request<{ vault: VaultView }>('/v1/vault/initialize', { method: 'POST', body: JSON.stringify(input) })).vault
  }

  async unlockVault(input: VaultPasswordInput): Promise<VaultView> {
    return (await this.request<{ vault: VaultView }>('/v1/vault/unlock', { method: 'POST', body: JSON.stringify(input) })).vault
  }

  async lockVault(): Promise<VaultView> {
    return (await this.request<{ vault: VaultView }>('/v1/vault/lock', { method: 'POST' })).vault
  }

  async changeVaultPassword(input: VaultPasswordChangeInput): Promise<VaultView> {
    return (await this.request<{ vault: VaultView }>('/v1/vault/password', { method: 'POST', body: JSON.stringify(input) })).vault
  }

  /** 浏览 Gateway 宿主的真实文件夹；支持远程和无桌面部署，取消请求不会改变目录。 */
  async listSystemDirectories(input: ListSystemDirectoriesInput = {}, signal?: AbortSignal): Promise<SystemDirectoryList> {
    const query = new URLSearchParams()
    if (input.path !== undefined) query.set('path', input.path)
    if (input.agentId !== undefined) query.set('agentId', input.agentId)
    if (input.sessionId !== undefined) query.set('sessionId', input.sessionId)
    if (input.permissionMode != null) query.set('permissionMode', input.permissionMode)
    return this.request(`/v1/system/directories?${query.toString()}`, { signal })
  }

  /** 在 Gateway 宿主已存在的目录内新建单个直属文件夹；不递归、不覆盖已有条目。 */
  async createSystemDirectory(input: CreateSystemDirectoryInput): Promise<CreateSystemDirectoryResult> {
    const body: Record<string, string> = { path: input.path, name: input.name }
    if (input.agentId !== undefined) body.agentId = input.agentId
    if (input.sessionId !== undefined) body.sessionId = input.sessionId
    if (input.permissionMode != null) body.permissionMode = input.permissionMode
    return this.request('/v1/system/directories', { method: 'POST', body: JSON.stringify(body) })
  }

  /** 在 Gateway 宿主弹出原生目录窗口；仅适用于具备交互式桌面的本机连接。 */
  async pickDirectory(prompt: string): Promise<{ path?: string; cancelled?: boolean }> {
    return this.request('/v1/system/pick-directory', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })
  }

  /**
   * 使用 fetch + ReadableStream 读取 Run SSE，避免原生 EventSource 无法设置认证头。
   * 连接断开时由调用方根据最后序号重新调用以续读。
   */
  async consumeRunEvents(runId: string, options: RunEventStreamOptions): Promise<void> {
    const after = options.after ?? 0
    const query = new URLSearchParams({ after: String(after) })
    const response = await this.rawRequest(
      `/v1/runs/${encodeURIComponent(runId)}/events?${query.toString()}`,
      { signal: options.signal, headers: { Accept: 'text/event-stream' } },
    )
    if (!response.body) {
      throw new GatewayConnectionError('Gateway returned an empty SSE body', 'SSE_EMPTY_BODY')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = 'message'
    let eventId = ''
    let dataLines: string[] = []
    let lastSeq = after

    const dispatch = () => {
      if (dataLines.length === 0) return
      const rawData = dataLines.join('\n')
      let parsed: unknown
      try {
        parsed = JSON.parse(rawData)
      } catch {
        throw new GatewayConnectionError('Gateway emitted invalid SSE JSON', 'SSE_INVALID_JSON')
      }
      const event = parseRunEvent(parsed, runId, eventName, eventId)
      if (event.seq <= lastSeq) {
        eventName = 'message'
        eventId = ''
        dataLines = []
        return
      }
      lastSeq = event.seq
      options.onEvent(event)
      eventName = 'message'
      eventId = ''
      dataLines = []
    }

    const processLine = (line: string) => {
      if (line === '') {
        dispatch()
      } else if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim()
      } else if (line.startsWith('id:')) {
        eventId = line.slice('id:'.length).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart())
      }
    }

    while (true) {
      const chunk = await reader.read()
      buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        processLine(line)
      }
      if (chunk.done) {
        // SSE 发送方通常以空行结束事件，但兼容最后一行没有换行符的实现。
        if (buffer.length > 0) {
          processLine(buffer)
          buffer = ''
        }
        dispatch()
        return
      }
    }
  }

  /** 读取服务端受理队列；正文只包含尚未送达的输入。 */
  async getSessionInputs(sessionId: string, signal?: AbortSignal): Promise<SessionInputSnapshot> {
    return (await this.request<{ queue: SessionInputSnapshot }>(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs`, { signal })).queue
  }
  /** 获取当前渠道会话可选的同步目标，地址以提交时服务端复核为准。 */
  async getSessionReplyTargets(sessionId: string, signal?: AbortSignal): Promise<readonly WebReplyTarget[]> {
    return (await this.request<{ targets: WebReplyTarget[] }>(`/v1/sessions/${encodeURIComponent(sessionId)}/reply-targets`, { signal })).targets
  }
  /** 持久提交一条消息；只有渠道会话可额外指定一个目标收件。 */
  submitSessionInput(sessionId: string, input: SubmitWebSessionInput, key: string): Promise<SessionInputResponse> {
    return this.request(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(input) })
  }
  /** 按 revision 编辑尚未送达的输入，渠道会话仅允许原 Web 操作者修改。 */
  async editSessionInput(sessionId: string, ref: string, input: EditSessionInputRequest): Promise<SessionInputSnapshot> {
    return (await this.request<{ queue: SessionInputSnapshot }>(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(ref)}`, { method: 'POST', body: JSON.stringify(input) })).queue
  }
  async cancelSessionInput(sessionId: string, ref: string, revision: number): Promise<SessionInputSnapshot> {
    return (await this.request<{ queue: SessionInputSnapshot }>(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(ref)}`, { method: 'DELETE', body: JSON.stringify({ revision }) })).queue
  }
  async steerSessionInput(sessionId: string, ref: string, input: SteerSessionInputRequest): Promise<SessionInputSnapshot> {
    return (await this.request<{ queue: SessionInputSnapshot }>(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(ref)}/steer`, { method: 'POST', body: JSON.stringify(input) })).queue
  }
  async resumeSessionInputs(sessionId: string): Promise<SessionInputSnapshot> {
    return (await this.request<{ queue: SessionInputSnapshot }>(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs/resume`, { method: 'POST' })).queue
  }

  /** 同一会话的有界全量快照流；断线后重新连接即取得当前状态，不重放业务输入。 */
  async consumeSessionInputs(sessionId: string, onSnapshot: (snapshot: SessionInputSnapshot) => void, signal?: AbortSignal): Promise<void> {
    const response = await this.rawRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/inputs`, { signal, headers: { Accept: 'text/event-stream' } })
    if (!response.body) throw new GatewayConnectionError('Gateway returned an empty SSE body', 'SSE_EMPTY_BODY')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const chunk = await reader.read()
        buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done })
        if (buffer.length > 32 * 1024 * 1024) throw new GatewayConnectionError('Session input snapshot exceeds limit', 'SSE_INVALID_JSON')
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
          if (!data) continue
          const value = JSON.parse(data) as SessionInputSnapshot
          if (value.sessionId !== sessionId || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.inputs) || value.inputs.length > 20) throw new GatewayConnectionError('Invalid session input snapshot', 'SSE_INVALID_JSON')
          onSnapshot(value)
        }
        if (chunk.done) return
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  }

  /** 免鉴权探测当前实例的认证模式与登录入口配置。 */
  getAuthMode(signal?: AbortSignal): Promise<AuthModeResponse> {
    return this.request<AuthModeResponse>('/v1/auth/mode', { auth: false, signal })
  }

  /** 使用用户名及密码登录，返回标准 HS256 JWT 与当前主体权限快照。 */
  login(input: LoginInput, signal?: AbortSignal): Promise<LoginResponse> {
    return this.request<LoginResponse>('/v1/auth/login', {
      method: 'POST',
      auth: false,
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 创建首个管理员并返回登录凭据；仅在实例未初始化时允许省略 Gateway Token。 */
  bootstrapAdmin(input: BootstrapAdminInput, signal?: AbortSignal): Promise<LoginResponse> {
    return this.request<LoginResponse>('/v1/auth/bootstrap', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 查询当前已认证主体的身份、角色与实时有效权限集合。 */
  async getCurrentUser(signal?: AbortSignal): Promise<AuthPrincipalView> {
    return (await this.request<{ principal: AuthPrincipalView }>('/v1/auth/me', { signal })).principal
  }

  /** 退出当前登录；revokeAll 为 true 时使当前用户所有已签发 JWT 立即失效。 */
  async logout(input: LogoutInput = {}): Promise<void> {
    await this.request<void>('/v1/auth/logout', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  /** 当前真实用户修改本人密码；服务端递增 token_version 并返回新 JWT 以保持本页在线。 */
  changeMyPassword(input: ChangeMyPasswordInput): Promise<ChangeMyPasswordResponse> {
    return this.request<ChangeMyPasswordResponse>('/v1/auth/password', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  }

  /** 活跃会话续期；服务端校验当前 JWT 后返回完整有效期的新凭据。 */
  renewSession(signal?: AbortSignal): Promise<RenewSessionResponse> {
    return this.request<RenewSessionResponse>('/v1/auth/session/renew', {
      method: 'POST',
      body: JSON.stringify({}),
      signal,
    })
  }

  /** 在线单向关闭 Web 端 Gateway Token 登录入口（立即生效并持久化，应急需修改 keiko.json 并重启）。 */
  disableGatewayTokenWebLogin(signal?: AbortSignal): Promise<AuthModeResponse> {
    return this.request<AuthModeResponse>('/v1/auth/gateway-token-web-login/disable', {
      method: 'POST',
      signal,
    })
  }

  /** 读取全量权限点与分组目录。 */
  getPermissions(signal?: AbortSignal): Promise<PermissionCatalogResponse> {
    return this.request<PermissionCatalogResponse>('/v1/permissions', { signal })
  }

  /** 列出全部角色及绑定人数。 */
  async listRoles(signal?: AbortSignal): Promise<RoleView[]> {
    return (await this.request<{ roles: RoleView[] }>('/v1/roles', { signal })).roles
  }

  /** 查询单个角色详情。 */
  async getRole(roleId: string, signal?: AbortSignal): Promise<RoleView> {
    return (await this.request<{ role: RoleView }>(`/v1/roles/${encodeURIComponent(roleId)}`, { signal })).role
  }

  /** 创建自定义角色。 */
  async createRole(input: CreateRoleInput): Promise<RoleView> {
    return (await this.request<{ role: RoleView }>('/v1/roles', {
      method: 'POST',
      body: JSON.stringify(input),
    })).role
  }

  /** 更新角色名称、说明或权限集合（支持 If-Match 乐观锁）。 */
  async updateRole(roleId: string, input: UpdateRoleInput, expectedRevision?: string): Promise<RoleView> {
    return (await this.request<{ role: RoleView }>(`/v1/roles/${encodeURIComponent(roleId)}`, {
      method: 'PUT',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(input),
    })).role
  }

  /** 删除自定义角色（支持 If-Match 乐观锁）。 */
  async deleteRole(roleId: string, expectedRevision?: string): Promise<void> {
    await this.request<void>(`/v1/roles/${encodeURIComponent(roleId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 列出全部内置用户。 */
  async listUsers(signal?: AbortSignal): Promise<UserView[]> {
    return (await this.request<{ users: UserView[] }>('/v1/users', { signal })).users
  }

  /** 查询单个用户详情。 */
  async getUser(userId: string, signal?: AbortSignal): Promise<UserView> {
    return (await this.request<{ user: UserView }>(`/v1/users/${encodeURIComponent(userId)}`, { signal })).user
  }

  /** 创建新用户并分配角色。 */
  async createUser(input: CreateUserInput): Promise<UserView> {
    return (await this.request<{ user: UserView }>('/v1/users', {
      method: 'POST',
      body: JSON.stringify(input),
    })).user
  }

  /** 更新用户用户名、昵称、启用状态或角色分配（支持 If-Match 乐观锁）。 */
  async updateUser(userId: string, input: UpdateUserInput, expectedRevision?: string): Promise<UserView> {
    return (await this.request<{ user: UserView }>(`/v1/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: ifMatchHeaders(expectedRevision),
      body: JSON.stringify(input),
    })).user
  }

  /** 管理员重置用户密码并立即使该用户旧 JWT 失效。 */
  async resetUserPassword(userId: string, input: ResetUserPasswordInput): Promise<UserView> {
    return (await this.request<{ user: UserView }>(`/v1/users/${encodeURIComponent(userId)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify(input),
    })).user
  }

  /** 强制下线指定用户全部设备上的已签发 JWT。 */
  async revokeUserSessions(userId: string): Promise<UserView> {
    return (await this.request<{ user: UserView }>(`/v1/users/${encodeURIComponent(userId)}/revoke-sessions`, {
      method: 'POST',
    })).user
  }

  /** 删除用户（支持 If-Match 乐观锁）。 */
  async deleteUser(userId: string, expectedRevision?: string): Promise<void> {
    await this.request<void>(`/v1/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: ifMatchHeaders(expectedRevision),
    })
  }

  /** 列出当前账号可见的自动化规则与实例默认 IANA 时区。 */
  listAutomations(query: ListAutomationsQuery = {}, signal?: AbortSignal): Promise<AutomationListResponse> {
    const params = new URLSearchParams()
    if (query.status) params.set('status', query.status)
    if (query.agentId) params.set('agentId', query.agentId)
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.createdBy) params.set('createdBy', query.createdBy)
    const suffix = params.toString() ? `?${params.toString()}` : ''
    return this.request<AutomationListResponse>(`/v1/automations${suffix}`, { signal })
  }

  /** 查询单条自动化规则详情。 */
  async getAutomation(automationId: string, signal?: AbortSignal): Promise<AutomationView> {
    return (await this.request<{ automation: AutomationView }>(
      `/v1/automations/${encodeURIComponent(automationId)}`,
      { signal },
    )).automation
  }

  /** 创建自动化规则；支持 Idempotency-Key 防重提交。 */
  async createAutomation(input: CreateAutomationInput, idempotencyKey?: string): Promise<AutomationView> {
    const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined
    return (await this.request<{ automation: AutomationView }>('/v1/automations', {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
    })).automation
  }

  /** 更新自动化规则（支持 If-Match 乐观锁）。 */
  async updateAutomation(
    automationId: string,
    input: UpdateAutomationInput,
    expectedRevision?: string,
  ): Promise<AutomationView> {
    return (await this.request<{ automation: AutomationView }>(
      `/v1/automations/${encodeURIComponent(automationId)}`,
      {
        method: 'PATCH',
        headers: ifMatchHeaders(expectedRevision),
        body: JSON.stringify(input),
      },
    )).automation
  }

  /** 启用自动化规则（支持高频二次确认与 If-Match 乐观锁）。 */
  async enableAutomation(
    automationId: string,
    input: EnableAutomationInput = {},
    expectedRevision?: string,
  ): Promise<AutomationView> {
    return (await this.request<{ automation: AutomationView }>(
      `/v1/automations/${encodeURIComponent(automationId)}/enable`,
      {
        method: 'POST',
        headers: ifMatchHeaders(expectedRevision),
        body: JSON.stringify(input),
      },
    )).automation
  }

  /** 暂停自动化规则（不中止已在途执行，支持 If-Match 乐观锁）。 */
  async pauseAutomation(automationId: string, expectedRevision?: string): Promise<AutomationView> {
    return (await this.request<{ automation: AutomationView }>(
      `/v1/automations/${encodeURIComponent(automationId)}/pause`,
      {
        method: 'POST',
        headers: ifMatchHeaders(expectedRevision),
        body: JSON.stringify({}),
      },
    )).automation
  }

  /** 归档自动化规则（要求无在途执行，支持 If-Match 乐观锁）。 */
  async archiveAutomation(automationId: string, expectedRevision?: string): Promise<AutomationView> {
    return (await this.request<{ automation: AutomationView }>(
      `/v1/automations/${encodeURIComponent(automationId)}/archive`,
      {
        method: 'POST',
        headers: ifMatchHeaders(expectedRevision),
        body: JSON.stringify({}),
      },
    )).automation
  }

  /** 删除非启用且无在途执行的自动化规则并清理全部关联会话与执行日志。 */
  deleteAutomation(automationId: string, expectedRevision?: string): Promise<DeleteAutomationResponse> {
    return this.request<DeleteAutomationResponse>(
      `/v1/automations/${encodeURIComponent(automationId)}`,
      {
        method: 'DELETE',
        headers: ifMatchHeaders(expectedRevision),
      },
    )
  }

  /** 手动立即执行一次自动化规则（不消耗一次性计划，不移动下次定时游标）。 */
  runAutomationNow(automationId: string, idempotencyKey?: string): Promise<RunAutomationNowResponse> {
    const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined
    return this.request<RunAutomationNowResponse>(
      `/v1/automations/${encodeURIComponent(automationId)}/run-now`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      },
    )
  }

  /** 停止排队中或运行中的单条自动化执行日志。 */
  async stopAutomationLog(automationId: string, logId: string): Promise<AutomationLogView> {
    return (await this.request<{ log: AutomationLogView }>(
      `/v1/automations/${encodeURIComponent(automationId)}/logs/${encodeURIComponent(logId)}/stop`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    )).log
  }

  /** 分页读取自动化规则的独立执行日志（不合并区间）。 */
  listAutomationLogs(
    automationId: string,
    options: { cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<AutomationLogListResponse> {
    const params = new URLSearchParams()
    if (options.cursor) params.set('cursor', options.cursor)
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    const suffix = params.toString() ? `?${params.toString()}` : ''
    return this.request<AutomationLogListResponse>(
      `/v1/automations/${encodeURIComponent(automationId)}/logs${suffix}`,
      { signal },
    )
  }

  /** 服务端校验并预览未来触发时间点与高频告警状态。 */
  previewAutomationSchedule(
    input: PreviewAutomationScheduleInput,
    signal?: AbortSignal,
  ): Promise<PreviewAutomationScheduleResponse> {
    return this.request<PreviewAutomationScheduleResponse>('/v1/automations/preview-schedule', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  /** 使用目标智能体模型执行无工具草稿描述优化，仅返回建议正文不改标题不保存。 */
  optimizeAutomationDraft(
    input: OptimizeAutomationDraftInput,
    signal?: AbortSignal,
  ): Promise<OptimizeAutomationDraftResponse> {
    return this.request<OptimizeAutomationDraftResponse>('/v1/automations/optimize-draft', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    })
  }

  private async request<T>(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<T> {
    const { auth = true, ...requestInit } = init
    const response = await this.rawRequest(path, { ...requestInit, auth })
    return this.readJsonResponse<T>(response)
  }

  /** JSON 接口只接受统一包络；非零业务码即使搭配 2xx 也不能作为成功数据。 */
  private async readJsonResponse<T>(response: Response): Promise<T> {
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new GatewayConnectionError('Gateway returned invalid JSON', 'GATEWAY_INVALID_JSON', response.status)
    }
    if (!isGatewayResponse(payload)) {
      throw new GatewayConnectionError('Gateway returned an incompatible response envelope', GATEWAY_ERROR_CODES.GATEWAY_PROTOCOL_MISMATCH, response.status)
    }
    if (!response.ok || payload.code !== 0) {
      const data = payload.data as GatewayErrorData | null
      throw new GatewayConnectionError(
        payload.msg || `Gateway request failed with HTTP ${response.status}`,
        getGatewayHttpErrorName(payload.code) ?? 'GATEWAY_HTTP_ERROR',
        response.status,
        data?.diagnostics,
        payload.code,
        data?.settingsRevision,
        data?.job,
        data?.extensionError,
        typeof data?.requestId === 'string' ? data.requestId : response.headers.get('X-Keiko-Request-Id') ?? undefined,
        typeof data?.operationId === 'string' ? data.operationId : undefined,
        typeof data?.currentRevision === 'string' ? data.currentRevision : undefined,
        Array.isArray(data?.unavailableAttachmentIds) ? data.unavailableAttachmentIds : undefined,
      )
    }
    return (payload.data === null ? undefined : payload.data) as T
  }

  private async rawRequest(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<Response> {
    const { auth = true, headers: inputHeaders, ...requestInit } = init
    const headers = new Headers(inputHeaders)
    if (requestInit.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
    headers.set('X-Keiko-Client', this.endpoint.clientId ?? 'web')
    if (auth) {
      let token: string | undefined
      try {
        token = await this.resolveGatewayToken()
      } catch (error) {
        throw new GatewayConnectionError(
          error instanceof Error ? error.message : 'Gateway credential provider failed',
          GATEWAY_ERROR_CODES.GATEWAY_CREDENTIALS_UNAVAILABLE,
        )
      }
      if (token) headers.set('Authorization', `Bearer ${token}`)
    }

    let response: Response
    try {
      response = await fetch(`${this.endpoint.baseUrl}${path}`, { ...requestInit, headers })
    } catch (error) {
      throw new GatewayConnectionError(
        error instanceof Error ? error.message : 'Gateway request failed',
      )
    }
    if (!response.ok) await this.readJsonResponse<never>(response)
    return response
  }

  private async resolveGatewayToken(): Promise<string | undefined> {
    if (this.endpoint.credentialProvider) {
      return this.endpoint.credentialProvider.getGatewayToken()
    }
    return this.endpoint.token
  }
}

/** SSE 元数据必须与完整 RunEvent 一致；格式错误时拒绝补造事件事实。 */
function parseRunEvent(value: unknown, runId: string, eventName: string, eventId: string): RunEvent {
  const event = value as Partial<RunEvent> | null
  if (!event || typeof event !== 'object' || Array.isArray(event) || event.runId !== runId ||
      !Number.isSafeInteger(event.seq) || Number(event.seq) <= 0 || String(event.seq) !== eventId ||
      event.type !== eventName || !(RUN_EVENT_TYPES as readonly unknown[]).includes(event.type) ||
      typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp)) || !Object.hasOwn(event, 'data')) {
    throw new GatewayConnectionError('Gateway emitted an invalid Run event', 'SSE_INVALID_EVENT')
  }
  return event as RunEvent
}

export const LOCAL_CLIENT_VERSION = '0.1.0'

/** 构造 RFC 9110 强 ETag 格式的 If-Match 请求头；缺失修订号时返回 undefined。 */
function ifMatchHeaders(revision: string | number | undefined): Record<string, string> | undefined {
  if (revision === undefined || revision === '') return undefined
  return { 'If-Match': `"${String(revision)}"` }
}
