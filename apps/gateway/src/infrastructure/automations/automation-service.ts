import crypto from 'node:crypto'
import {
  assertAutomationDescription,
  canManualRunAutomation,
  isAutomationSessionMode,
  isAutomationFollowupText,
  isRunTerminalStatus,
  matchesAutomationRun,
  normalizeAgentId,
  normalizeAutomationTitle,
  parseSessionKey,
  resolveSessionPermissionMode,
  AUTOMATION_RUN_BLOCKED,
  type AccessMode,
  type AgentCatalog,
  type AgentConfig,
  type Automation,
  type AutomationDraftOptimizer,
  type AutomationLog,
  type AutomationStatusReason,
  type Run,
  type RunHandle,
  type RunState,
  type Session,
  type SessionStore,
  type SystemTimeZone,
  type TaskRuntime,
} from '@keiko/protocol'
import type {
  AutomationChangeEvent,
  AuthPrincipalView,
  AutomationListResponse,
  AutomationLogListResponse,
  AutomationLogView,
  AutomationView,
  CreateAutomationInput,
  DeleteAutomationResponse,
  EnableAutomationInput,
  ListAutomationsQuery,
  OptimizeAutomationDraftInput,
  OptimizeAutomationDraftResponse,
  PreviewAutomationScheduleInput,
  PreviewAutomationScheduleResponse,
  RunAutomationNowResponse,
  SessionCapabilities,
  UpdateAutomationInput,
} from '@keiko/protocol/gateway'
import type { AuthPrincipal } from '../rbac/auth-service.js'
import type { RbacStore } from '../rbac/rbac-store.js'
import { createAutomationId, type AutomationStore } from './automation-store.js'
import {
  computeNextRunAt,
  isHighFrequencySchedule,
  normalizeAutomationScheduleInput,
  previewAutomationSchedule,
  resolveAutomationTimeZone,
  resolveDefaultIanaTimeZone,
} from './schedule-calculator.js'

const IDEMPOTENCY_TTL_MS = 60 * 60 * 1000
const MAX_IDEMPOTENCY_ENTRIES = 1000
const OPTIMIZE_TIMEOUT_MS = 45_000

interface MemoryIdempotencyEntry<T> {
  fingerprint: string
  expiresAt: number
  result: T
}

export interface AutomationEligibilityVerdict {
  readonly eligible: boolean
  readonly allowFullAccess: boolean
  readonly agent?: AgentConfig
  readonly statusReason?: AutomationStatusReason
  readonly statusMessage?: string
  readonly reasonCode?: string
}

export interface AutomationServiceDependencies {
  readonly store: AutomationStore
  readonly rbacStore: RbacStore
  readonly sessionStore: SessionStore
  readonly agents: AgentCatalog
  readonly defaultAgentId: string
  readonly runtime: TaskRuntime
  /** 读取原 Run 的持久归属，不加载完整会话历史，也不重新获取存储准入锁。 */
  readonly readOriginalRun: (session: Session, runId: string) => (RunState & Pick<Run, 'execution'>) | null
  /** 由宿主在存储准入锁内检查全部关联会话，不能先逐个删除。 */
  readonly assertSessionsDeletable: (sessionIds: readonly string[]) => Promise<void>
  readonly optimizer?: AutomationDraftOptimizer
  readonly getSystemTimeZone?: () => SystemTimeZone
  readonly syncSessionTitle?: (sessionId: string, title: string) => Promise<void>
  readonly isModelAvailable?: (modelId: string) => boolean
  readonly now?: () => number
}

/**
 * 自动化管理与鉴权编排服务：
 * - 强制真实 RBAC 用户（禁用 gateway-token）；
 * - 权限跟随目标 Agent 当前 accessMode（full 模式实时复核 chat:full_access）；
 * - 提供删除规则闭环与删项目/删 Agent/删会话联防门禁。
 */
export class AutomationService {
  private readonly listeners = new Set<(event: AutomationChangeEvent) => void>()
  private readonly idempotencyCache = new Map<string, MemoryIdempotencyEntry<unknown>>()
  private readonly optimizingUsers = new Set<string>()
  private readonly deletingRules = new Set<string>()
  private readonly deletingRuleSessions = new Set<string>()
  private readonly submittingFollowups = new Map<string, number>()
  private onWakeScheduler?: () => void
  private readonly now: () => number

  constructor(private readonly deps: AutomationServiceDependencies) {
    this.now = deps.now ?? (() => Date.now())
  }

  /** 绑定调度器唤醒回调，在新建、启用、编辑计划或手动触发后即时唤醒。 */
  setSchedulerWakeHandler(handler: () => void): void {
    this.onWakeScheduler = handler
  }

  /** 订阅自动化轻量变更唤醒事件，供控制面 WS 推送刷新。 */
  subscribe(listener: (event: AutomationChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 广播规则或日志变更唤醒事件（隔离订阅方异常）。 */
  emitChange(event: Omit<AutomationChangeEvent, 'timestamp'>): void {
    const payload: AutomationChangeEvent = {
      ...event,
      timestamp: new Date(this.now()).toISOString(),
    }
    for (const listener of [...this.listeners]) {
      try { listener(payload) } catch { /* 通知监听失败不得阻断业务。 */ }
    }
  }

  /** 强制要求已登录真实 RBAC 用户，拒绝 gateway-token。 */
  assertRealUser(principal: AuthPrincipal | undefined): AuthPrincipal {
    if (!principal || principal.kind !== 'user') {
      throw serviceError('AUTOMATION_REAL_USER_REQUIRED', '自动化仅支持真实登录账号使用，请先初始化并登录用户账号')
    }
    return principal
  }

  /** 仅允许真实登录者直发；先登记提交占用，覆盖 Runtime 异步准备之前的删除竞态。 */
  async startFollowup(principal: AuthPrincipal | undefined, session: Session, input: string, key: string): Promise<RunHandle> {
    const actor = this.assertRealUser(principal)
    if (!isAutomationFollowupText(input)) throw serviceError('INVALID_ARGUMENTS', '续聊仅支持纯文字，不支持斜杠指令')
    const agent = this.deps.agents.get(session.agentId)
    const accessMode = agent ? resolveSessionPermissionMode(session, agent) : undefined
    this.requireFollowupReady(session, actor, accessMode)
    const sessionId = session.id
    this.submittingFollowups.set(sessionId, (this.submittingFollowups.get(sessionId) ?? 0) + 1)
    try {
      return await this.deps.runtime.start({
        sessionId, input,
        idempotencyKey: JSON.stringify(['automation.followup', actor.userId, key]),
        automationFollowupOperatorId: actor.userId,
        allowFullAccess: actor.isAdmin || actor.permissions.includes('chat:full_access'),
        execution: { version: 1, runtimeKey: session.sessionKey, baseSessionKey: session.sessionKey, origin: { kind: 'local' } },
      })
    } finally {
      const remaining = this.submittingFollowups.get(sessionId)! - 1
      if (remaining) this.submittingFollowups.set(sessionId, remaining)
      else this.submittingFollowups.delete(sessionId)
    }
  }

  /** 在写入准入内重新从 RBAC 取操作者资格，不继承规则创建者在自动化运行时的权限。 */
  assertFollowupAdmission(session: Session, operatorId: string, accessMode: AccessMode): void {
    this.requireFollowupReady(session, this.deps.rbacStore.getActivePrincipal(operatorId), accessMode)
  }

  /** 仅对可操作的独立历史投影续聊能力；会话仍不是普通本地创建入口。 */
  getFollowupCapability(session: Session, principal: AuthPrincipal | null | undefined): SessionCapabilities['automationFollowup'] {
    if (principal?.kind !== 'user') return undefined
    const binding = this.findIsolatedOutput(session)
    if (!binding) return undefined
    const agent = this.deps.agents.get(session.agentId)
    if (!this.canFollowUp(principal, binding.automation, agent ? resolveSessionPermissionMode(session, agent) : undefined)) return undefined
    return this.followupReadiness(session, binding.log)
  }

  private findIsolatedOutput(session: Session): { automation: Automation; log: AutomationLog } | null {
    const parts = parseSessionKey(session.sessionKey)
    if (parts.kind !== 'automation' || parts.agentId !== session.agentId) return null
    const log = this.deps.store.getLog(parts.routeId)
    if (!log || log.sessionId !== session.id || log.id === log.automationId) return null
    const automation = this.deps.store.get(log.automationId)
    return automation && automation.sessionId !== session.id ? { automation, log } : null
  }

  private canFollowUp(principal: AuthPrincipalView | null, automation: Automation, mode: AccessMode | undefined): boolean {
    return principal?.kind === 'user' && (principal.isAdmin || (principal.userId === automation.createdBy &&
      principal.permissions.includes('chat:write') && (mode !== 'full' || principal.permissions.includes('chat:full_access'))))
  }

  private followupReadiness(session: Session, log: AutomationLog): NonNullable<SessionCapabilities['automationFollowup']> {
    if (log.status === 'needs_review' || log.agentId !== session.agentId || log.reasonCode === 'TOOL_OUTCOME_UNKNOWN') return 'needs_review'
    const agent = this.deps.agents.get(session.agentId)
    if (!agent || (agent.executionMode ?? 'host') !== (session.executionMode ?? 'host') || session.status !== 'active' ||
        (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) || this.deletingRules.has(log.automationId) ||
        log.status === 'queued' || log.status === 'running' || !log.runId) return 'not_ready'
    if (this.deps.runtime.getActiveRunActivity?.(log.runId)) return 'not_ready'
    if (!log.finishedAt || !Number.isFinite(Date.parse(log.finishedAt))) return 'needs_review'
    const status = log.status === 'blocked' ? 'failed' : log.status
    if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return 'not_ready'
    try {
      const run = this.deps.readOriginalRun(session, log.runId)
      return run && run.status === status && run.errorReason !== 'TOOL_OUTCOME_UNKNOWN' && matchesAutomationRun(log, run) &&
        (log.status !== 'blocked' || run.errorReason === AUTOMATION_RUN_BLOCKED) ? 'ready' : 'needs_review'
    } catch {
      return 'needs_review'
    }
  }

  private requireFollowupReady(session: Session, principal: AuthPrincipalView | null, accessMode: AccessMode | undefined): void {
    const binding = this.findIsolatedOutput(session)
    if (!binding) throw serviceError('SESSION_CHANNEL_MISMATCH', '仅单独输出的自动化会话支持续聊')
    if (!this.canFollowUp(principal, binding.automation, accessMode)) {
      throw serviceError('PERMISSION_DENIED', '仅有对话写入权限的规则创建者或管理员可续聊；Full 模式另需免审批权限')
    }
    const state = this.followupReadiness(session, binding.log)
    if (state === 'ready') return
    if (binding.log.status === 'queued' || binding.log.status === 'running' ||
        binding.log.runId && this.deps.runtime.getActiveRunActivity?.(binding.log.runId)) {
      throw serviceError('WORKSPACE_BUSY', '原自动化执行尚未结束，请稍后发送')
    }
    throw serviceError('AUTOMATION_SESSION_UNAVAILABLE', state === 'needs_review' ? '原自动化执行需核对，暂不可续聊' : '原自动化执行未安全收口，暂不可续聊')
  }

  /**
   * 实时复核规则创建者与目标 Agent 的可执行资格（供派发、恢复与等待项接续共用）。
   * 不依赖静态 token_version，实时检查用户 active 状态及角色权限并集。
   */
  async verifyCreatorEligibility(
    createdBy: string,
    agentId: string,
    projectId: string | null,
  ): Promise<AutomationEligibilityVerdict> {
    const userRecord = this.deps.rbacStore.getAuthRecordById(createdBy)
    const activePrincipal = userRecord?.status === 'active'
      ? this.deps.rbacStore.getActivePrincipal(createdBy)
      : null
    if (!activePrincipal) {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AUTH_REVOKED',
        statusMessage: '规则创建账号已禁用或不存在，已自动暂停',
        reasonCode: 'AUTH_REVOKED',
      }
    }
    const permissions = new Set(activePrincipal.permissions)
    const hasManage = activePrincipal.isAdmin || permissions.has('automation:manage')
    const hasChatWrite = activePrincipal.isAdmin || permissions.has('chat:write')
    if (!hasManage || !hasChatWrite) {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AUTH_REVOKED',
        statusMessage: '规则创建账号已失去自动化管理或对话执行权限，已自动暂停',
        reasonCode: 'AUTH_REVOKED',
      }
    }

    const agent = this.deps.agents.get(agentId)
    if (!agent) {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AGENT_UNAVAILABLE',
        statusMessage: `目标智能体 ${agentId} 不可用，已自动暂停`,
        reasonCode: 'AGENT_NOT_FOUND',
      }
    }
    if (agent.executionMode === 'sandbox') {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AGENT_UNAVAILABLE',
        statusMessage: `目标智能体 ${agent.name ?? agentId} 为沙盒模式，不支持自动化任务，已自动暂停`,
        reasonCode: 'SANDBOX_EXECUTION_MODE_MISMATCH',
      }
    }
    if (!agent.modelId || (this.deps.isModelAvailable && !this.deps.isModelAvailable(agent.modelId))) {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AGENT_UNAVAILABLE',
        statusMessage: `目标智能体 ${agent.name} 未配置可用模型，已自动暂停`,
        reasonCode: 'MODEL_NOT_FOUND',
      }
    }

    const effectiveMode: AccessMode = agent.accessMode ?? 'auto'
    const hasFullAccess = activePrincipal.isAdmin || permissions.has('chat:full_access')
    if (effectiveMode === 'full' && !hasFullAccess) {
      return {
        eligible: false,
        allowFullAccess: false,
        statusReason: 'AUTH_REVOKED',
        statusMessage: `目标智能体 ${agent.name} 当前为免审批 Full 模式，创建账号缺少 chat:full_access 权限，已自动暂停`,
        reasonCode: 'PERMISSION_DENIED',
      }
    }

    if (projectId !== null) {
      const project = await this.deps.sessionStore.getProject(projectId)
      if (!project || (project.agentId && project.agentId !== agent.id)) {
        return {
          eligible: false,
          allowFullAccess: hasFullAccess,
          agent,
          statusReason: 'PROJECT_UNAVAILABLE',
          statusMessage: `关联项目 ${projectId} 不存在或不适用于该智能体，已自动暂停`,
          reasonCode: 'PROJECT_NOT_FOUND',
        }
      }
    }

    return {
      eligible: true,
      allowFullAccess: hasFullAccess,
      agent,
    }
  }

  /**
   * 复核自动化 Run 是否允许在审批、提问、手动恢复或启动恢复后继续执行。
   * 拦截全量备份暂停、异常暂停、规则已删除及创建者撤权等场景。
   */
  async verifyRunResumeEligibility(
    run: Run,
  ): Promise<{ allowResume: boolean; errorReason?: string; errorDetails?: string }> {
    if (run.execution.origin.kind !== 'automation') return { allowResume: true }
    const automation = this.deps.store.get(run.execution.origin.automationId)
    if (!automation) {
      return { allowResume: false, errorReason: 'AUTOMATION_NOT_FOUND', errorDetails: '所属自动化规则已不存在' }
    }
    if (automation.status === 'archived') {
      return { allowResume: false, errorReason: 'AUTOMATION_STATE_CONFLICT', errorDetails: '所属自动化规则已归档' }
    }
    if (
      automation.status === 'paused' &&
      automation.statusReason !== null &&
      automation.statusReason !== 'MANUAL_PAUSE'
    ) {
      return {
        allowResume: false,
        errorReason: automation.statusReason,
        errorDetails: automation.statusMessage ?? '自动化规则处于异常暂停状态，已阻断继续执行',
      }
    }
    const log = this.deps.store.getLog(run.execution.origin.triggerId)
    if (log && log.status === 'needs_review') {
      return {
        allowResume: false,
        errorReason: log.reasonCode ?? 'BACKUP_RESTORED',
        errorDetails: '该次执行标记为需人工核对，已禁止自动接续',
      }
    }
    if (!log || !matchesAutomationRun(log, run) || (log.status !== 'queued' && log.status !== 'running')) {
      return { allowResume: false, errorReason: 'RECONCILE_CONFLICT', errorDetails: '原执行日志与 Run 不匹配，已阻断恢复' }
    }
    const verdict = await this.verifyCreatorEligibility(automation.createdBy, automation.agentId, automation.projectId)
    if (!verdict.eligible) {
      this.deps.store.pauseBySystem(
        automation.id,
        verdict.statusReason ?? 'AUTH_REVOKED',
        verdict.statusMessage ?? null,
        new Date(this.now()).toISOString(),
      )
      this.emitChange({ automationId: automation.id, reason: 'status_changed', status: 'paused', statusReason: verdict.statusReason })
      return {
        allowResume: false,
        errorReason: verdict.reasonCode ?? 'PERMISSION_DENIED',
        errorDetails: verdict.statusMessage,
      }
    }
    return { allowResume: true }
  }

  async list(principal: AuthPrincipal, query: ListAutomationsQuery = {}): Promise<AutomationListResponse> {
    this.assertRealUser(principal)
    const scopedQuery: ListAutomationsQuery = principal.isAdmin
      ? query
      : { ...query, createdBy: principal.userId }
    const items = this.deps.store.list(scopedQuery)
    const views = await Promise.all(items.map((item) => this.buildView(item)))
    return {
      automations: views,
      defaultTimeZone: resolveDefaultIanaTimeZone(this.deps.getSystemTimeZone?.()),
    }
  }

  async get(principal: AuthPrincipal, automationId: string): Promise<AutomationView> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertCanView(principal, existing)
    return this.buildView(existing)
  }

  previewSchedule(principal: AuthPrincipal, input: PreviewAutomationScheduleInput): PreviewAutomationScheduleResponse {
    this.assertRealUser(principal)
    const timeZone = resolveAutomationTimeZone(input.timeZone, this.deps.getSystemTimeZone?.())
    return previewAutomationSchedule(input.schedule, timeZone, this.now(), input.count ?? 5)
  }

  async optimizeDraft(
    principal: AuthPrincipal,
    input: OptimizeAutomationDraftInput,
  ): Promise<OptimizeAutomationDraftResponse> {
    this.assertRealUser(principal)
    assertPrincipalPermission(principal, 'automation:manage')
    assertPrincipalPermission(principal, 'chat:write')
    if (!this.deps.optimizer) {
      throw serviceError('INTERNAL_ERROR', '草稿优化服务尚未装配')
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw serviceError('INVALID_ARGUMENTS', '请提供有效的标题和描述草稿')
    }
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    const description = assertAutomationDescription(input.description)
    const agentId = normalizeAgentId(input.agentId?.trim() || this.deps.defaultAgentId)
    const agent = this.deps.agents.get(agentId)
    if (!agent) throw serviceError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`)
    if (!agent.modelId || (this.deps.isModelAvailable && !this.deps.isModelAvailable(agent.modelId))) {
      throw serviceError('MODEL_NOT_FOUND', `智能体 ${agent.name} 未配置可用模型`)
    }
    if (this.optimizingUsers.has(principal.userId)) {
      throw serviceError('AUTOMATION_OPTIMIZE_BUSY', '已有正在进行的草稿优化请求，请稍候')
    }
    this.optimizingUsers.add(principal.userId)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(serviceError('AUTOMATION_OPTIMIZE_TIMEOUT', '草稿优化请求超时（45 秒）'))
    }, OPTIMIZE_TIMEOUT_MS)
    try {
      return await this.deps.optimizer.optimize({ modelId: agent.modelId, title, description }, controller.signal)
    } finally {
      clearTimeout(timer)
      this.optimizingUsers.delete(principal.userId)
    }
  }

  async create(
    principal: AuthPrincipal,
    input: CreateAutomationInput,
    idempotencyKey?: string,
  ): Promise<{ automation: AutomationView; created: boolean }> {
    this.assertRealUser(principal)
    assertPrincipalPermission(principal, 'automation:manage')
    assertPrincipalPermission(principal, 'chat:write')
    const normalizedKey = normalizeIdempotencyKey(idempotencyKey)
    const fingerprint = normalizedKey
      ? digestPayload({ op: 'create', actor: principal.userId, input })
      : undefined
    if (normalizedKey && fingerprint) {
      const hit = this.lookupIdempotency<string>(`create:${principal.userId}:${normalizedKey}`, fingerprint)
      if (hit) {
        const existing = this.deps.store.get(hit)
        if (existing) return { automation: await this.buildView(existing), created: false }
      }
    }

    const title = normalizeAutomationTitle(input.title)
    if (!title) throw serviceError('INVALID_ARGUMENTS', '请填写自动化标题')
    const description = assertAutomationDescription(input.description)
    const agentId = normalizeAgentId(input.agentId?.trim() || this.deps.defaultAgentId)
    const agent = this.deps.agents.get(agentId)
    if (!agent) throw serviceError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`)
    if (agent.executionMode === 'sandbox') {
      throw serviceError('INVALID_ARGUMENTS', '沙盒模式智能体不支持创建自动化规则')
    }
    assertAgentAccessAllowed(principal, agent)

    let projectId: string | null = null
    if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw serviceError('INVALID_ARGUMENTS', 'projectId 必须为非空字符串或 null')
      }
      projectId = input.projectId.trim()
      const project = await this.deps.sessionStore.getProject(projectId)
      if (!project || (project.agentId && project.agentId !== agent.id)) {
        throw serviceError('PROJECT_NOT_FOUND', '所选项目不存在或不适用于当前智能体')
      }
    }

    const sessionMode = input.sessionMode ?? 'reuse'
    if (!isAutomationSessionMode(sessionMode)) {
      throw serviceError('INVALID_ARGUMENTS', '会话输出模式仅支持 reuse 或 isolated')
    }
    const initialStatus = input.initialStatus ?? 'paused'
    if (initialStatus !== 'enabled' && initialStatus !== 'paused') {
      throw serviceError('INVALID_ARGUMENTS', '初始状态仅支持 enabled 或 paused')
    }

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const timeZone = resolveAutomationTimeZone(input.timeZone, this.deps.getSystemTimeZone?.())
    const normalizedSchedule = normalizeAutomationScheduleInput(
      input.schedule,
      timeZone,
      nowMs,
      initialStatus === 'enabled',
    )
    if (initialStatus === 'enabled') {
      if (!agent.modelId || (this.deps.isModelAvailable && !this.deps.isModelAvailable(agent.modelId))) {
        throw serviceError('MODEL_NOT_FOUND', `智能体 ${agent.name} 未配置可用模型，无法启用`)
      }
      if (normalizedSchedule.highFrequency && input.confirmHighFrequency !== true) {
        throw serviceError(
          'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED',
          '该计划触发间隔小于 5 分钟，会显著增加模型与存储消耗，请确认后再启用',
        )
      }
    }
    const nextRunAt = initialStatus === 'enabled'
      ? computeNextRunAt(normalizedSchedule.scheduleKind, normalizedSchedule.scheduleConfig, timeZone, nowMs)
      : null
    if (initialStatus === 'enabled' && !nextRunAt) {
      throw serviceError('AUTOMATION_SCHEDULE_INVALID', '当前计划没有有效的未来触发时间，无法启用')
    }

    const created = this.deps.store.create({
      id: createAutomationId(),
      title,
      description,
      agentId: agent.id,
      projectId,
      sessionMode,
      scheduleKind: normalizedSchedule.scheduleKind,
      scheduleConfig: normalizedSchedule.scheduleConfig,
      timeZone,
      status: initialStatus,
      statusReason: initialStatus === 'paused' ? 'MANUAL_PAUSE' : null,
      statusMessage: null,
      nextRunAt,
      createdBy: principal.userId,
      now: nowIso,
    })

    if (normalizedKey && fingerprint) {
      this.rememberIdempotency(`create:${principal.userId}:${normalizedKey}`, fingerprint, created.id)
    }
    this.emitChange({ automationId: created.id, reason: 'created', status: created.status })
    if (created.status === 'enabled') this.onWakeScheduler?.()
    return { automation: await this.buildView(created), created: true }
  }

  async update(
    principal: AuthPrincipal,
    automationId: string,
    input: UpdateAutomationInput,
    expectedRevision?: string,
  ): Promise<AutomationView> {
    this.assertRealUser(principal)
    assertPrincipalPermission(principal, 'automation:manage')
    assertPrincipalPermission(principal, 'chat:write')
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertIsCreator(principal, existing)

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    let nextTitle: string | undefined
    if (input.title !== undefined) {
      const normalizedTitle = normalizeAutomationTitle(input.title)
      if (!normalizedTitle) {
        throw serviceError('INVALID_ARGUMENTS', '自动化标题不能为空')
      }
      nextTitle = normalizedTitle
    }
    const nextDescription = input.description !== undefined ? assertAutomationDescription(input.description) : undefined
    const targetAgentId = input.agentId !== undefined ? normalizeAgentId(input.agentId.trim()) : existing.agentId
    const agent = this.deps.agents.get(targetAgentId)
    if (!agent) throw serviceError('AGENT_NOT_FOUND', `Agent not found: ${targetAgentId}`)
    assertAgentAccessAllowed(principal, agent)

    let nextProjectId = existing.projectId
    if (input.projectId !== undefined) {
      if (input.projectId === null || input.projectId === '') {
        nextProjectId = null
      } else if (typeof input.projectId === 'string' && input.projectId.trim()) {
        nextProjectId = input.projectId.trim()
      } else {
        throw serviceError('INVALID_ARGUMENTS', 'projectId 必须为非空字符串或 null')
      }
    }
    if (nextProjectId !== null) {
      const project = await this.deps.sessionStore.getProject(nextProjectId)
      if (!project || (project.agentId && project.agentId !== agent.id)) {
        throw serviceError('PROJECT_NOT_FOUND', '所选项目不存在或不适用于当前智能体')
      }
    }

    const nextSessionMode = input.sessionMode ?? existing.sessionMode
    if (!isAutomationSessionMode(nextSessionMode)) {
      throw serviceError('INVALID_ARGUMENTS', '会话输出模式仅支持 reuse 或 isolated')
    }

    const scheduleChanged = input.schedule !== undefined || input.timeZone !== undefined
    const nextTimeZone = input.timeZone !== undefined
      ? resolveAutomationTimeZone(input.timeZone, this.deps.getSystemTimeZone?.())
      : existing.timeZone

    let nextScheduleKind = existing.scheduleKind
    let nextScheduleConfig = existing.scheduleConfig
    let nextRunAt = existing.nextRunAt
    let nextStatus = existing.status
    let nextStatusReason = existing.statusReason
    let nextStatusMessage = existing.statusMessage

    if (scheduleChanged) {
      if (input.schedule !== undefined) {
        const normalized = normalizeAutomationScheduleInput(
          input.schedule,
          nextTimeZone,
          nowMs,
          existing.status === 'enabled',
        )
        if (existing.status === 'enabled' && normalized.highFrequency && input.confirmHighFrequency !== true) {
          throw serviceError(
            'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED',
            '高频执行会显著增加模型与存储消耗，请确认后再保存',
          )
        }
        nextScheduleKind = normalized.scheduleKind
        nextScheduleConfig = normalized.scheduleConfig
      }
      if (existing.status === 'enabled') {
        nextRunAt = computeNextRunAt(nextScheduleKind, nextScheduleConfig, nextTimeZone, nowMs)
        if (!nextRunAt) {
          throw serviceError('AUTOMATION_SCHEDULE_INVALID', '修改后的计划没有有效的未来触发时间')
        }
      } else if (existing.status === 'completed' && input.schedule !== undefined) {
        // 一次性已结束规则被编辑新计划后转为暂停态，由用户显式启用。
        nextStatus = 'paused'
        nextStatusReason = 'MANUAL_PAUSE'
        nextStatusMessage = null
        nextRunAt = null
      }
    }

    this.assertRuleNotDeleting(automationId)
    const updated = this.deps.store.update(
      automationId,
      {
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextDescription !== undefined ? { description: nextDescription } : {}),
        ...(input.agentId !== undefined ? { agentId: agent.id } : {}),
        ...(input.projectId !== undefined ? { projectId: nextProjectId } : {}),
        ...(input.sessionMode !== undefined ? { sessionMode: nextSessionMode } : {}),
        ...(scheduleChanged ? {
          scheduleKind: nextScheduleKind,
          scheduleConfig: nextScheduleConfig,
          timeZone: nextTimeZone,
          nextRunAt,
          status: nextStatus,
          statusReason: nextStatusReason,
          statusMessage: nextStatusMessage,
        } : {}),
        now: nowIso,
      },
      expectedRevision,
    )
    if (!updated) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)

    if (nextTitle !== undefined && updated.sessionMode === 'reuse' && updated.sessionId && this.deps.syncSessionTitle) {
      await this.deps.syncSessionTitle(updated.sessionId, nextTitle).catch(() => undefined)
    }
    this.emitChange({ automationId: updated.id, reason: 'updated', status: updated.status })
    if (scheduleChanged && updated.status === 'enabled') this.onWakeScheduler?.()
    return this.buildView(updated)
  }

  async enable(
    principal: AuthPrincipal,
    automationId: string,
    input: EnableAutomationInput = {},
    expectedRevision?: string,
  ): Promise<AutomationView> {
    this.assertRealUser(principal)
    assertPrincipalPermission(principal, 'automation:manage')
    assertPrincipalPermission(principal, 'chat:write')
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertIsCreator(principal, existing)
    if (existing.status === 'archived') {
      throw serviceError('AUTOMATION_STATE_CONFLICT', '已归档的自动化规则不可重新启用')
    }
    if (existing.sessionMode === 'reuse' && existing.statusReason === 'SESSION_DELETED') {
      throw serviceError('AUTOMATION_SESSION_UNAVAILABLE', '专属会话已被删除，旧规则不可重新启用，请新建规则')
    }
    if (existing.sessionMode === 'reuse' && existing.sessionId) {
      const boundSession = await this.deps.sessionStore.getSession(existing.sessionId, existing.agentId)
      if (!boundSession) {
        this.deps.store.pauseBySystem(existing.id, 'SESSION_DELETED', '专属会话已不存在，请新建规则', new Date(this.now()).toISOString())
        throw serviceError('AUTOMATION_SESSION_UNAVAILABLE', '专属会话已不存在，请新建规则')
      }
    }

    const eligibility = await this.verifyCreatorEligibility(existing.createdBy, existing.agentId, existing.projectId)
    if (!eligibility.eligible) {
      throw serviceError(eligibility.reasonCode ?? 'AUTOMATION_STATE_CONFLICT', eligibility.statusMessage ?? '当前不满足启用条件')
    }

    if (isHighFrequencySchedule(existing.scheduleKind, existing.scheduleConfig) && input.confirmHighFrequency !== true) {
      throw serviceError(
        'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED',
        '该计划触发间隔小于 5 分钟，会显著增加模型与存储消耗，请确认后再启用',
      )
    }

    const nowMs = this.now()
    const nextRunAt = computeNextRunAt(existing.scheduleKind, existing.scheduleConfig, existing.timeZone, nowMs)
    if (!nextRunAt) {
      throw serviceError(
        existing.scheduleKind === 'once' ? 'AUTOMATION_ONE_SHOT_IN_PAST' : 'AUTOMATION_SCHEDULE_INVALID',
        existing.scheduleKind === 'once'
          ? '一次性计划时间已过，请先修改触发时间后再启用'
          : '该计划没有有效的未来触发时间，无法启用',
      )
    }

    this.assertRuleNotDeleting(automationId)
    const updated = this.deps.store.transitionStatus(
      automationId,
      {
        status: 'enabled',
        statusReason: null,
        statusMessage: null,
        nextRunAt,
        now: new Date(nowMs).toISOString(),
      },
      expectedRevision,
    )
    if (!updated) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    this.emitChange({ automationId: updated.id, reason: 'status_changed', status: updated.status })
    this.onWakeScheduler?.()
    return this.buildView(updated)
  }

  async pause(
    principal: AuthPrincipal,
    automationId: string,
    expectedRevision?: string,
  ): Promise<AutomationView> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertCanControl(principal, existing)
    if (existing.status === 'archived') {
      throw serviceError('AUTOMATION_STATE_CONFLICT', '已归档的自动化规则不可暂停')
    }
    if (existing.status === 'completed') {
      throw serviceError('AUTOMATION_STATE_CONFLICT', '一次性计划已结束，无需暂停')
    }
    const reason: AutomationStatusReason =
      existing.status === 'paused' && existing.statusReason && existing.statusReason !== 'MANUAL_PAUSE'
        ? existing.statusReason
        : 'MANUAL_PAUSE'
    const message = reason === 'MANUAL_PAUSE' ? null : existing.statusMessage
    this.assertRuleNotDeleting(automationId)
    const updated = this.deps.store.transitionStatus(
      automationId,
      {
        status: 'paused',
        statusReason: reason,
        statusMessage: message,
        nextRunAt: null,
        now: new Date(this.now()).toISOString(),
      },
      expectedRevision,
    )
    if (!updated) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    this.emitChange({ automationId: updated.id, reason: 'status_changed', status: updated.status, statusReason: updated.statusReason })
    return this.buildView(updated)
  }

  async archive(
    principal: AuthPrincipal,
    automationId: string,
    expectedRevision?: string,
  ): Promise<AutomationView> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertIsCreator(principal, existing)
    if (existing.status === 'archived') return this.buildView(existing)
    this.assertRuleNotDeleting(automationId)
    const updated = this.deps.store.transitionStatus(
      automationId,
      {
        status: 'archived',
        statusReason: null,
        statusMessage: null,
        nextRunAt: null,
        now: new Date(this.now()).toISOString(),
        requireIdle: true,
      },
      expectedRevision,
    )
    if (!updated) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    this.emitChange({ automationId: updated.id, reason: 'status_changed', status: updated.status })
    return this.buildView(updated)
  }

  /**
   * 永久删除自动化规则：须非启用且无在途执行；
   * 同步清理该规则在 Agent 库关联的全部专属会话（兼容 reuse 单会话与 isolated 多会话），解除对项目与 Agent 的引用。
   */
  async delete(
    principal: AuthPrincipal,
    automationId: string,
    expectedRevision?: string,
  ): Promise<DeleteAutomationResponse> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertCanControl(principal, existing)
    if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
      throw serviceError('RESOURCE_VERSION_CONFLICT', '自动化规则已被其他操作修改，请刷新后重试')
    }
    if (existing.status === 'enabled') {
      throw serviceError('AUTOMATION_STATE_CONFLICT', '请先暂停或归档该自动化规则后再删除')
    }
    if (this.deps.store.getActiveLog(automationId)) {
      throw serviceError('AUTOMATION_BUSY', '自动化规则仍有未结束的执行任务，无法删除')
    }

    this.assertRuleNotDeleting(automationId)
    this.deletingRules.add(automationId)
    try {
      const sessionIds = this.deps.store.listSessionIdsForAutomation(automationId)
      if (sessionIds.some((sessionId) => this.submittingFollowups.has(sessionId))) {
        throw serviceError('AUTOMATION_BUSY', '关联会话有续聊正在提交，未删除任何会话')
      }
      await this.deps.assertSessionsDeletable(sessionIds)
      const deletedSessionIds: string[] = []
      for (const sessionId of sessionIds) {
        this.deletingRuleSessions.add(sessionId)
        try {
          const deleted = await this.deps.sessionStore.deleteSession(sessionId)
          if (deleted) deletedSessionIds.push(sessionId)
        } finally {
          this.deletingRuleSessions.delete(sessionId)
        }
      }
      const deleted = this.deps.store.delete(automationId, expectedRevision)
      if (deleted) this.emitChange({ automationId, reason: 'deleted' })
      return { deleted, automationId, deletedSessionIds }
    } finally {
      this.deletingRules.delete(automationId)
    }
  }

  private assertRuleNotDeleting(automationId: string): void {
    if (this.deletingRules.has(automationId)) throw serviceError('AUTOMATION_BUSY', '自动化规则正在删除')
  }

  async runNow(
    principal: AuthPrincipal,
    automationId: string,
    idempotencyKey?: string,
  ): Promise<RunAutomationNowResponse> {
    this.assertRealUser(principal)
    assertPrincipalPermission(principal, 'automation:manage')
    assertPrincipalPermission(principal, 'chat:write')
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertIsCreator(principal, existing)

    const normalizedKey = normalizeIdempotencyKey(idempotencyKey)
    const fingerprint = normalizedKey
      ? digestPayload({ op: 'run_now', actor: principal.userId, automationId })
      : undefined
    if (normalizedKey && fingerprint) {
      const hit = this.lookupIdempotency<{ logId: string; alreadyRunning: boolean }>(
        `run_now:${principal.userId}:${automationId}:${normalizedKey}`,
        fingerprint,
      )
      if (hit) {
        const log = this.deps.store.getLog(hit.logId)
        const latest = this.deps.store.get(automationId)
        if (log && latest) {
          return {
            automation: await this.buildView(latest),
            log: await this.buildLogView(log),
            alreadyRunning: hit.alreadyRunning,
          }
        }
      }
    }

    const eligibility = await this.verifyCreatorEligibility(existing.createdBy, existing.agentId, existing.projectId)
    if (!eligibility.eligible) {
      throw serviceError(eligibility.reasonCode ?? 'AUTOMATION_STATE_CONFLICT', eligibility.statusMessage ?? '当前不满足运行条件')
    }
    if (existing.sessionMode === 'reuse' && existing.sessionId) {
      const boundSession = await this.deps.sessionStore.getSession(existing.sessionId, existing.agentId)
      if (!boundSession) {
        this.deps.store.pauseBySystem(existing.id, 'SESSION_DELETED', '专属会话已被删除，请新建规则', new Date(this.now()).toISOString())
        throw serviceError('AUTOMATION_SESSION_UNAVAILABLE', '专属会话已被删除，无法手动运行')
      }
    }

    this.assertRuleNotDeleting(automationId)
    const result = this.deps.store.triggerManualRun(automationId, new Date(this.now()).toISOString())
    if (normalizedKey && fingerprint) {
      this.rememberIdempotency(
        `run_now:${principal.userId}:${automationId}:${normalizedKey}`,
        fingerprint,
        { logId: result.log.id, alreadyRunning: result.alreadyRunning },
      )
    }
    if (!result.alreadyRunning) {
      this.emitChange({ automationId, logId: result.log.id, reason: 'log_updated', logStatus: result.log.status })
      this.onWakeScheduler?.()
    }
    return {
      automation: await this.buildView(result.automation),
      log: await this.buildLogView(result.log),
      alreadyRunning: result.alreadyRunning,
    }
  }

  async stopLog(
    principal: AuthPrincipal,
    automationId: string,
    logId: string,
  ): Promise<AutomationLogView> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertCanControl(principal, existing)
    const log = this.deps.store.getLog(logId)
    if (!log || log.automationId !== automationId) {
      throw serviceError('AUTOMATION_LOG_NOT_FOUND', `自动化执行日志不存在: ${logId}`)
    }
    if (log.status !== 'queued' && log.status !== 'running') {
      return this.buildLogView(log)
    }

    // 若已预分配 runId 且 Agent 库已创建 Run，统一走既有 TaskRuntime.cancel。
    if (log.runId) {
      const existingRun = await this.deps.sessionStore.getRun(log.runId, log.agentId)
      if (existingRun) {
        if (!isRunTerminalStatus(existingRun.status)) {
          await this.deps.runtime.cancel(existingRun.id)
        }
        const latestLog = this.deps.store.getLog(logId) ?? log
        return this.buildLogView(latestLog)
      }
    }

    // 尚未建 Run 的排队记录直接收口为 cancelled 并释放执行位。
    const settled = this.deps.store.settleLog(logId, {
      status: 'cancelled',
      reasonCode: 'USER_CANCELLED',
      finishedAt: new Date(this.now()).toISOString(),
    }) ?? log
    this.emitChange({ automationId, logId: settled.id, reason: 'log_updated', logStatus: settled.status })
    return this.buildLogView(settled)
  }

  async listLogs(
    principal: AuthPrincipal,
    automationId: string,
    cursor?: string,
    limit = 20,
  ): Promise<AutomationLogListResponse> {
    this.assertRealUser(principal)
    const existing = this.deps.store.get(automationId)
    if (!existing) throw serviceError('AUTOMATION_NOT_FOUND', `自动化规则不存在: ${automationId}`)
    assertCanView(principal, existing)
    const page = this.deps.store.listLogsPage(automationId, cursor, limit)
    const logs = await Promise.all(page.logs.map((log) => this.buildLogView(log)))
    return { logs, nextCursor: page.nextCursor }
  }

  /** 删项目联防：任意状态自动化关联该项目一律拦截。 */
  assertProjectDeletable(projectId: string): void {
    const linked = this.deps.store.listByProject(projectId)
    if (linked.length > 0) {
      const names = linked.slice(0, 3).map((item) => `「${item.title}」`).join('、')
      throw serviceError(
        'PROJECT_IN_USE',
        `该项目仍关联 ${linked.length} 条自动化任务（${names}${linked.length > 3 ? '等' : ''}），请先取消关联或删除对应自动化后再删除项目`,
      )
    }
  }

  /** 删 Agent 联防：任意状态自动化关联该 Agent 一律拦截。 */
  getAgentDeletionBlockers(agentId: string): readonly string[] {
    const linked = this.deps.store.listByAgent(agentId)
    if (linked.length === 0) return []
    const names = linked.slice(0, 3).map((item) => `「${item.title}」`).join('、')
    return [`仍关联 ${linked.length} 条自动化任务（${names}${linked.length > 3 ? '等' : ''}），请先取消或删除对应自动化后再删除智能体`]
  }

  /**
   * 删专属会话联防（供 StorageFacade.deleteSession 内部回调）：
   * - 正在执行删除自动化规则时直接放行；
   * - 有在途日志时拦截（SESSION_BUSY）；
   * - reuse 模式唯一会话须先暂停或归档规则，并在提交前标记规则为 paused + SESSION_DELETED。
   */
  prepareAutomationSessionDeletion(sessionId: string, sessionKey: string): (() => void) | null {
    if (this.deletingRuleSessions.has(sessionId)) return null
    let parts
    try { parts = parseSessionKey(sessionKey) } catch { return null }
    if (parts.kind !== 'automation') return null
    if (this.submittingFollowups.has(sessionId)) throw serviceError('SESSION_BUSY', '续聊正在提交，暂不可删除会话')

    const automation = this.deps.store.findBySessionId(sessionId)
    if (!automation) return null
    this.assertRuleNotDeleting(automation.id)
    const active = this.deps.store.getActiveLog(automation.id)
    if (active && (automation.sessionId === sessionId || active.sessionId === sessionId)) {
      throw serviceError('SESSION_BUSY', '关联的自动化任务仍在执行或排队中，请等待结束或先停止')
    }
    if (automation.sessionMode === 'reuse' && automation.sessionId === sessionId) {
      if (automation.status === 'enabled') {
        throw serviceError('AUTOMATION_STATE_CONFLICT', '请先暂停或归档关联的自动化规则，再删除专属会话')
      }
      return () => {
        this.deps.store.pauseBySystem(
          automation.id,
          'SESSION_DELETED',
          '专属会话已被手动删除，保留历史日志；如需继续请新建自动化规则',
          new Date(this.now()).toISOString(),
        )
        this.emitChange({ automationId: automation.id, reason: 'status_changed', status: 'paused', statusReason: 'SESSION_DELETED' })
      }
    }
    return null
  }

  /** 按会话 Key 与 ID 反查所属自动化 ID（供 computeSessionCapabilities 与通知投影使用）。 */
  resolveAutomationIdForSession(sessionId: string, sessionKey: string): string | undefined {
    try {
      const parts = parseSessionKey(sessionKey)
      if (parts.kind !== 'automation') return undefined
      const fromStore = this.deps.store.findBySessionId(sessionId)
      return fromStore?.id ?? (parts.routeId.startsWith('auto_') ? parts.routeId : undefined)
    } catch {
      return undefined
    }
  }

  async buildView(auto: Automation): Promise<AutomationView> {
    const agent = this.deps.agents.get(auto.agentId)
    const latest = this.deps.store.getLatestLog(auto.id)
    const active = this.deps.store.getActiveLog(auto.id)
    let activeRunStatus: AutomationView['activeRunStatus'] = null
    if (active?.runId) {
      const liveRun = await this.deps.sessionStore.getRunState(active.runId).catch(() => null)
      if (liveRun && !isRunTerminalStatus(liveRun.status)) {
        activeRunStatus = liveRun.status
      }
    }
    let sessionAvailability: AutomationView['sessionAvailability'] = 'uncreated'
    if (auto.sessionMode === 'reuse' && auto.sessionId) {
      if (auto.statusReason === 'SESSION_DELETED') {
        sessionAvailability = 'deleted'
      } else {
        const exists = await this.deps.sessionStore.getSession(auto.sessionId, auto.agentId).catch(() => null)
        sessionAvailability = exists ? 'available' : 'deleted'
      }
    }
    return {
      ...auto,
      effectiveAccessMode: agent ? (agent.accessMode ?? 'auto') : null,
      canManualRun: canManualRunAutomation(auto) && sessionAvailability !== 'deleted',
      lastLog: latest ? {
        id: latest.id,
        source: latest.source,
        status: latest.status,
        scheduledAt: latest.scheduledAt,
        sessionId: latest.sessionId,
        runId: latest.runId,
        reasonCode: latest.reasonCode,
        createdAt: latest.createdAt,
        startedAt: latest.startedAt,
        finishedAt: latest.finishedAt,
      } : null,
      activeRunStatus,
      sessionAvailability,
    }
  }

  async buildLogView(log: AutomationLog): Promise<AutomationLogView> {
    let liveRunStatus: AutomationLogView['liveRunStatus'] = null
    if (log.status === 'running' && log.runId) {
      const liveRun = await this.deps.sessionStore.getRunState(log.runId).catch(() => null)
      if (liveRun) liveRunStatus = liveRun.status
    }
    let sessionAvailable = false
    if (log.sessionId) {
      const session = await this.deps.sessionStore.getSession(log.sessionId, log.agentId).catch(() => null)
      sessionAvailable = Boolean(session)
    }
    return {
      ...log,
      liveRunStatus,
      sessionAvailable,
    }
  }

  private lookupIdempotency<T>(key: string, fingerprint: string): T | null {
    this.pruneIdempotency()
    const entry = this.idempotencyCache.get(key)
    if (!entry) return null
    if (entry.fingerprint !== fingerprint) {
      throw serviceError('IDEMPOTENCY_CONFLICT', '相同的 Idempotency-Key 对应了不同的请求参数')
    }
    return entry.result as T
  }

  private rememberIdempotency<T>(key: string, fingerprint: string, result: T): void {
    this.pruneIdempotency()
    this.idempotencyCache.set(key, {
      fingerprint,
      expiresAt: this.now() + IDEMPOTENCY_TTL_MS,
      result,
    })
    while (this.idempotencyCache.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotencyCache.keys().next().value
      if (oldest === undefined) break
      this.idempotencyCache.delete(oldest)
    }
  }

  private pruneIdempotency(): void {
    const now = this.now()
    for (const [key, entry] of this.idempotencyCache) {
      if (entry.expiresAt <= now) this.idempotencyCache.delete(key)
    }
  }
}

function assertPrincipalPermission(principal: AuthPrincipal, code: 'automation:manage' | 'chat:write' | 'chat:full_access'): void {
  if (principal.isAdmin || principal.permissionSet.has(code)) return
  throw serviceError('PERMISSION_DENIED', `当前账号缺少执行此操作的权限（${code}）`)
}

function assertAgentAccessAllowed(principal: AuthPrincipal, agent: AgentConfig): void {
  if ((agent.accessMode ?? 'auto') === 'full') {
    assertPrincipalPermission(principal, 'chat:full_access')
  }
}

function assertIsCreator(principal: AuthPrincipal, automation: Automation): void {
  if (automation.createdBy !== principal.userId) {
    throw serviceError('AUTOMATION_FORBIDDEN', '仅规则创建者可执行此操作')
  }
}

function assertCanView(principal: AuthPrincipal, automation: Automation): void {
  if (principal.isAdmin || automation.createdBy === principal.userId) return
  throw serviceError('AUTOMATION_FORBIDDEN', '无权查看该自动化规则')
}

function assertCanControl(principal: AuthPrincipal, automation: Automation): void {
  if (principal.isAdmin || automation.createdBy === principal.userId) return
  throw serviceError('AUTOMATION_FORBIDDEN', '仅规则创建者或管理员可执行此操作')
}

function normalizeIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed !== raw || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw serviceError('INVALID_ARGUMENTS', 'Idempotency-Key 必须为 1–256 位不含控制字符的字符串')
  }
  return trimmed
}

function digestPayload(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function serviceError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
