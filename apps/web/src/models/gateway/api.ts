import {
  GatewayConnectionError,
  KeikoGatewayClient,
  type AutomationsSubscriptionHandlers,
  type BrowserStatusSubscriptionHandlers,
  type NotificationsSubscriptionHandlers,
  type SessionEventsSubscriptionOptions,
  type SessionOverviewSubscriptionHandlers,
} from '@keiko/gateway-client'
import { GATEWAY_ERROR_CODES, normalizeGatewayBasePath } from '@keiko/protocol/gateway'
import {
  broadcastAuthCleared,
  broadcastAuthUpdated,
  broadcastGatewayTokenWebLoginDisabled,
} from '../auth/auth-policy-sync.js'
import {
  applyGatewayCapabilities,
  gatewayCapabilitiesStore,
  markGatewayCapabilitiesError,
  resetGatewayCapabilities,
} from './capabilities-store.js'
import {
  clearStoredAuth,
  hasAnyStoredAuth,
  readStoredAuth,
  writeStoredAuth,
  type GatewayCredentialKind,
  type StoredGatewayAuth,
} from '../auth/credential-storage.js'
import type {
  AccessMode,
  Approval,
  ApprovalDecision,
  ContentReference,
  Project,
  CreateProjectInput,
  UpdateProjectInput,
  Run,
  RunEvent,
  RunHandle,
  SandboxCapabilitySummary,
  Session,
  SessionKey,
  VaultApprovalInput,
  VaultPasswordChangeInput,
  VaultView,
} from '@keiko/protocol/domain'
import type {
  AgentListResponse,
  AgentLocalSkillListResponse,
  AgentSummary,
  CreateSessionOptions,
  GatewayStatusResponse,
  GitStatus,
  GitStatusBatchResult,
  BatchGitDirectoriesInput,
  GlobalSkillListResponse,
  SessionListItem,
  SessionMessageView,
  SessionRouteResponse,
  SkillDetailResponse,
  SkillInstallCommitInput,
  SkillInstallCommitResponse,
  SkillInstallStageResponse,
  SkillInstallTarget,
  SkillListResponse,
  SkillSource,
  ConversationSnapshotInput,
  ConversationSnapshotResponse,
  SessionModelStatisticsResponse,
} from '@keiko/protocol/gateway'
import type {
  AgentConfigurationView,
  AgentInstructionsDocument,
  UpdateAgentInstructionsInput,
  AgentDeletionPreview, DeleteAgentInput, DeleteAgentResponse, JobSummary, JobListInput,
  CreateAgentInput,
  UpdateAgentConfigurationInput,
  SystemSettings,
  UpdateSystemSettingsInput,
  GatewayAccessView,
  UpdateGatewayAccessInput,
  KeikoUpdateCheckResult,
  KeikoUpdateStatus,
  ApplyKeikoUpdateInput,
  BackupExportInput,
  BackupStatusResponse,
  BackupUploadInitResponse,
  BackupRestoreInspectInput,
  BackupRestoreInspection,
  BackupRestoreApplyInput,
  ListSystemDirectoriesInput,
  SystemDirectoryList,
  CreateSystemDirectoryInput,
  CreateSystemDirectoryResult,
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
  ChannelAccountSummary,
  WecomChannelConfiguration,
  UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput,
  UpdateWecomChannelCredentialResult,
  CreateModelConfigInput,
  CreateModelProviderInput,
  DiscoveredModel,
  ModelConfigView,
  ModelProviderView,
  UpdateModelConfigInput,
  UpdateModelProviderInput,
  CreateMcpServerInput,
  McpOAuthFlowView,
  McpServerView,
  ReloadMcpServersResult,
  StartMcpOAuthResult,
  CompleteMcpOAuthInput,
  CompleteMcpOAuthResult,
  DisconnectMcpOAuthResult,
  UpdateMcpServerInput,
  MemoryRecallAudit, RecallGetInput, MemoryFragment, HistorySearchInput, HistoryGetInput, HistorySearchResult, HistoryFragment, RecallSearchInput, RecallSearchResult, MemoryExplainInput, MemoryExplanation, CreateCurationInput, ApplyCurationInput, CurationJobSummary,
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
import type { McpToolDescriptor } from '@keiko/protocol/domain'

export interface DesktopGatewayRuntimeConfig {
  baseUrl?: string
  token?: string
  /** Local 模式由原生 Desktop 宿主注入的幂等操作；Web UI 不直接执行系统服务命令。 */
  ensureRunning?: () => void | Promise<void>
  mode?: 'local' | 'remote'
}

const runtimeConfig = (globalThis as typeof globalThis & {
  __KEIKO_GATEWAY__?: DesktopGatewayRuntimeConfig
}).__KEIKO_GATEWAY__

/** Gateway 页面注入的公开挂载路径；独立 Web 与开发页面默认使用根路径。 */
export const webBasePath = normalizeGatewayBasePath(document.querySelector<HTMLMetaElement>('meta[name="keiko-base-path"]')?.content)
/** 当前客户端使用的 Gateway 地址；同源部署沿用页面前缀，显式地址须包含远端前缀。 */
export const gatewayBaseUrl = (runtimeConfig?.baseUrl ?? import.meta.env.VITE_KEIKO_GATEWAY_URL ??
  (webBasePath === '/' ? '' : webBasePath)).replace(/\/+$/, '')
/** 当前客户端绑定的完整 Gateway 基地址；仅用于请求基址、桌面同源校验与历史遗留键清理。 */
const gatewayAddress = new URL(gatewayBaseUrl || '/', window.location.href).href.replace(/\/$/, '')
const legacySessionTokenKey = `keiko.gateway.token.v2:${gatewayAddress}`
const runtimeLogoutStorageKey = `keiko.gateway.logged-out.v2:${gatewayAddress}`
let gatewayInstanceId: string | undefined
let pendingAuthInstanceId: string | undefined
let gatewayHomeDirectory: string | null = null
let extensionDocumentUsed = false
let runtimeLoggedOut = typeof location !== 'undefined' && new URL(location.href).searchParams.get('keiko_logout') === '1'
try {
  runtimeLoggedOut ||= globalThis.sessionStorage?.getItem(runtimeLogoutStorageKey) === 'true'
} catch { /* 存储禁用时只使用本页内存凭据。 */ }
const runtimeToken = normalizeToken(runtimeConfig?.token)
/** 当前页面使用的内存凭据；常规 Web 与开发环境统一在启动探测 `/v1/auth/mode` 后按 instanceId 载入。 */
let gatewayToken: string | undefined = !runtimeLoggedOut && runtimeToken ? runtimeToken : undefined
let gatewayCredentialKind: GatewayCredentialKind | undefined = gatewayToken ? 'gateway-token' : undefined
let gatewayUserId: string | undefined
let gatewaySessionExpiresAt: string | undefined
// 认证凭据或有效期变更通知；续期调度器依赖它在登录、续签、跨标签页同步与清理后重排定时器。
const gatewaySessionListeners = new Set<() => void>()

/** 清理当前连接凭据的选项。 */
export interface ClearGatewayTokenOptions {
  /** 是否同时移除本地持久化凭据；被动响应跨标签页退出通知时传 false，默认 true。 */
  readonly clearStorage?: boolean
  /** 指定要清理的持久实例 ID；默认使用当前已绑定或待校验的实例 ID。 */
  readonly instanceId?: string
  /** 仅当本地存储和内存仍持有该 Token 时才清理（CAS，防止晚到 401 误删刚续签的新 JWT）。 */
  readonly expectedToken?: string
  /** 仅当凭据类型匹配时才清理（如禁用 Web Token 登录时仅清理 gateway-token）。 */
  readonly expectedKind?: GatewayCredentialKind
  /** 是否向同一 instanceId 的其他标签页广播退出登录事件，默认 false。 */
  readonly broadcastClear?: boolean
}

/** 首次扩展导入前须已认证并固定本页面的实例身份；其他页面可以连接同源的不同实例。 */
export function markExtensionDocumentUsed(): void {
  if (!gatewayInstanceId) throw new Error('EXTENSION_CLIENT_CONTEXT_REQUIRED：请先认证并确认 Gateway 实例身份')
  extensionDocumentUsed = true
}

/** 仅返回本页面通过认证状态接口确认的实例 ID；连接前不读取其他页面的归属记录。 */
export function getGatewayInstanceId(): string | undefined {
  return gatewayInstanceId
}

/** 返回当前标签页绑定的完整 Gateway 基地址（含协议、主机、端口与规范化基础路径）。 */
export function getGatewayAddress(): string {
  return gatewayAddress
}

/** 返回最近一次 Gateway 状态响应提供的宿主机用户主目录真实路径（`~`）。 */
export function getGatewayHomeDirectory(): string | null {
  return gatewayHomeDirectory
}

/** 已验证的 Gateway 是否公开托管浏览器 API；宿主能否启动由浏览器状态单独报告。 */
export function isManagedBrowserAvailable(): boolean { return gatewayCapabilitiesStore.getState().managedBrowser }

/** 已连接的 Gateway 是否提供经过认证的工作区终端。 */
export function isTerminalAvailable(): boolean { return gatewayCapabilitiesStore.getState().terminal }

/** 未确认网关支持时不降级发送带标签的消息。 */
export function isInlineCommandsAvailable(): boolean { return gatewayCapabilitiesStore.getState().inlineCommands }

/** 发送或编辑前检查新旧快照；旧网关不接受位置字段，禁止去掉坐标后重发。 */
export function assertInlineReferencesAvailable(next?: readonly ContentReference[], previous?: readonly ContentReference[]): void {
  if (!gatewayCapabilitiesStore.getState().inlineReferences && (next?.[0]?.offset !== undefined || previous?.[0]?.offset !== undefined)) {
    throw new Error('当前 Gateway 不支持行内引用，请先升级 Gateway')
  }
}

/** 卡片实施只使用专用入口；未确认支持时仍允许预览。 */
export function isPlanImplementationAvailable(): boolean { return gatewayCapabilitiesStore.getState().planImplementation }

/** 已验证的 Gateway 是否支持控制面实时消息通知频道。 */
export function isNotificationsStreamAvailable(): boolean { return gatewayCapabilitiesStore.getState().notificationsStream }

/** 已验证的 Gateway 是否启用自动化管理能力。 */
export function isAutomationsAvailable(): boolean { return gatewayCapabilitiesStore.getState().automations }

function rememberGatewayStatus(status: GatewayStatusResponse): void {
  bindGatewayInstance(status.instanceId)
  if (status.homeDirectory) gatewayHomeDirectory = status.homeDirectory
  applyGatewayCapabilities(status)
}

/** 页面只属于一个持久实例；同地址切换到其他实例时清除当前实例凭据并重建整个文档。 */
function bindGatewayInstance(instanceId: string): void {
  if (typeof instanceId !== 'string' || !instanceId.trim()) throw new Error('Gateway 未返回有效的实例身份')
  if (gatewayInstanceId && gatewayInstanceId !== instanceId) {
    if (!clearGatewayToken({ clearStorage: false })) window.location.reload()
    throw new Error('EXTENSION_CLIENT_CONTEXT_REQUIRED：Gateway 实例已变化，正在重建连接页面')
  }
  gatewayInstanceId = instanceId
  pendingAuthInstanceId = instanceId
}

/** Web 共用的客户端；每次 HTTP/SSE 请求读取当前 Token，不将凭据写入 URL。 */
export const gatewayClient = new KeikoGatewayClient({
  baseUrl: gatewayBaseUrl,
  credentialProvider: { getGatewayToken: () => gatewayToken },
  clientId: 'web',
})

/** 读取内存中的当前 Token；未注入或尚未连接时返回 undefined。 */
export function getGatewayToken(): string | undefined {
  return gatewayToken
}

/** 返回当前内存凭据的类型（用户 JWT 或 Gateway Token）；未连接时返回 undefined。 */
export function getGatewayCredentialKind(): GatewayCredentialKind | undefined {
  return gatewayCredentialKind
}

/** 返回当前账号登录凭据的到期时间；Gateway Token 或未连接时返回 undefined。 */
export function getGatewaySessionExpiresAt(): string | undefined {
  return gatewayCredentialKind === 'user' ? gatewaySessionExpiresAt : undefined
}

/** 订阅当前实例凭据与有效期变化；返回取消订阅函数。 */
export function subscribeGatewaySessionChanged(listener: () => void): () => void {
  gatewaySessionListeners.add(listener)
  return () => { gatewaySessionListeners.delete(listener) }
}

/** 在凭据或有效期变化后通知监听方；单个监听器异常不得阻断认证主流程。 */
function notifyGatewaySessionChanged(): void {
  for (const listener of [...gatewaySessionListeners]) {
    try { listener() } catch { /* 续期调度异常不得影响认证状态更新。 */ }
  }
}

/** 本地 expiresAt 缺失或损坏时从 JWT payload 读取 exp 兜底，仅用于续期排程。 */
function resolveUserExpiresAt(token: string, expiresAt?: string): string | undefined {
  if (expiresAt && Number.isFinite(Date.parse(expiresAt))) return expiresAt
  const segment = token.split('.')[1]
  if (!segment) return undefined
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const payload = JSON.parse(globalThis.atob(padded)) as { exp?: unknown }
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return new Date(payload.exp * 1000).toISOString()
    }
  } catch { /* 非标准 JWT 时交由调用方在连接后触发一次续签。 */ }
  return undefined
}

/** 仅在内存仍持有发起请求时的旧凭据时写入续期结果，防止迟到响应覆盖改密或跨标签页新凭据。 */
function adoptUserSession(
  instanceId: string,
  token: string,
  expiresAt: string,
  userId: string | undefined,
): void {
  gatewayToken = token
  gatewayCredentialKind = 'user'
  gatewayUserId = userId ?? gatewayUserId
  const resolvedExpiresAt = resolveUserExpiresAt(token, expiresAt)
  gatewaySessionExpiresAt = resolvedExpiresAt
  writeStoredAuth(instanceId, {
    kind: 'user',
    token,
    ...(resolvedExpiresAt ? { expiresAt: resolvedExpiresAt } : {}),
    ...(gatewayUserId ? { userId: gatewayUserId } : {}),
  })
  gatewayClient.reconnectEventStream()
  notifyGatewaySessionChanged()
}

/** 记录当前已认证用户主体的 userId，供本人改密续签同步使用。 */
export function rememberAuthenticatedPrincipal(principal: AuthPrincipalView | null): void {
  if (principal?.kind === 'user') {
    gatewayCredentialKind = 'user'
    gatewayUserId = principal.userId
  } else if (principal?.kind === 'gateway-token') {
    gatewayCredentialKind = 'gateway-token'
    gatewayUserId = undefined
  }
}

/** 检测当前浏览器源中是否存在至少一条未过期的持久化登录凭据（用于网关重启瞬断重连判断）。 */
export function hasPersistentAuth(): boolean {
  return hasAnyStoredAuth()
}

/**
 * 按持久 instanceId 从本地存储载入登录凭据到内存。
 * 当实例尚未初始化或服务端未开启 Web 端应急 Gateway Token 登录时，自动移除本地残留的 gateway-token 并返回 false。
 */
export function activateStoredAuth(instanceId: string | undefined, mode?: AuthModeResponse): boolean {
  const normalizedId = normalizeToken(instanceId)
  if (!normalizedId) return false
  const stored = readStoredAuth(normalizedId)
  if (!stored) return false

  if (stored.kind === 'gateway-token' && mode && (!mode.initialized || !mode.allowGatewayTokenWebLogin)) {
    clearStoredAuth(normalizedId, { expectedKind: 'gateway-token' })
    return false
  }

  gatewayToken = stored.token
  gatewayCredentialKind = stored.kind
  gatewayUserId = stored.userId
  gatewaySessionExpiresAt = stored.kind === 'user' ? resolveUserExpiresAt(stored.token, stored.expiresAt) : undefined
  pendingAuthInstanceId = normalizedId
  notifyGatewaySessionChanged()
  return true
}

/** 仅清理指定实例本地已禁用的 gateway-token，绝不影响用户密码登录 JWT。 */
export function clearDisabledGatewayTokenAuth(instanceId: string | undefined): boolean {
  const normalizedId = normalizeToken(instanceId ?? gatewayInstanceId ?? pendingAuthInstanceId)
  const removed = normalizedId
    ? clearStoredAuth(normalizedId, { expectedKind: 'gateway-token' })
    : false
  if (gatewayCredentialKind === 'gateway-token') {
    gatewayToken = undefined
    gatewayCredentialKind = undefined
    gatewayUserId = undefined
    gatewaySessionExpiresAt = undefined
    pendingAuthInstanceId = undefined
    gatewayClient.disconnectEventStream()
    notifyGatewaySessionChanged()
  }
  return removed
}

/** 将本地存储中的有效凭据应用于当前内存；仅在 Token、类型、用户或有效期变化时通知并重连。 */
function applyStoredCredential(targetInstanceId: string, stored: StoredGatewayAuth): boolean {
  const nextExpiresAt = stored.kind === 'user' ? resolveUserExpiresAt(stored.token, stored.expiresAt) : undefined
  const nextUserId = stored.kind === 'user' ? stored.userId : undefined
  const changed = stored.token !== gatewayToken ||
    stored.kind !== gatewayCredentialKind ||
    nextUserId !== gatewayUserId ||
    nextExpiresAt !== gatewaySessionExpiresAt
  if (!changed) return false
  gatewayToken = stored.token
  gatewayCredentialKind = stored.kind
  gatewayUserId = nextUserId
  gatewaySessionExpiresAt = nextExpiresAt
  pendingAuthInstanceId = targetInstanceId
  gatewayClient.reconnectEventStream()
  notifyGatewaySessionChanged()
  return true
}

/** 从本地持久化存储同步当前实例最新用户 JWT（用于同实例其他标签页改密后的无缝续签）。 */
export function syncUserAuthFromStorage(expectedUserId?: string): boolean {
  const targetInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (!targetInstanceId) return false
  const stored = readStoredAuth(targetInstanceId)
  if (!stored || stored.kind !== 'user') return false
  if (expectedUserId && stored.userId && stored.userId !== expectedUserId) return false
  return applyStoredCredential(targetInstanceId, stored)
}

/** 同步当前实例本地存储中最新的有效凭据；用于认证失败恢复时复用其他标签页刚写入的 Token。 */
export function syncLatestStoredAuth(expectedUserId?: string): boolean {
  const targetInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (!targetInstanceId) return false
  const stored = readStoredAuth(targetInstanceId)
  if (!stored) return false
  if (stored.kind === 'user' && expectedUserId && stored.userId && stored.userId !== expectedUserId) return false
  return applyStoredCredential(targetInstanceId, stored)
}

/** 验证 Gateway Token 后启用并按 instanceId 持久化；验证失败不写入、不覆盖已有凭据。 */
export async function connectGateway(token: string): Promise<void> {
  if (extensionDocumentUsed) {
    clearGatewayToken({ clearStorage: false })
    throw new Error('EXTENSION_CLIENT_CONTEXT_REQUIRED：正在重建连接页面')
  }
  const normalizedToken = token.trim()
  if (!normalizedToken) throw new Error('请输入 Gateway token')
  const status = await new KeikoGatewayClient({
    baseUrl: gatewayBaseUrl,
    token: normalizedToken,
    clientId: 'web',
  }).status()
  rememberGatewayStatus(status)
  gatewayToken = normalizedToken
  gatewayCredentialKind = 'gateway-token'
  gatewayUserId = undefined
  gatewaySessionExpiresAt = undefined
  clearLogoutMarkers()
  writeStoredAuth(status.instanceId, {
    kind: 'gateway-token',
    token: normalizedToken,
  })
  notifyGatewaySessionChanged()
}

/** 清除当前连接凭据；不会停止 Gateway 或取消服务端任务。 */
export function clearGatewayToken(options: ClearGatewayTokenOptions = {}): boolean {
  const expectedToken = normalizeToken(options.expectedToken)
  const expectedKind = options.expectedKind
  const targetInstanceId = normalizeToken(options.instanceId ?? gatewayInstanceId ?? pendingAuthInstanceId)

  const matchesMemoryToken = !expectedToken || gatewayToken === expectedToken
  const matchesMemoryKind = !expectedKind || gatewayCredentialKind === expectedKind

  // 若内存已切换为更新的凭据（如其他标签页刚完成改密续签），忽略迟到旧请求的清理。
  if (!matchesMemoryToken || !matchesMemoryKind) {
    return false
  }

  if (options.clearStorage !== false && targetInstanceId) {
    if (expectedToken) {
      const stored = readStoredAuth(targetInstanceId)
      // 存储中已写入其他凭据时不得清理存储，也不得把本页仍在使用的旧凭据清空后留下无人接管的状态。
      if (stored && stored.token !== expectedToken) {
        return false
      }
    }
    clearStoredAuth(targetInstanceId, {
      expectedToken,
      expectedKind,
    })
  }

  gatewayToken = undefined
  gatewayCredentialKind = undefined
  gatewayUserId = undefined
  gatewaySessionExpiresAt = undefined
  gatewayHomeDirectory = null
  resetGatewayCapabilities()
  pendingAuthInstanceId = undefined
  gatewayClient.disconnectEventStream()
  notifyGatewaySessionChanged()
  clearLegacySessionToken()
  if (runtimeToken) {
    try {
      globalThis.sessionStorage?.setItem(runtimeLogoutStorageKey, 'true')
    } catch {
      // 存储不可用时依赖重载参数阻止嵌入式宿主静态 Token 重连。
    }
  }
  if (options.broadcastClear && targetInstanceId) {
    broadcastAuthCleared({ instanceId: targetInstanceId })
  }
  if (extensionDocumentUsed) {
    // 旧文档不能展示、验证或保存下一连接凭据；清理超时也不回退到原文档。
    const disconnectedUrl = new URL(window.location.href)
    if (runtimeToken) disconnectedUrl.searchParams.set('keiko_logout', '1')
    else disconnectedUrl.searchParams.delete('keiko_logout')
    window.location.replace(disconnectedUrl.href)
    return true
  }
  return false
}

/** 仅将稳定鉴权错误识别为需要重新登录，网络故障与 403 权限不足不清除凭据。 */
export function isGatewayAuthenticationError(error: unknown): boolean {
  return error instanceof GatewayConnectionError && (
    error.code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED ||
    error.code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID
  )
}

/** 认证失败恢复结果；recovered 表示当前最新凭据有效，logged-out 表示已按 CAS 清理并需要重新登录。 */
export type AuthRecoveryResult =
  | { readonly status: 'recovered'; readonly principal?: AuthPrincipalView }
  | { readonly status: 'ignored' }
  | { readonly status: 'logged-out' }
  | { readonly status: 'unreachable' }

/** 恢复选项；failedToken 用于忽略迟到旧请求的 401，expectedUserId 限制只采纳同一用户的本地新凭据。 */
export interface RecoverAuthenticationOptions {
  readonly failedToken?: string
  readonly expectedUserId?: string
}

let authRecoveryInFlight: Promise<AuthRecoveryResult> | undefined

/**
 * 认证失败自愈：合并并发失败，先同步本地最新凭据并用 /v1/auth/me 验证，确认失效后才按 CAS 清理。
 * 网络不可达时保留凭据交由外层重连；任何路径都不会用旧 Token 误删其他标签页刚写入的新凭据。
 */
export function recoverAuthentication(options: RecoverAuthenticationOptions = {}): Promise<AuthRecoveryResult> {
  const currentToken = gatewayToken
  if (options.failedToken && currentToken && currentToken !== options.failedToken) {
    return Promise.resolve({ status: 'ignored' })
  }
  if (authRecoveryInFlight) return authRecoveryInFlight

  const run = (async (): Promise<AuthRecoveryResult> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      syncLatestStoredAuth(options.expectedUserId)
      const token = gatewayToken
      if (!token) return { status: 'logged-out' }
      let principal: AuthPrincipalView
      try {
        principal = await getCurrentUser()
      } catch (error) {
        if (!isGatewayAuthenticationError(error)) return { status: 'unreachable' }
        // 验证期间本页凭据已被续签/同步替换时重新验证最新凭据，避免误清。
        if (gatewayToken !== token) continue
        if (syncLatestStoredAuth(options.expectedUserId) && gatewayToken !== token) continue
        if (gatewayToken !== token) continue
        clearGatewayToken({ expectedToken: token })
        if (gatewayToken !== token) return { status: 'logged-out' }
        // 存储中同时出现更新凭据时 clear 会保留内存；同步后继续验证最新凭据。
        if (syncLatestStoredAuth(options.expectedUserId) && gatewayToken !== token) continue
        return { status: 'unreachable' }
      }
      if (gatewayToken !== token) continue
      gatewayClient.reconnectEventStream()
      return { status: 'recovered', principal }
    }
    const token = gatewayToken
    if (!token) return { status: 'logged-out' }
    clearGatewayToken({ expectedToken: token })
    return gatewayToken === token ? { status: 'unreachable' } : { status: 'logged-out' }
  })()
  authRecoveryInFlight = run
  void run.finally(() => {
    if (authRecoveryInFlight === run) authRecoveryInFlight = undefined
  })
  return run
}

/** 识别 403 权限不足错误；页面应提示无权限并保持当前登录态，不退回登录页。 */
export function isGatewayPermissionError(error: unknown): boolean {
  return error instanceof GatewayConnectionError && (
    error.code === GATEWAY_ERROR_CODES.PERMISSION_DENIED ||
    (error.status === 403 && error.code !== 'FORBIDDEN_CORS')
  )
}

function clearLogoutMarkers(): void {
  const connectedUrl = new URL(window.location.href)
  if (connectedUrl.searchParams.has('keiko_logout')) {
    connectedUrl.searchParams.delete('keiko_logout')
    window.history.replaceState(window.history.state, '', connectedUrl)
  }
  clearLegacySessionToken()
  try {
    globalThis.sessionStorage?.removeItem(runtimeLogoutStorageKey)
  } catch {
    // 忽略存储受限异常。
  }
}

function clearLegacySessionToken(): void {
  try {
    globalThis.sessionStorage?.removeItem(legacySessionTokenKey)
  } catch {
    // 忽略存储受限异常。
  }
}

function normalizeToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * 在 Desktop 初始化连接前确保 Local Gateway 可用。
 * Remote 模式不启动本地服务；未注入宿主能力时按普通 Web 客户端处理。
 */
export async function prepareGatewayConnection(
  config: DesktopGatewayRuntimeConfig | undefined = runtimeConfig,
): Promise<void> {
  if (config?.mode === 'remote') return
  await config?.ensureRunning?.()
}

/** 检查 Gateway 进程和就绪状态。 */
export function checkHealth(): Promise<{ status: string; service: string; ready: boolean }> {
  return gatewayClient.health()
}

/** 获取认证状态并核对本页面的持久实例归属；实例变化要求重建文档。 */
export async function getGatewayStatus(signal?: AbortSignal): Promise<GatewayStatusResponse> {
  try {
    const status = await gatewayClient.status(signal)
    rememberGatewayStatus(status)
    return status
  } catch (error) {
    if (!signal?.aborted) {
      markGatewayCapabilitiesError(error instanceof Error ? error.message : '无法读取 Gateway 状态')
    }
    throw error
  }
}

/** 列出指定会话已提交的通用/沙盒文件附件（含上传文件、MCP 数据集、脚本与报告）。 */
export function listSessionFiles(
  sessionId: string,
  signal?: AbortSignal,
): Promise<readonly import('@keiko/protocol/domain').FileAttachment[]> {
  return gatewayClient.listSessionFiles(sessionId, signal)
}

/** 向指定会话上传数据文件（供沙盒 /inputs/ 只读分析）。 */
export function uploadSessionFile(
  sessionId: string,
  file: Blob,
  fileName: string,
  options?: { idempotencyKey?: string; signal?: AbortSignal },
): Promise<import('@keiko/protocol/domain').FileAttachment> {
  return gatewayClient.uploadSessionFile(sessionId, file, fileName, options)
}

/** 下载指定会话已提交的文件附件二进制内容。 */
export function downloadSessionFile(sessionId: string, fileId: string, signal?: AbortSignal): Promise<Blob> {
  return gatewayClient.downloadSessionFile(sessionId, fileId, signal)
}

/** 读取 Gateway 版本与持久化更新偏好，不访问发布源。 */
export function getSystemSettings(signal?: AbortSignal): Promise<SystemSettings> {
  return gatewayClient.getSystemSettings(signal)
}

/** 重新执行服务端本地沙盒隔离自检，并热更新全页共享的沙盒能力状态。 */
export async function probeSandboxCapabilities(signal?: AbortSignal): Promise<SandboxCapabilitySummary> {
  const sandbox = await gatewayClient.probeSandboxCapabilities(signal)
  gatewayCapabilitiesStore.setState((current) => ({
    ...current,
    phase: 'ready',
    error: null,
    platform: sandbox.platform,
    sandbox,
    sandboxDeclared: true,
  }))
  void gatewayClient.status(signal).then(rememberGatewayStatus).catch(() => undefined)
  return sandbox
}

/** 获取当前连接实例的网络访问设置。 */
export function getGatewayAccess(signal?: AbortSignal): Promise<GatewayAccessView> {
  return gatewayClient.getGatewayAccess(signal)
}

/** 保存下次启动使用的规范对外地址。 */
export function updateGatewayAccess(input: UpdateGatewayAccessInput, expectedRevision: string): Promise<GatewayAccessView> {
  return gatewayClient.updateGatewayAccess(input, expectedRevision)
}

/** 保存系统更新通道；失败不改变页面当前已确认的设置，携带 expectedRevision 时发送 If-Match。 */
export function updateSystemSettings(
  input: UpdateSystemSettingsInput,
  signal?: AbortSignal,
  expectedRevision?: string,
): Promise<SystemSettings> {
  return gatewayClient.updateSystemSettings(input, signal, expectedRevision)
}

/** 手动查询服务端已保存通道的最新版本。 */
export function checkForUpdates(signal?: AbortSignal): Promise<KeikoUpdateCheckResult> {
  return gatewayClient.checkForUpdates(signal)
}

/** 查询或恢复最近一次页面更新，不以网络断开推断更新失败。 */
export function getUpdateStatus(signal?: AbortSignal): Promise<KeikoUpdateStatus> {
  return gatewayClient.getUpdateStatus(signal)
}

/** 使用同一幂等键与目标快照重试响应未知的提交；服务端不接收任意命令参数。 */
export function applyUpdate(idempotencyKey: string, input: ApplyKeikoUpdateInput, signal?: AbortSignal): Promise<KeikoUpdateStatus> {
  return gatewayClient.applyUpdate(idempotencyKey, input, signal)
}

/** 从 Gateway 读取已授权目录的 Git 状态，切换目录时可取消请求。 */
export function getGitStatus(agentId: string, path: string, signal?: AbortSignal, access?: import('@keiko/protocol/gateway').DirectoryAccessContext): Promise<GitStatus> {
  return gatewayClient.getGitStatus(agentId, path, signal, access)
}

/** 批量读取多个已授权目录的只读 Git 状态，切换上下文时可取消请求。 */
export function getGitStatusBatch(input: BatchGitDirectoriesInput, signal?: AbortSignal): Promise<GitStatusBatchResult> {
  return gatewayClient.getGitStatusBatch(input, signal)
}

/** 查询可归组会话的项目。 */
export function listProjects(agentId?: string): Promise<Project[]> {
  return gatewayClient.listProjects(agentId)
}

/** 登记已有项目目录，项目归属在新建会话时指定。 */
export function createProject(input: CreateProjectInput): Promise<Project> {
  return gatewayClient.createProject(input)
}

/** 读取单个项目资料及最新 revision。 */
export function getProject(projectId: string): Promise<Project> {
  return gatewayClient.getProject(projectId)
}

/** 仅修改传入字段，服务端负责目录和引用约束；携带 expectedRevision 时发送 If-Match。 */
export function updateProject(projectId: string, input: UpdateProjectInput, expectedRevision?: string): Promise<Project> {
  return gatewayClient.updateProject(projectId, input, expectedRevision)
}

/** 删除项目资料及归属会话；会话仍在执行时由服务端拒绝。不删除本地文件夹。 */
export function deleteProject(projectId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteProject(projectId, expectedRevision)
}

/** 从 Gateway 加载可选择的智能体及默认目标。 */
export function listAgents(): Promise<AgentListResponse> {
  return gatewayClient.listAgents()
}

/** 在线创建智能体，省略配置时继承应用默认值。 */
export function createAgent(input: CreateAgentInput): Promise<AgentConfigurationView> {
  return gatewayClient.createAgent(input)
}

/** 读取智能体的有效结构化配置，供编辑表单使用。 */
export function getAgentConfiguration(agentId: string): Promise<AgentConfigurationView> {
  return gatewayClient.getAgentConfiguration(agentId)
}

/** 仅更新表单中实际修改的字段，成功后供后续任务使用；携带 expectedRevision 时发送 If-Match。 */
export function updateAgentConfiguration(
  agentId: string,
  input: UpdateAgentConfigurationInput,
  expectedRevision?: string,
): Promise<AgentConfigurationView> {
  return gatewayClient.updateAgentConfiguration(agentId, input, expectedRevision)
}

/** 读取智能体默认工作约定的完整 Markdown 和版本。 */
export function getAgentInstructions(agentId: string, signal?: AbortSignal): Promise<AgentInstructionsDocument> {
  return gatewayClient.getAgentInstructions(agentId, signal)
}

/** 按读取版本保存默认工作约定，失败由编辑器保留草稿。 */
export function updateAgentInstructions(agentId: string, input: UpdateAgentInstructionsInput): Promise<AgentInstructionsDocument> {
  return gatewayClient.updateAgentInstructions(agentId, input)
}

/** 移除无引用的非默认智能体配置，保留其磁盘数据。 */
export function deleteAgent(agentId: string, input: DeleteAgentInput): Promise<DeleteAgentResponse> {
  return gatewayClient.deleteAgent(agentId, input)
}
export function getAgentDeletionPreview(agentId: string): Promise<AgentDeletionPreview> { return gatewayClient.getAgentDeletionPreview(agentId) }
export function listJobs(input: JobListInput = {}) { return gatewayClient.listJobs(input) }
export function getJob(id: string): Promise<JobSummary> { return gatewayClient.getJob(id) }
export function retryJob(id: string): Promise<JobSummary> { return gatewayClient.retryJob(id) }
export function findAgentDeletion(agentId: string, key: string): Promise<JobSummary | null> { return gatewayClient.findAgentDeletion(agentId, key) }

/** 查询当前目录的技能预览；省略目录沿用 Agent 默认值，null 表示不使用目录。 */
export function listAgentSkills(agentId: string, directory?: string | null, signal?: AbortSignal, access?: import('@keiko/protocol/gateway').DirectoryAccessContext): Promise<SkillListResponse> {
  return gatewayClient.listAgentSkills(agentId, directory, signal, access)
}

/** 查询全局技能管理列表（~/.agents/skills 与只读 builtin）。 */
export function listGlobalSkills(signal?: AbortSignal): Promise<GlobalSkillListResponse> {
  return gatewayClient.listGlobalSkills(signal)
}

/** 查询指定 Agent 的本地专属技能列表。 */
export function listAgentLocalSkills(agentId: string, signal?: AbortSignal): Promise<AgentLocalSkillListResponse> {
  return gatewayClient.listAgentLocalSkills(agentId, signal)
}

/** 获取单个技能详情、文件清单与 SKILL.md 正文。 */
export function getSkillDetail(
  target: SkillInstallTarget,
  name: string,
  options?: { source?: Extract<SkillSource, 'agent' | 'user' | 'builtin'>; signal?: AbortSignal },
): Promise<SkillDetailResponse> {
  return gatewayClient.getSkillDetail(target, name, options)
}

/** 卸载指定目标下的可写技能。 */
export function removeSkill(target: SkillInstallTarget, name: string, signal?: AbortSignal): Promise<void> {
  return gatewayClient.removeSkill(target, name, signal)
}

/** 上传本地技能归档或 SKILL.md 并进入预检（大文件自动分片）。 */
export function stageSkillFile(
  file: Blob & { name?: string },
  options?: { fileName?: string; onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
): Promise<SkillInstallStageResponse> {
  return gatewayClient.stageSkillFile(file, options)
}

/** 从公网 HTTP(S) 地址拉取技能来源并预检。 */
export function stageSkillFromHttp(url: string, signal?: AbortSignal): Promise<SkillInstallStageResponse> {
  return gatewayClient.stageSkillFromHttp(url, signal)
}

/** 提交确认安装（按 copy 模式原子落盘）。 */
export function commitSkillInstall(input: SkillInstallCommitInput, signal?: AbortSignal): Promise<SkillInstallCommitResponse> {
  return gatewayClient.commitSkillInstall(input, signal)
}

/** 放弃待确认预检并清理暂存目录。 */
export function discardSkillStage(stageId: string): Promise<void> {
  return gatewayClient.discardSkillStage(stageId)
}

/** 以下操作只管理当前 Agent 的记忆文件，不提供通用文件编辑。 */
export function getMemoryInfo(agentId: string, signal?: AbortSignal): Promise<MemoryInfo> {
  return gatewayClient.getMemoryInfo(agentId, signal)
}

/** 获取合法记忆文件摘要。 */
export function listMemoryDocuments(agentId: string, signal?: AbortSignal): Promise<MemoryDocumentSummary[]> {
  return gatewayClient.listMemoryDocuments(agentId, signal)
}

/** 读取源文件全文，编辑时保留服务端 revision。 */
export function getMemoryDocument(agentId: string, path: string, signal?: AbortSignal): Promise<MemoryDocument> {
  return gatewayClient.getMemoryDocument(agentId, path, signal)
}

/** 完整保存文件；版本冲突交由用户重新加载。 */
export function writeMemoryDocument(agentId: string, input: WriteMemoryDocumentInput): Promise<MemoryMutationResult> {
  return gatewayClient.writeMemoryDocument(agentId, input)
}

/** 按 revision 删除文件，不隐式清理其他文件中的副本。 */
export function deleteMemoryDocument(agentId: string, path: string, revision: string): Promise<MemoryMutationResult> {
  return gatewayClient.deleteMemoryDocument(agentId, path, revision)
}

/** 召回与维护请求均可随视图销毁取消；结果不会跨 Agent 回填。 */
export const getMemoryRecallAudit = (agentId: string, runId: string, signal?: AbortSignal): Promise<MemoryRecallAudit> => gatewayClient.getMemoryRecallAudit(agentId, runId, signal)
export const getMemoryFragment = (agentId: string, input: RecallGetInput, signal?: AbortSignal): Promise<MemoryFragment | HistoryFragment> => gatewayClient.getMemoryFragment(agentId, input, signal)
export const searchMemory = (agentId: string, input: RecallSearchInput, signal?: AbortSignal): Promise<RecallSearchResult> => gatewayClient.searchMemory(agentId, input, signal)
export const searchMemoryHistory = (agentId: string, input: HistorySearchInput, signal?: AbortSignal): Promise<HistorySearchResult> => gatewayClient.searchMemoryHistory(agentId, input, signal)
export const getMemoryHistory = (agentId: string, input: HistoryGetInput, signal?: AbortSignal): Promise<HistoryFragment> => gatewayClient.getMemoryHistory(agentId, input, signal)
export const explainMemory = (agentId: string, input: MemoryExplainInput, signal?: AbortSignal): Promise<MemoryExplanation> => gatewayClient.explainMemory(agentId, input, signal)
export const createMemoryCuration = (agentId: string, input: CreateCurationInput, signal?: AbortSignal): Promise<CurationJobSummary> => gatewayClient.createMemoryCuration(agentId, input, signal)
export const listMemoryCurations = (agentId: string, signal?: AbortSignal) => gatewayClient.listMemoryCurations(agentId, signal)
export const previewMemoryCuration = (agentId: string, jobId: string, signal?: AbortSignal) => gatewayClient.previewMemoryCuration(agentId, jobId, signal)
export const applyMemoryCuration = (agentId: string, jobId: string, input: ApplyCurationInput, signal?: AbortSignal) => gatewayClient.applyMemoryCuration(agentId, jobId, input, signal)
export const updateMemoryCuration = (agentId: string, jobId: string, action: 'cancel' | 'discard', expectedRevision: string, signal?: AbortSignal) => gatewayClient.updateMemoryCuration(agentId, jobId, action, expectedRevision, signal)
export const rebaselineMemoryCurations = (agentId: string, signal?: AbortSignal) => gatewayClient.rebaselineMemoryCurations(agentId, signal)

/** 将模型分配给 Agent，后续新 Run 使用新的 modelId；携带 expectedRevision 时发送 If-Match。 */
export function updateAgentModel(agentId: string, modelId: string, expectedRevision?: string): Promise<AgentSummary> {
  return gatewayClient.updateAgentModel(agentId, modelId, expectedRevision)
}

/** 保存当前 Agent 的共享访问模式，后续新 Run 生效；携带 expectedRevision 时发送 If-Match。 */
export function updateAgentAccessMode(agentId: string, accessMode: AccessMode, expectedRevision?: string): Promise<AgentSummary> {
  return gatewayClient.updateAgentAccessMode(agentId, accessMode, expectedRevision)
}

/** 读取企业微信已保存配置与运行中的账号状态。 */
export const getWecomChannelConfiguration = (signal?: AbortSignal): Promise<WecomChannelConfiguration> => gatewayClient.getWecomChannelConfiguration(signal)
export const listChannels = (signal?: AbortSignal): Promise<ChannelAccountSummary[]> => gatewayClient.listChannels(signal)
/** 普通配置和 Secret 分别保存，均在重启 Gateway 后重新建立连接。 */
export const updateWecomChannelConfiguration = (input: UpdateWecomChannelConfigurationInput): Promise<WecomChannelConfiguration> => gatewayClient.updateWecomChannelConfiguration(input)
export const updateWecomChannelCredential = (accountId: string, input: UpdateWecomChannelCredentialInput): Promise<UpdateWecomChannelCredentialResult> => gatewayClient.updateWecomChannelCredential(accountId, input)

/** 查询 MCP 摘要；菜单关闭或切换上下文时可取消。 */
export const listMcpServers = (signal?: AbortSignal, directOnly = false): Promise<McpServerView[]> => gatewayClient.listMcpServers(signal, directOnly)
export const reloadMcpServers = (): Promise<ReloadMcpServersResult> => gatewayClient.reloadMcpServers()
export const createMcpServer = (input: CreateMcpServerInput): Promise<McpServerView> => gatewayClient.createMcpServer(input)
export const updateMcpServer = (serverId: string, input: UpdateMcpServerInput): Promise<McpServerView> => gatewayClient.updateMcpServer(serverId, input)
export const deleteMcpServer = (serverId: string, expectedVersion: number): Promise<void> => gatewayClient.deleteMcpServer(serverId, expectedVersion)
export const testMcpServer = (serverId: string): Promise<{ protocolVersion: string; serverName?: string }> => gatewayClient.testMcpServer(serverId)
export const discoverMcpTools = (serverId: string): Promise<{ tools: McpToolDescriptor[]; warnings: string[] }> => gatewayClient.discoverMcpTools(serverId)
export const listMcpTools = (serverId: string): Promise<{ catalogStatus: McpServerView['catalogStatus']; tools: McpToolDescriptor[] }> => gatewayClient.listMcpTools(serverId)
export const startMcpOAuth = (serverId: string): Promise<StartMcpOAuthResult> => gatewayClient.startMcpOAuth(serverId)
export const getMcpOAuthFlow = (
  serverId: string,
  flowId: string,
  signal?: AbortSignal,
): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> => gatewayClient.getMcpOAuthFlow(serverId, flowId, signal)
export const completeMcpOAuth = (
  serverId: string,
  flowId: string,
  input: CompleteMcpOAuthInput,
): Promise<CompleteMcpOAuthResult> => gatewayClient.completeMcpOAuth(serverId, flowId, input)
export const cancelMcpOAuth = (
  serverId: string,
  flowId: string,
): Promise<{ flow: McpOAuthFlowView; server: McpServerView }> => gatewayClient.cancelMcpOAuth(serverId, flowId)
export const disconnectMcpOAuth = (serverId: string): Promise<DisconnectMcpOAuthResult> => gatewayClient.disconnectMcpOAuth(serverId)
/** 查询脱敏后的模型供应商与模型列表。 */
export function listModelProviders(): Promise<ModelProviderView[]> {
  return gatewayClient.listModelProviders()
}

/** 保存模型供应商与可选 API Key。 */
export function createModelProvider(input: CreateModelProviderInput): Promise<ModelProviderView> {
  return gatewayClient.createModelProvider(input)
}

/** 更新模型供应商配置；API Key 省略时保持不变，携带 expectedRevision 时发送 If-Match。 */
export function updateModelProvider(
  providerId: string,
  input: UpdateModelProviderInput,
  expectedRevision?: string,
): Promise<ModelProviderView> {
  return gatewayClient.updateModelProvider(providerId, input, expectedRevision)
}

/** 删除未被 Agent 使用的模型供应商；携带 expectedRevision 时发送 If-Match。 */
export function deleteModelProvider(providerId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteModelProvider(providerId, expectedRevision)
}

/** 从供应商发现尚未保存的模型。 */
export function discoverModels(providerId: string): Promise<DiscoveredModel[]> {
  return gatewayClient.discoverModels(providerId)
}

/** 新增可被 Agent 引用的模型配置。 */
export function createModel(
  providerId: string,
  input: CreateModelConfigInput,
): Promise<ModelConfigView> {
  return gatewayClient.createModel(providerId, input)
}

/** 更新模型展示元数据；携带 expectedRevision 时发送 If-Match。 */
export function updateModel(
  providerId: string,
  modelId: string,
  input: UpdateModelConfigInput,
  expectedRevision?: string,
): Promise<ModelConfigView> {
  return gatewayClient.updateModel(providerId, modelId, input, expectedRevision)
}

/** 删除未被 Agent 使用的模型配置；携带 expectedRevision 时发送 If-Match。 */
export function deleteModel(providerId: string, modelId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteModel(providerId, modelId, expectedRevision)
}

/** 创建绑定智能体及可选项目的本地会话，可保存后续执行的目录偏好。 */
export function createSession(options?: string | CreateSessionOptions): Promise<Session> {
  return gatewayClient.createSession(options)
}

/** 从 Gateway 加载全局 Session 列表，结果与工作目录选择解耦。 */
export function listSessions(): Promise<SessionListItem[]> {
  return gatewayClient.listSessions()
}

/** 删除没有未结束 Run 的会话及其关联历史；携带 expectedRevision 时发送 If-Match。 */
export function deleteSession(sessionId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteSession(sessionId, expectedRevision)
}

/** 更新会话偏好与显示标题；携带 expectedRevision 时发送 If-Match。 */
export function updateSession(
  sessionId: string,
  input: import('@keiko/protocol/domain').UpdateSessionInput,
  expectedRevision?: string,
): Promise<Session> {
  return gatewayClient.updateSession(sessionId, input, expectedRevision)
}

/** 获取 Session 详情及当前活跃 Run。 */
export function getSession(sessionId: string): Promise<SessionRouteResponse> {
  return gatewayClient.getSession(sessionId)
}

/** 按稳定 SessionKey 获取 Session 详情及当前活跃 Run。 */
export function getSessionByKey(sessionKey: SessionKey): Promise<SessionRouteResponse> {
  return gatewayClient.getSessionByKey(sessionKey)
}

/** 获取同一事务捕获的会话快照与历史过程，允许取消已失效的页面请求。 */
export function getConversation(sessionId: string, input: ConversationSnapshotInput = {}, signal?: AbortSignal): Promise<ConversationSnapshotResponse> {
  return gatewayClient.getConversation(sessionId, input, signal)
}

/** 仅刷新用量和性能，不请求会话正文。 */
export function getSessionModelStatistics(sessionId: string, signal?: AbortSignal): Promise<SessionModelStatisticsResponse> {
  return gatewayClient.getSessionModelStatistics(sessionId, signal)
}

/** 获取当前会话的完整诊断 JSON，复用 Gateway 认证与会话历史分页。 */
export function downloadSessionDiagnostics(sessionId: string, signal?: AbortSignal): Promise<Blob> {
  return gatewayClient.downloadSessionDiagnostics(sessionId, signal)
}

/** 获取 Session 消息列表。 */
export function getMessages(sessionId: string, afterId = '0', limit = 100): Promise<SessionMessageView[]> {
  return gatewayClient.getMessages(sessionId, afterId, limit)
}

/** 发起幂等 Run，执行偏好由当前会话提供。 */
export function startRun(
  sessionId: string,
  input: string,
  idempotencyKey = `key_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
  attachmentIds?: readonly string[],
  references?: readonly ContentReference[],
): Promise<RunHandle> {
  assertInlineReferencesAvailable(references)
  return gatewayClient.startRun(sessionId, input, idempotencyKey, attachmentIds, references)
}

/** 获取 Run 快照和待处理审批。 */
export function getRun(runId: string): Promise<{ run: Run; pendingApproval: Approval | null }> {
  return gatewayClient.getRun(runId)
}

/** 取消活动 Run。 */
export function cancelRun(runId: string): Promise<RunHandle> {
  return gatewayClient.cancelRun(runId)
}

/** 恢复中断 Run。 */
export function resumeRun(runId: string): Promise<RunHandle> {
  return gatewayClient.resumeRun(runId)
}

/** 提交审批决定。 */
export function resolveApproval(approvalId: string, decision: ApprovalDecision, vault?: VaultApprovalInput): Promise<Approval> {
  return gatewayClient.resolveApproval(approvalId, decision, vault)
}

export function getVault(signal?: AbortSignal): Promise<VaultView> {
  return gatewayClient.getVault(signal)
}

export function initializeVault(password: string): Promise<VaultView> {
  return gatewayClient.initializeVault({ password })
}

export function unlockVault(password: string): Promise<VaultView> {
  return gatewayClient.unlockVault({ password })
}

export function lockVault(): Promise<VaultView> {
  return gatewayClient.lockVault()
}

export function changeVaultPassword(input: VaultPasswordChangeInput): Promise<VaultView> {
  return gatewayClient.changeVaultPassword(input)
}

export function getBackupStatus(signal?: AbortSignal): Promise<BackupStatusResponse> {
  return gatewayClient.getBackupStatus(signal)
}

/** 按所选范围请求二进制备份流。 */
export function exportBackupStream(input: BackupExportInput, signal?: AbortSignal): Promise<Response> {
  return gatewayClient.exportBackup(input, signal)
}

export function uploadBackupArchive(
  file: Blob,
  fileName: string,
  options?: { signal?: AbortSignal; onProgress?: (uploadedBytes: number, totalBytes: number) => void },
): Promise<BackupUploadInitResponse> {
  return gatewayClient.uploadBackupArchive(file, fileName, options)
}

export function abortBackupUpload(uploadId: string): Promise<void> {
  return gatewayClient.abortBackupUpload(uploadId)
}

export function inspectBackupRestore(
  input: BackupRestoreInspectInput,
  signal?: AbortSignal,
): Promise<BackupRestoreInspection> {
  return gatewayClient.inspectBackupRestore(input, signal)
}

export function applyBackupRestore(
  restoreId: string,
  input: BackupRestoreApplyInput,
  idempotencyKey: string,
): Promise<BackupStatusResponse> {
  return gatewayClient.applyBackupRestore(restoreId, input, idempotencyKey)
}

export function cancelPendingBackupRestore(): Promise<BackupStatusResponse> {
  return gatewayClient.cancelPendingBackupRestore()
}

/** 浏览 Gateway 所在机器的文件夹，远程部署时路径属于服务器。 */
export function listSystemDirectories(input: ListSystemDirectoriesInput = {}, signal?: AbortSignal): Promise<SystemDirectoryList> {
  return gatewayClient.listSystemDirectories(input, signal)
}

/** 在 Gateway 所在机器的已存在目录内新建单个文件夹，返回校验后的真实路径。 */
export function createSystemDirectory(input: CreateSystemDirectoryInput): Promise<CreateSystemDirectoryResult> {
  return gatewayClient.createSystemDirectory(input)
}

/** 懒加载列出单个目录下的直属条目（目录、文件、只读符号链接）。 */
export function listDirectory(input: ListDirectoryInput, signal?: AbortSignal): Promise<DirectoryListing> {
  return gatewayClient.listDirectory(input, signal)
}

/** 跨多个根目录按文件名与相对路径搜索。 */
export function searchFiles(input: FileSearchInput, signal?: AbortSignal): Promise<FileSearchResult> {
  return gatewayClient.searchFiles(input, signal)
}

/** 读取单文件 UTF-8 文本与 SHA-256 修订令牌。 */
export function readFile(input: ReadFileInput, signal?: AbortSignal): Promise<FileDocument> {
  return gatewayClient.readFile(input, signal)
}

/** 按单文件 ETag 乐观锁新建或保存文本文件。 */
export function writeFile(input: FileWriteInput): Promise<FileWriteResult> {
  return gatewayClient.writeFile(input)
}

/** 向所选宿主机目录直传单个文件；支持取消请求，覆盖须提供上传冲突返回的版本。 */
export function uploadFile(input: FileUploadInput, file: Blob, signal?: AbortSignal): Promise<FileUploadResult> {
  return gatewayClient.uploadFile(input, file, signal)
}

/** 在指定根目录下新建目录。 */
export function createDirectory(input: CreateDirectoryInput): Promise<FileEntry> {
  return gatewayClient.createDirectory(input)
}

/** 在同一根目录内重命名或移动文件/目录。 */
export function renameFileEntry(input: RenameFileEntryInput): Promise<RenameFileEntryResult> {
  return gatewayClient.renameFileEntry(input)
}

/** 删除文件或目录。 */
export function deleteFileEntry(input: DeleteFileEntryInput): Promise<DeleteFileEntryResult> {
  return gatewayClient.deleteFileEntry(input)
}

/** 通过控制面单条 WebSocket 订阅全局会话概览。 */
export function subscribeSessionOverview(handlers: SessionOverviewSubscriptionHandlers): () => void {
  return gatewayClient.subscribeSessionOverview(handlers)
}

/** 通过控制面单条 WebSocket 订阅指定会话的 Run 事件、待发送输入队列与会话状态。 */
export function subscribeSessionEvents(sessionId: string, options: SessionEventsSubscriptionOptions): () => void {
  return gatewayClient.subscribeSessionEvents(sessionId, options)
}

/** 通过控制面单条 WebSocket 订阅托管浏览器运行状态。 */
export function subscribeBrowserStatus(handlers: BrowserStatusSubscriptionHandlers): () => void {
  return gatewayClient.subscribeBrowserStatus(handlers)
}

/** 通过控制面单条 WebSocket 订阅实时消息通知与待处理提醒状态。 */
export function subscribeNotifications(handlers: NotificationsSubscriptionHandlers): () => void {
  return gatewayClient.subscribeNotifications(handlers)
}

/** 使用 Gateway 客户端读取 Run SSE，并将去重后的事件交给调用方（保留兼容）。 */
export function consumeRunEvents(
  runId: string,
  options: { after?: number; signal?: AbortSignal; onEvent: (event: RunEvent) => void },
): Promise<void> {
  return gatewayClient.consumeRunEvents(runId, options)
}

/** 免鉴权探测当前实例是否已初始化内置用户及登录模式。 */
export async function getAuthMode(signal?: AbortSignal): Promise<AuthModeResponse> {
  try {
    return await gatewayClient.getAuthMode(signal)
  } catch (error) {
    if (error instanceof GatewayConnectionError && error.status === 404) {
      return { initialized: false, allowGatewayTokenWebLogin: false }
    }
    throw error
  }
}

/** 使用用户名及密码登录，校验并绑定实例身份后按 instanceId 持久化用户 JWT。 */
export async function loginWithPassword(input: LoginInput, signal?: AbortSignal): Promise<LoginResponse> {
  if (extensionDocumentUsed) {
    clearGatewayToken({ clearStorage: false })
    throw new Error('EXTENSION_CLIENT_CONTEXT_REQUIRED：正在重建连接页面')
  }
  const result = await gatewayClient.login(input, signal)
  const normalizedToken = result.token.trim()
  const status = await new KeikoGatewayClient({
    baseUrl: gatewayBaseUrl,
    token: normalizedToken,
    clientId: 'web',
  }).status(signal)
  rememberGatewayStatus(status)
  clearLogoutMarkers()
  adoptUserSession(status.instanceId, normalizedToken, result.expiresAt, result.principal.userId)
  broadcastAuthUpdated({ instanceId: status.instanceId, userId: result.principal.userId })
  return result
}

/** 创建首个管理员；默认免凭据提交，仅在显式提供 token 时附加 Authorization，成功后只保存新管理员的 JWT。 */
export async function bootstrapAdminAccount(input: BootstrapAdminInput, token?: string): Promise<LoginResponse> {
  const client = new KeikoGatewayClient({
    baseUrl: gatewayBaseUrl,
    ...(token ? { token } : {}),
    clientId: 'web',
  })
  const result = await client.bootstrapAdmin(input)
  const normalizedToken = result.token.trim()
  let targetInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (!targetInstanceId) {
    const status = await new KeikoGatewayClient({
      baseUrl: gatewayBaseUrl,
      token: normalizedToken,
      clientId: 'web',
    }).status()
    rememberGatewayStatus(status)
    targetInstanceId = status.instanceId
  }
  clearLogoutMarkers()
  adoptUserSession(targetInstanceId, normalizedToken, result.expiresAt, result.principal.userId)
  broadcastAuthUpdated({ instanceId: targetInstanceId, userId: result.principal.userId })
  return result
}

/** 读取当前已认证主体的身份与最新权限快照。 */
export function getCurrentUser(signal?: AbortSignal): Promise<AuthPrincipalView> {
  return gatewayClient.getCurrentUser(signal)
}

/** 退出登录；revokeAll 为 true 时使当前用户所有设备旧 JWT 立即失效。 */
export function logoutSession(input: LogoutInput = {}): Promise<void> {
  return gatewayClient.logout(input)
}

/** 修改当前真实用户密码，更新本地持久化 JWT 并广播通知同实例其他标签页无缝续签。 */
export async function changeMyPassword(input: ChangeMyPasswordInput): Promise<ChangeMyPasswordResponse> {
  const result = await gatewayClient.changeMyPassword(input)
  const normalizedToken = result.token.trim()
  const targetInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (targetInstanceId) {
    adoptUserSession(targetInstanceId, normalizedToken, result.expiresAt, gatewayUserId)
    if (gatewayUserId) {
      broadcastAuthUpdated({
        instanceId: targetInstanceId,
        userId: gatewayUserId,
      })
    }
  } else {
    gatewayToken = normalizedToken
    gatewayCredentialKind = 'user'
    gatewaySessionExpiresAt = resolveUserExpiresAt(normalizedToken, result.expiresAt)
    notifyGatewaySessionChanged()
  }
  return result
}

/** 活跃用户会话续期结果；adopted 表示复用了本地存储中其他标签页刚写入的新凭据。 */
export interface RenewUserSessionResult {
  readonly expiresAt?: string
  readonly adopted: boolean
  readonly stale?: boolean
}

/**
 * 续期当前用户 JWT：优先采用本地存储中到期更晚的新凭据，否则调用服务端续期接口。
 * 若等待期间本页凭据已被改密或跨标签页同步替换，则丢弃迟到响应，避免覆盖更新凭据。
 */
export async function renewCurrentUserSession(signal?: AbortSignal): Promise<RenewUserSessionResult> {
  const targetInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (!targetInstanceId || gatewayCredentialKind !== 'user' || !gatewayToken) return { adopted: false }
  const requestedToken = gatewayToken
  const stored = readStoredAuth(targetInstanceId)
  if (stored?.kind === 'user' && stored.token !== requestedToken) {
    const storedExpiresAt = resolveUserExpiresAt(stored.token, stored.expiresAt)
    const storedMs = storedExpiresAt ? Date.parse(storedExpiresAt) : Number.NaN
    const currentMs = gatewaySessionExpiresAt ? Date.parse(gatewaySessionExpiresAt) : Number.NaN
    if (storedExpiresAt && Number.isFinite(storedMs) && (!Number.isFinite(currentMs) || storedMs >= currentMs)) {
      applyStoredCredential(targetInstanceId, stored)
      return { expiresAt: storedExpiresAt, adopted: true }
    }
  }
  const result = await gatewayClient.renewSession(signal)
  const normalizedToken = result.token.trim()
  if (!normalizedToken) throw new Error('Gateway 未返回有效续期凭据')
  const latestInstanceId = gatewayInstanceId ?? pendingAuthInstanceId
  if (gatewayToken !== requestedToken || gatewayCredentialKind !== 'user' || latestInstanceId !== targetInstanceId) {
    return { expiresAt: gatewaySessionExpiresAt, adopted: false, stale: true }
  }
  const expiresAt = resolveUserExpiresAt(normalizedToken, result.expiresAt) ?? result.expiresAt
  adoptUserSession(targetInstanceId, normalizedToken, expiresAt, gatewayUserId ?? stored?.userId)
  if (gatewayUserId) {
    broadcastAuthUpdated({ instanceId: targetInstanceId, userId: gatewayUserId })
  }
  return { expiresAt, adopted: false }
}

/** 在线单向关闭 Web 端 Gateway Token 登录入口，立即生效并持久化至 keiko.json，同时清理同实例本地残留 Token。 */
export async function disableGatewayTokenWebLogin(signal?: AbortSignal): Promise<AuthModeResponse> {
  const mode = await gatewayClient.disableGatewayTokenWebLogin(signal)
  if (!mode.allowGatewayTokenWebLogin) {
    const targetInstanceId = mode.instanceId ?? gatewayInstanceId
    clearDisabledGatewayTokenAuth(targetInstanceId)
    if (targetInstanceId) {
      broadcastGatewayTokenWebLoginDisabled({
        gatewayAddress,
        instanceId: targetInstanceId,
      })
    }
  }
  return mode
}

export function getPermissions(signal?: AbortSignal): Promise<PermissionCatalogResponse> {
  return gatewayClient.getPermissions(signal)
}

export function listRoles(signal?: AbortSignal): Promise<RoleView[]> {
  return gatewayClient.listRoles(signal)
}

export function createRole(input: CreateRoleInput): Promise<RoleView> {
  return gatewayClient.createRole(input)
}

export function updateRole(roleId: string, input: UpdateRoleInput, expectedRevision?: string): Promise<RoleView> {
  return gatewayClient.updateRole(roleId, input, expectedRevision)
}

export function deleteRole(roleId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteRole(roleId, expectedRevision)
}

export function listUsers(signal?: AbortSignal): Promise<UserView[]> {
  return gatewayClient.listUsers(signal)
}

export function createUser(input: CreateUserInput): Promise<UserView> {
  return gatewayClient.createUser(input)
}

export function updateUser(userId: string, input: UpdateUserInput, expectedRevision?: string): Promise<UserView> {
  return gatewayClient.updateUser(userId, input, expectedRevision)
}

export function resetUserPassword(userId: string, input: ResetUserPasswordInput): Promise<UserView> {
  return gatewayClient.resetUserPassword(userId, input)
}

export function revokeUserSessions(userId: string): Promise<UserView> {
  return gatewayClient.revokeUserSessions(userId)
}

export function deleteUser(userId: string, expectedRevision?: string): Promise<void> {
  return gatewayClient.deleteUser(userId, expectedRevision)
}

/** 订阅自动化规则与执行日志变更唤醒频道。 */
export function subscribeAutomations(handlers: AutomationsSubscriptionHandlers): () => void {
  return gatewayClient.subscribeAutomations(handlers)
}

export function listAutomations(query: ListAutomationsQuery = {}, signal?: AbortSignal): Promise<AutomationListResponse> {
  return gatewayClient.listAutomations(query, signal)
}

export function getAutomation(automationId: string, signal?: AbortSignal): Promise<AutomationView> {
  return gatewayClient.getAutomation(automationId, signal)
}

export function createAutomation(input: CreateAutomationInput, idempotencyKey?: string): Promise<AutomationView> {
  return gatewayClient.createAutomation(input, idempotencyKey)
}

export function updateAutomation(
  automationId: string,
  input: UpdateAutomationInput,
  expectedRevision?: string,
): Promise<AutomationView> {
  return gatewayClient.updateAutomation(automationId, input, expectedRevision)
}

export function enableAutomation(
  automationId: string,
  input: EnableAutomationInput = {},
  expectedRevision?: string,
): Promise<AutomationView> {
  return gatewayClient.enableAutomation(automationId, input, expectedRevision)
}

export function pauseAutomation(automationId: string, expectedRevision?: string): Promise<AutomationView> {
  return gatewayClient.pauseAutomation(automationId, expectedRevision)
}

export function archiveAutomation(automationId: string, expectedRevision?: string): Promise<AutomationView> {
  return gatewayClient.archiveAutomation(automationId, expectedRevision)
}

export function deleteAutomation(automationId: string, expectedRevision?: string): Promise<DeleteAutomationResponse> {
  return gatewayClient.deleteAutomation(automationId, expectedRevision)
}

export function runAutomationNow(automationId: string, idempotencyKey?: string): Promise<RunAutomationNowResponse> {
  return gatewayClient.runAutomationNow(automationId, idempotencyKey)
}

export function stopAutomationLog(automationId: string, logId: string): Promise<AutomationLogView> {
  return gatewayClient.stopAutomationLog(automationId, logId)
}

export function listAutomationLogs(
  automationId: string,
  options: { cursor?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<AutomationLogListResponse> {
  return gatewayClient.listAutomationLogs(automationId, options, signal)
}

export function previewAutomationSchedule(
  input: PreviewAutomationScheduleInput,
  signal?: AbortSignal,
): Promise<PreviewAutomationScheduleResponse> {
  return gatewayClient.previewAutomationSchedule(input, signal)
}

export function optimizeAutomationDraft(
  input: OptimizeAutomationDraftInput,
  signal?: AbortSignal,
): Promise<OptimizeAutomationDraftResponse> {
  return gatewayClient.optimizeAutomationDraft(input, signal)
}
