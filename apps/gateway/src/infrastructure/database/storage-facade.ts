import { assertSessionRecord, parseSessionExecutionSettings } from '@keiko/protocol'
import { attachmentStorageError } from '../attachment-space.js'
import { resourceVersionConflict } from '../../transport/http/concurrency.js'
import type { RunQuestion, QuestionItem, ResolveQuestionInput } from '@keiko/protocol'
import type { HistoryBaseline, HistoryBatchInput, HistoryMessage, HistoryNewInput, HistoryPageInput } from '@keiko/protocol'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  KeikoStorageError,
  STORAGE_ERROR_CODES,
  assertRunExecutionSnapshot,
  assertRunExecutionSessionBinding,
  normalizeAgentId,
  normalizeSessionKey,
  parseSessionKey,
  isSessionMode,
  isRunTerminalStatus,
  isRunCancelPending,
  isAccessMode,
  DEFAULT_SESSION_ROUTING_SETTINGS,
  getSessionExpiresAt,
  type SessionHistoryCleanupSettings,
  type SessionHistoryScan,
  type ExpiredSession,
  type Approval,
  type ApprovalDecision,
  type AuthorizationDecision,
  type Message,
  type NotificationAttentionItem,
  type NotificationEventPayload,
  type Run,
  type RunEvent,
  type RunStatus,
  type Session,
  type SessionTitleJob,
  type SessionTitleStore,
  type SessionSummary,
  type SessionMessageIndex,
  type UpdateSessionInput,
  type SessionKey,
  type SessionRouteSnapshot,
  type SessionDeleteArgs,
  type SessionDeletionPort,
  type SkillLoadedEventData,
  type ToolInvocationRecord,
  type ToolResult,
  type Project,
  type UpdateProjectInput,
  type SessionStore,
  type SessionPermissionRuntimePort,
  type SessionRunAccessPolicyUpdate,
  type SessionRouteStore,
  type McpRunSnapshot,
  type ConversationReadSnapshot,
} from '@keiko/protocol'
import type { AgentStoreManager } from './agent-store-manager.js'
import { SqliteAgentStore } from './sqlite-agent-store.js'
import { failedMcpFileDelivery, type McpResultFileSource } from './sqlite-session-files.js'
import type { SqliteGlobalStore } from './sqlite-global-store.js'
import type { StorageCoordinator } from './storage-coordinator.js'

/** 公共 ID 按全局归属定位；宿主已经持有所属 Agent 时只访问信任的单库。 */
export class StorageFacade implements SessionStore, SessionRouteStore, SessionTitleStore {
  private sessionPermissions?: SessionPermissionRuntimePort
  private mcpAdmission?: (snapshot: McpRunSnapshot | undefined) => void
  private readonly agents = new Map<string, SqliteAgentStore>()
  private readonly sessionTitleJobs = new Map<string, SessionTitleJob>()
  private readonly claimedTitles = new Set<string>()
  private sessionCleanupAdmission: (sessionId: string) => void = () => undefined

  private sessionDeletions?: SessionDeletionPort

  /** 宿主先装配共享删除事实，再允许执行入口使用；Agent Store 不直接访问全局库。 */
  installSessionDeletions(port: SessionDeletionPort): void { this.sessionDeletions = port }

  /** Session ID 的后续消息清理占用与删除意图共同参与创建准入。 */
  installSessionCleanupAdmission(validate: (sessionId: string) => void): void { this.sessionCleanupAdmission = validate }

  /** 权限切换先取得运行期会话门禁，再进入存储准入；禁止在持有存储准入时反向调用。 */
  installSessionPermissions(runtime: SessionPermissionRuntimePort): void { this.sessionPermissions = runtime }

  /** 同步读取持久化 Job 的内存索引，供渠道事务及执行最终门禁使用。 */
  getSessionDeletion(sessionId: string): SessionDeleteArgs | null { return this.deletions().find(sessionId) }

  private deletions(): SessionDeletionPort {
    if (!this.sessionDeletions) throw consistencyError('Session deletion handler is not installed')
    return this.sessionDeletions
  }

  /** 删除持有准入时读取占用；历史会话本身不构成阻断。 */
  async assertAgentIdleWithinAdmission(agentId: string): Promise<void> {
    const db = this.manager.getDatabase(agentId)
    if (db.prepare("SELECT 1 FROM runs WHERE status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling') LIMIT 1").get()) {
      throw Object.assign(new Error('智能体仍有未结束任务'), { code: 'AGENT_IN_USE' })
    }
    const sessions = db.prepare('SELECT id FROM sessions').all() as { id: string }[]
    for (const session of sessions) {
      if (this.claimedTitles.has(session.id) || await this.isSessionExecutorActive(session.id)) {
        throw Object.assign(new Error('智能体仍有执行器或文件操作未退出'), { code: 'AGENT_IN_USE' })
      }
    }
    const receipts = this.deletions().list(agentId)
    for (const session of receipts) {
      if (await this.isSessionExecutorActive(session.sessionId)) throw Object.assign(new Error('会话仍被占用'), { code: 'AGENT_IN_USE' })
    }
  }

  /** 不持锁等待文件或执行器；调用方已完成占用检查并设置目标门禁。 */
  closeAgentWithinAdmission(agentId: string): void {
    if (this.manager.isOpen(agentId)) {
      const sessions = this.manager.getDatabase(agentId).prepare('SELECT id FROM sessions').all() as { id: string }[]
      for (const session of sessions) this.sessionTitleJobs.delete(session.id)
    }
    this.agents.delete(agentId)
    this.content.invalidateAgent(agentId)
    this.manager.closeAgent(agentId)
  }
  private directoryAdmission: (path: string) => void = () => undefined
  private agentAdmission: (agentId: string) => void = () => undefined
  private sandboxRunAdmission?: (session: Session) => void
  private discardToolFiles?: import('@keiko/protocol').SandboxFileStorePort['discardStagedFiles']
  private toolResultFileCommitter?: NonNullable<Parameters<SqliteAgentStore['saveToolResultAtomic']>[0]['commitStagedFiles']>
  private reclaimRevokedFiles?: (session: Pick<Session, 'id' | 'agentId'>) => Promise<void>

  /** 宿主注入当前 Agent 名单检查；新引用必须在统一准入内复核，历史读取不受影响。 */
  installAgentAdmission(validate: (agentId: string) => void): void { this.agentAdmission = validate }

  /** 新会话、项目及渠道入站在持有统一准入时调用，拒绝移除后仍在排队的旧目标。 */
  assertAgentAvailable(agentId: string): void { this.agentAdmission(normalizeAgentId(agentId)) }

  private currentRunConfiguration: (run: Run, session: Session) => Pick<import('@keiko/protocol').RunExecutionConfig, 'modelId' | 'contextWindow' | 'limits'> | undefined = () => undefined
  private executingConfigurations: () => readonly import('@keiko/protocol').RunExecutionConfig[] = () => []

  /** 宿主提供当前模型元数据及执行期资源引用；历史查询不重新装配 Skill、MCP 或提示词。 */
  installRunConfigurationReaders(
    model: typeof this.currentRunConfiguration,
    executing: typeof this.executingConfigurations,
  ): void {
    this.currentRunConfiguration = model
    this.executingConfigurations = executing
  }

  /** 工作树删除先关闭新引用；所有目录持久化在同一存储准入内复核。 */
  installDirectoryAdmission(validate: (path: string) => void): void {
    this.directoryAdmission = validate
  }

  /** 沙盒执行准入校验：在新建与重开 Run 时核对会话执行模式、当前 Agent 配置与平台能力。 */
  installSandboxRunAdmission(validate: (session: Session) => void): void {
    this.sandboxRunAdmission = validate
  }

  /** 工具结果事务同步发布文件，事务外丢弃暂存及回收被编辑撤销的受管结果。 */
  installToolResultFileCommitter(
    commit: (session: Pick<Session, 'id' | 'agentId' | 'executionMode'>, fileIds: readonly string[], mcp?: McpResultFileSource) => readonly import('@keiko/protocol').FileAttachment[],
    discard?: import('@keiko/protocol').SandboxFileStorePort['discardStagedFiles'],
    reclaim?: (session: Pick<Session, 'id' | 'agentId'>) => Promise<void>,
  ): void {
    this.toolResultFileCommitter = commit
    this.discardToolFiles = discard
    this.reclaimRevokedFiles = reclaim
  }
  private channelRunAdmission?: (
    params: { run: Run; userMessage: Message },
    session: Session,
  ) => Promise<void>
  constructor(
    private readonly global: SqliteGlobalStore,
    private readonly manager: AgentStoreManager,
    private readonly coordinator: StorageCoordinator,
    private readonly isExecutorActive: (sessionId: string) => boolean | Promise<boolean>,
    private readonly historyCleanup: SessionHistoryCleanupSettings = DEFAULT_SESSION_ROUTING_SETTINGS.historyCleanup,
    private readonly isSessionOperationActive: (sessionId: string) => boolean = () => false,
    private readonly content: import('@keiko/protocol').ConversationContentPort,
  ) {
    // 幂等身份跨库唯一且目标必须可定位，损坏绑定不能被当作一次新的创建。
    const hashes = new Set<string>()
    for (const identity of manager.listDatabases()) {
      const db = manager.getDatabase(identity.agentId)
      const bindings = db.prepare("SELECT session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, data, data_id AS hash, json_extract(data, '$.targetSessionId') AS target FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency'").iterate() as Iterable<import('@keiko/protocol').SessionRecordEnvelope & { data: string; hash: string; target: string }>
      for (const binding of bindings) {
        assertSessionRecord({ ...binding, data: JSON.parse(binding.data) })
        if (hashes.has(binding.hash) || !db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(binding.target)) {
          throw consistencyError('Creation key binding is duplicated or orphaned')
        }
        hashes.add(binding.hash)
      }
    }
  }

  private readonly eventListeners = new Map<string, Set<() => void>>()
  private readonly sessionEventListeners = new Map<string, Map<string, Set<(notice?: { deltasOnly?: boolean }) => void>>>()
  private readonly overviewListeners = new Set<(agentId?: string) => void>()
  private readonly notificationListeners = new Set<(event: NotificationEventPayload) => void>()
  private notificationStager?: (agentId: string, event: NotificationEventPayload) => boolean
  private automationGuards?: {
    assertProjectDeletable: (projectId: string) => void
    prepareSessionDeletion: (sessionId: string, sessionKey: string) => (() => void) | null
    assertFollowupAdmission: (session: Session, operatorId: string, accessMode: import('@keiko/protocol').AccessMode) => void
  }

  /** 注册跨库自动化联防：项目与会话删除、独立输出的直发最终准入。 */
  setAutomationGuards(guards: NonNullable<StorageFacade['automationGuards']>): void {
    this.automationGuards = guards
  }

  /** 只查询已知归属的 Agent 库；准入持锁时也可直接使用，不递归获取协调锁。 */
  readAutomationRunState(session: Session, runId: string): (import('@keiko/protocol').RunState & Pick<Run, 'execution'>) | null {
    return this.agentForRead(session.agentId)?.readAutomationRunState(session, runId) ?? null
  }

  /** 仅由自动化规则改标题时内部同步已绑定的专属会话显示标题。 */
  async syncAutomationSessionTitle(sessionId: string, title: string): Promise<void> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      if (!session || parseSessionKey(session.sessionKey).kind !== 'automation') return
      this.agent(session.agentId).syncAutomationSessionTitle(session.id, title)
    })
  }
  private wakeChannelDelivery: () => void = () => undefined

  /** 只在可能登记正式发件的事务提交后唤醒；流式事件由投递侧按内存预览节奏读取。 */
  installChannelDeliveryWake(wake: () => void): void { this.wakeChannelDelivery = wake }

  /** 安装外层事务通知暂存器，使跨存储组件的嵌套事务也在最外层提交成功后统一发布通知。 */
  installNotificationStager(stage: (agentId: string, event: NotificationEventPayload) => boolean): void {
    this.notificationStager = stage
  }

  /** 订阅前先注册监听，之后读取持久事件；注销时清除空集合。 */
  subscribeEvents(agentId: string, listener: () => void): () => void {
    const id = normalizeAgentId(agentId)
    const listeners = this.eventListeners.get(id) ?? new Set<() => void>()
    listeners.add(listener)
    this.eventListeners.set(id, listeners)
    return () => { listeners.delete(listener); if (!listeners.size) this.eventListeners.delete(id) }
  }

  /** 按会话范围订阅已提交事件唤醒，避免同 Agent 下其他会话的高频 delta 误唤醒。 */
  subscribeSessionEvents(
    agentId: string,
    sessionId: string,
    listener: (notice?: { deltasOnly?: boolean }) => void,
  ): () => void {
    const id = normalizeAgentId(agentId)
    let bySession = this.sessionEventListeners.get(id)
    if (!bySession) {
      bySession = new Map()
      this.sessionEventListeners.set(id, bySession)
    }
    const listeners = bySession.get(sessionId) ?? new Set<(notice?: { deltasOnly?: boolean }) => void>()
    listeners.add(listener)
    bySession.set(sessionId, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) bySession.delete(sessionId)
      if (!bySession.size) this.sessionEventListeners.delete(id)
    }
  }

  /** 订阅跨所有 Agent 的会话概览与活跃状态变更（已屏蔽高频流式 delta）。 */
  subscribeOverviewChanges(listener: (agentId?: string) => void): () => void {
    this.overviewListeners.add(listener)
    return () => { this.overviewListeners.delete(listener) }
  }

  /** 订阅事务提交后发布的实时离散业务通知事件（审批、提问、完成、失败、显式中断）。 */
  subscribeNotificationEvents(listener: (event: NotificationEventPayload) => void): () => void {
    this.notificationListeners.add(listener)
    return () => { this.notificationListeners.delete(listener) }
  }

  /** 在 SQLite 最外层事务提交后向通知监听者派发离散事件；单个监听者异常互不影响。 */
  publishNotificationEvents(events: readonly NotificationEventPayload[]): void {
    if (!events.length || !this.notificationListeners.size) return
    for (const event of events) {
      for (const listener of [...this.notificationListeners]) {
        try { listener(event) } catch { /* 单个客户端异常不得阻断其他通知订阅者。 */ }
      }
    }
  }

  /** 显式通知概览监听者（如 Agent 增删等非单库事务路径）。 */
  notifyOverviewChanged(agentId?: string): void {
    for (const listener of this.overviewListeners) {
      try { listener(agentId) } catch { /* 概览唤醒失败不影响业务提交，重连或下一次变更自动校准。 */ }
    }
  }

  /** 仅在 SQLite 最外层事务已提交后调用，不携带正文或推进任何事件序号。 */
  notifyEventsCommitted(
    agentId: string,
    notice?: {
      affectsOverview: boolean
      sessionIds: ReadonlySet<string> | null
      deltasOnly?: boolean
      notifications?: readonly NotificationEventPayload[]
    },
  ): void {
    for (const listener of this.eventListeners.get(agentId) ?? []) {
      try { listener() } catch { /* 通知失败由客户端持久游标和兜底检查补读。 */ }
    }
    const bySession = this.sessionEventListeners.get(agentId)
    if (bySession) {
      const sessionNotice = notice?.deltasOnly === true ? { deltasOnly: true } : undefined
      if (notice?.sessionIds) {
        for (const sessionId of notice.sessionIds) {
          for (const listener of bySession.get(sessionId) ?? []) {
            try { listener(sessionNotice) } catch { /* 同上 */ }
          }
        }
      } else {
        for (const listeners of bySession.values()) {
          for (const listener of listeners) {
            try { listener(sessionNotice) } catch { /* 同上 */ }
          }
        }
      }
    }
    if (notice?.affectsOverview !== false) {
      this.notifyOverviewChanged(agentId)
    }
    if (notice?.notifications?.length) {
      this.publishNotificationEvents(notice.notifications)
    }
  }

  getRunState(id: string): Promise<import('@keiko/protocol').RunState | null> {
    return this.resolveRunState(id)
  }

  getSessionByCreationKey(keyHash: string): Promise<Session | null> {
    return this.coordinator.withAdmission(() => this.resolveCreationKey(keyHash))
  }

  private async resolveCreationKey(keyHash: string): Promise<Session | null> {
    if (!/^[0-9a-f]{64}$/.test(keyHash)) throw consistencyError('Invalid creation key hash')
    this.deletions().assertCreationKeyUnused(keyHash)
    let found: Session | null = null
    let matched = false
    for (const identity of this.manager.listDatabases()) {
      const db = this.manager.getDatabase(identity.agentId)
      const bindings = db.prepare("SELECT session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, data, json_extract(data, '$.targetSessionId') AS target FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency' AND data_id = ?")
        .all(keyHash) as Array<import('@keiko/protocol').SessionRecordEnvelope & { data: string; target: string }>
      if (bindings.length > 1) throw consistencyError('Creation key identity duplicated')
      const binding = bindings[0]
      if (!binding) continue
      assertSessionRecord({ ...binding, data: JSON.parse(binding.data) })
      if (matched) throw consistencyError('Creation key exists in multiple Agent databases')
      matched = true
      const session = await this.agent(identity.agentId).getSession(binding.target)
      if (!session) {
        if (this.getSessionDeletion(binding.target)) throw Object.assign(new Error('Session cleanup is not finished'), { code: 'IDEMPOTENCY_CONFLICT' })
        throw consistencyError('Creation key has no Session')
      }
      if (this.getSessionDeletion(binding.target)) throw Object.assign(new Error('Session is being deleted'), { code: 'IDEMPOTENCY_CONFLICT' })
      found = session
    }
    return found
  }

  /** 运行内核装配时安装内存 MCP 最终校验；回调在现有准入内同步执行，不得再次加锁。 */
  installMcpRunAdmission(validate: (snapshot: McpRunSnapshot | undefined) => void): void {
    this.mcpAdmission = validate
  }

  /** MCP 删除只检查当前物理执行器持有的依赖；未接管任务在恢复时使用届时配置。 */
  async assertMcpServerUnused(serverId: string): Promise<void> {
    if (this.executingConfigurations().some((config) => config.mcp?.servers.some((server) => server.serverId === serverId))) {
      throw Object.assign(new Error('MCP server is referenced by an executing Run'), { code: 'MCP_SERVER_IN_USE' })
    }
  }

  /** 生命周期装配时只安装一次渠道来源最终校验，必须先于接收和 Run 恢复。 */
  installChannelRunAdmission(
    validate: (
      params: { run: Run; userMessage: Message },
      session: Session,
    ) => Promise<void>,
  ): void {
    if (this.channelRunAdmission) {
      throw consistencyError('Channel Run admission is already installed')
    }
    this.channelRunAdmission = validate
  }

  /** 项目资料写入复用全局准入，避免与会话引用和目录解析竞争。 */
  createProject(project: Project): Promise<Project> {
    return this.coordinator.withAdmission(async () => {
      if (project.agentId) this.assertAgentAvailable(project.agentId)
      for (const directory of [project.directory, ...(project.additionalDirectories ?? [])]) this.directoryAdmission(directory)
      return this.global.createProject(project)
    })
  }

  getProject(id: string): Promise<Project | null> {
    return this.global.getProject(id)
  }

  listProjects(agentId?: string): Promise<readonly Project[]> {
    return this.global.listProjects(agentId)
  }

  /** 项目可局部更新；有会话引用时不能改变 Agent 适用范围，携带 expectedRevision 时校验乐观锁。 */
  updateProject(id: string, input: UpdateProjectInput, expectedRevision?: string): Promise<Project | null> {
    return this.coordinator.withAdmission(async () => {
      const current = await this.global.getProject(id)
      if (!current) return null
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', current.revision)
      }
      const agentId = input.agentId === null ? undefined : input.agentId ?? current.agentId
      if (agentId) this.assertAgentAvailable(agentId)
      if (agentId !== current.agentId) await this.assertProjectUnused(id)
      for (const directory of [input.directory ?? current.directory, ...(input.additionalDirectories ?? current.additionalDirectories ?? [])]) this.directoryAdmission(directory)
      return this.global.updateProject(id, input, expectedRevision)
    })
  }

  /**
   * 删除项目资料，并处理全部已发现 Agent 库中的会话引用。
   * 空闲的归属会话走既有删除流程；其他会话保存的独立目录路径不受影响。
   * 任一引用该项目的会话仍有未结束任务、执行器或渠道队列时整次失败，不修改项目或会话。不删除物理目录。
   */
  deleteProject(id: string, expectedRevision?: string): Promise<boolean> {
    return this.coordinator.withAdmission(async () => {
      const current = await this.global.getProject(id)
      if (!current) return false
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw resourceVersionConflict('项目已被其他操作修改，请刷新后重试', current.revision)
      }
      this.automationGuards?.assertProjectDeletable(id)
      const agents = this.manager.listDatabases().map((identity) => this.agent(identity.agentId!))
      for (const agent of agents) {
        for (const session of agent.listProjectReferences(id)) {
          if (agent.isSessionDeletionBlocked(session.id) || await this.isSessionExecutorActive(session.id)) {
            throw Object.assign(new Error('仍有进行中的会话，无法删除项目'), { code: 'SESSION_BUSY' })
          }
        }
      }
      const deletedAt = new Date().toISOString()
      for (const agent of agents) {
        for (const session of agent.listProjectReferences(id)) {
          if (session.projectId !== id) continue
          await agent.commitSessionDeletion(this.deletions().prepare(session, 'project', deletedAt))
          if (await agent.getSession(session.id)) {
            throw consistencyError('Project session remained after deletion')
          }
          this.sessionTitleJobs.delete(session.id)
        }
      }
      for (const agent of agents) {
        if (agent.hasProjectSession(id)) throw consistencyError('Project is still referenced after session cleanup')
      }
      return this.global.deleteProject(id, expectedRevision)
    })
  }

  private async assertProjectUnused(id: string): Promise<void> {
    for (const identity of this.manager.listDatabases()) {
      if (this.agent(identity.agentId!).hasProjectSession(id)) {
        throw Object.assign(new Error('Project is referenced by a Session'), { code: 'PROJECT_IN_USE' })
      }
    }
  }

  private async assertSessionProject(session: Session): Promise<void> {
    if (session.workDirectory != null) {
      const kind = parseSessionKey(session.sessionKey).kind
      if (kind !== 'local' || !path.isAbsolute(session.workDirectory)) {
        throw Object.assign(new Error('Only local Sessions can select an absolute directory'), { code: 'INVALID_ARGUMENTS' })
      }
      // 保留声明路径以稳定比较创建幂等配置；准入和执行都重新校验真实目标。
      const directory = await realpath(session.workDirectory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          throw Object.assign(new Error('workDirectory does not exist'), { code: 'DIRECTORY_NOT_FOUND' })
        }
        throw error
      })
      if (!(await stat(directory)).isDirectory()) {
        throw Object.assign(new Error('workDirectory must be a directory'), { code: 'INVALID_ARGUMENTS' })
      }
      this.directoryAdmission(directory)
    }
    if (!session.projectId) return
    const project = await this.global.getProject(session.projectId)
    if (!project || project.agentId && project.agentId !== session.agentId) {
      throw Object.assign(new Error('Project is unavailable for this Agent'), { code: 'PROJECT_NOT_FOUND' })
    }
    for (const directory of [session.workDirectory ?? project.directory, ...(project.additionalDirectories ?? [])]) this.directoryAdmission(directory)
  }

  /** 统一准入内核对现存实体；创建事实只写入所属 Agent 库。 */
  createSession(session: Session): Promise<Session> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionCandidate({ ...session, ...parseSessionExecutionSettings(session) })
      this.assertAgentAvailable(normalized.agentId)
      const agent = this.agent(normalized.agentId)
      await this.assertSessionProject(normalized)
      const existing = await this.resolveSessionCandidate(normalized)
      return existing ?? agent.createSession(normalized)
    })
  }

  /** 原子复用本地路由；省略项目时保留归属，显式不同则拒绝。 */
  getOrCreateSessionByKey(params: {
    sessionKey: SessionKey
    session: Session
    projectSpecified?: boolean
    creationKeyHash?: string
  }): Promise<{ session: Session; created: boolean }> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionCandidate({ ...params.session, ...parseSessionExecutionSettings(params.session), sessionKey: params.sessionKey })
      this.assertAgentAvailable(normalized.agentId)
      const agent = this.agent(normalized.agentId)
      const bound = params.creationKeyHash ? await this.resolveCreationKey(params.creationKeyHash) : null
      if (bound && (bound.agentId !== normalized.agentId || bound.sessionKey !== normalized.sessionKey)) {
        throw Object.assign(new Error('Idempotency key is already bound to another Session'), { code: 'IDEMPOTENCY_CONFLICT' })
      }
      const routed = bound ?? await agent.getSessionByKey(normalized.sessionKey)
      if (routed) {
        if ((routed.executionMode ?? 'host') !== (normalized.executionMode ?? 'host')) {
          throw Object.assign(new Error('SessionKey is already bound to another executionMode'), {
            code: 'SANDBOX_EXECUTION_MODE_MISMATCH',
          })
        }
        if (params.projectSpecified !== false && routed.projectId !== normalized.projectId) {
          throw Object.assign(new Error('SessionKey is already bound to another project'), { code: 'SESSION_PROJECT_CONFLICT' })
        }
        if (params.session.workDirectory !== undefined && (params.session.workDirectory ?? null) !== (routed.workDirectory ?? null)) {
          throw Object.assign(new Error('SessionKey is already using another directory'), { code: 'IDEMPOTENCY_CONFLICT' })
        }
        if (params.session.permissionMode !== undefined && (params.session.permissionMode ?? null) !== (routed.permissionMode ?? null)) {
          throw Object.assign(new Error('SessionKey is already using another permission mode'), { code: 'IDEMPOTENCY_CONFLICT' })
        }
        for (const key of ['modelId', 'thinkingLevel'] as const) {
          if (params.session[key] !== undefined && JSON.stringify(params.session[key] ?? null) !== JSON.stringify(routed[key] ?? null)) {
            throw Object.assign(new Error('SessionKey is already using different execution preferences'), { code: 'IDEMPOTENCY_CONFLICT' })
          }
        }
        await this.verifyExistingSession(routed, agent)
        if (params.creationKeyHash) agent.bindCreationKey(routed.id, params.creationKeyHash)
        return { session: routed, created: false }
      }
      await this.assertSessionProject(normalized)
      const original = await this.resolveSessionCandidate(normalized)
      if (original) {
        if (params.creationKeyHash) agent.bindCreationKey(original.id, params.creationKeyHash)
        return { session: original, created: false }
      }
      return agent.getOrCreateSessionByKey({ sessionKey: normalized.sessionKey, session: normalized, creationKeyHash: params.creationKeyHash })
    })
  }

  getSession(id: string, agentId?: string): Promise<Session | null> {
    return this.coordinator.withAdmission(() => this.resolveSession(id, agentId))
  }

  /** 只读取当前进程已提交的命名候选；删除、改名和过期的候选直接丢弃。 */
  getSessionTitleJob(): Promise<SessionTitleJob | null> {
    return this.coordinator.withAdmission(async () => {
      for (const job of this.sessionTitleJobs.values()) {
        const session = await this.resolveSession(job.sessionId)
        if (session && session.title === job.expectedTitle && session.status === 'active') {
          this.claimedTitles.add(job.sessionId)
          return job
        }
        this.sessionTitleJobs.delete(job.sessionId)
      }
      return null
    })
  }

  /** 与手动改名共享准入；候选已被取消时，即使标题文本相同也不接受迟到结果。 */
  finishSessionTitle(job: SessionTitleJob, title: string | null): Promise<void> {
    return this.coordinator.withAdmission(async () => {
      this.claimedTitles.delete(job.sessionId)
      if (this.sessionTitleJobs.get(job.sessionId) !== job) return
      this.sessionTitleJobs.delete(job.sessionId)
      const session = await this.resolveSession(job.sessionId)
      if (session) await this.agent(session.agentId).finishSessionTitle(job, title)
    })
  }

  /** 权限可运行中更新；其他执行偏好仍检查占用，携带 expectedRevision 时执行乐观锁校验。 */
  updateSession(id: string, input: UpdateSessionInput, expectedRevision?: string): Promise<Session | null> {
    const persist = (execution?: SessionRunAccessPolicyUpdate) => this.coordinator.withAdmission(async () => {
      if (input.title === undefined && input.workDirectory === undefined && input.mode === undefined && input.permissionMode === undefined &&
          input.modelId === undefined && input.thinkingLevel === undefined) {
        throw Object.assign(new Error('No Session fields were provided'), { code: 'INVALID_ARGUMENTS' })
      }
      input = { ...input, ...parseSessionExecutionSettings(input) }
      const existing = await this.resolveSession(id)
      if (!existing) return null
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw resourceVersionConflict('会话已被其他操作修改，请刷新后重试', existing.revision)
      }
      if (input.permissionMode != null && !isAccessMode(input.permissionMode)) {
        throw Object.assign(new Error('Invalid Session permission mode'), { code: 'INVALID_ARGUMENTS' })
      }
      if (input.mode !== undefined || input.workDirectory !== undefined || input.permissionMode !== undefined ||
          input.modelId !== undefined || input.thinkingLevel !== undefined) {
        const agent = this.agent(existing.agentId)
        await agent.assertSessionUsable(id)
        const changesFixedSettings = input.mode !== undefined || input.workDirectory !== undefined ||
          input.modelId !== undefined || input.thinkingLevel !== undefined
        if ((changesFixedSettings || !this.sessionPermissions) &&
            (await agent.getActiveRunBySession(id) || await this.isExecutorActive(id) || this.isSessionOperationActive(id))) {
          throw Object.assign(new Error('Session is still executing'), { code: 'SESSION_BUSY' })
        }
        if (input.mode !== undefined || input.permissionMode !== undefined || input.modelId !== undefined ||
            input.thinkingLevel !== undefined || input.workDirectory !== undefined) {
          if (input.mode !== undefined && !isSessionMode(input.mode)) {
            throw Object.assign(new Error('Invalid Session mode'), { code: 'INVALID_ARGUMENTS' })
          }
        }
      }
      if (input.workDirectory !== undefined) {
        if ((existing.executionMode ?? 'host') === 'sandbox') {
          throw Object.assign(new Error('沙盒会话不支持修改宿主工作目录'), { code: 'INVALID_ARGUMENTS' })
        }
        if (parseSessionKey(existing.sessionKey).kind !== 'local') {
          throw Object.assign(new Error('Only local Sessions can change directories'), { code: 'INVALID_ARGUMENTS' })
        }
        const candidate = { ...existing, ...input, workDirectory: input.workDirectory }
        await this.assertSessionProject(candidate)
        input = { ...input, workDirectory: candidate.workDirectory ?? null }
      }
      if (input.mode !== undefined && input.mode !== 'normal' && (existing.executionMode ?? 'host') === 'sandbox') {
        throw Object.assign(new Error('沙盒会话仅支持 normal 工作模式'), { code: 'INVALID_ARGUMENTS' })
      }
      if (input.modelId !== undefined && input.modelId !== (existing.modelId ?? null) && input.thinkingLevel === undefined) {
        input = { ...input, thinkingLevel: null }
      }
      const updated = await this.agent(existing.agentId).updateSession(id, input, execution, expectedRevision)
      if (!updated) return null
      if (input.title !== undefined) this.sessionTitleJobs.delete(id)
      return { ...updated, expiresAt: getSessionExpiresAt(updated, this.historyCleanup,
        this.getSessionDeletion(id)?.deletedAt) }
    })
    return input.permissionMode !== undefined && this.sessionPermissions
      ? this.sessionPermissions.updateSessionPermission(id, input.permissionMode, persist) : persist()
  }

  getSessionByKey(sessionKey: SessionKey): Promise<Session | null> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionKey(sessionKey)
      const agent = this.agent(parseSessionKey(normalized).agentId)
      const session = await agent.getSessionByKey(normalized)
      if (!session) return null
      const resolved = await this.resolveSession(session.id)
      if (!resolved || resolved.sessionKey !== session.sessionKey) {
        throw consistencyError('Local SessionKey has no matching Session')
      }
      return resolved
    })
  }

  listSessions(projectId?: string): Promise<readonly Session[]> {
    return this.coordinator.withAdmission(async () => {
      if (projectId !== undefined && !await this.global.getProject(projectId)) {
        throw Object.assign(new Error('Project not found'), { code: 'PROJECT_NOT_FOUND' })
      }
      const rows = (await Promise.all(
        this.manager.listDatabases().map((identity) =>
          this.agent(identity.agentId!).listSessions(projectId)),
      )).flat()
      const resolvedSessions: Session[] = []
      for (const session of rows) {
        const resolved = await this.resolveSession(session.id)
        if (!resolved || resolved.agentId !== session.agentId ||
            resolved.sessionKey !== session.sessionKey) {
          throw consistencyError('Aggregated Session has inconsistent Agent ownership')
        }
        resolvedSessions.push(resolved)
      }
      // 与原 SQLite BINARY 排序一致，不受宿主 locale 的大小写或标点排序规则影响。
      return resolvedSessions.sort((left, right) =>
        Buffer.compare(Buffer.from(right.createdAt), Buffer.from(left.createdAt)) ||
        Buffer.compare(Buffer.from(right.id), Buffer.from(left.id)),
      )
    })
  }

  /** 聚合所有 Agent 的会话与当前未结束 Run 状态，避免逐条查询 activeRun 引发 N+1。 */
  listSessionsWithActiveStatus(projectId?: string): Promise<readonly (Session & { activeRunStatus: RunStatus | null })[]> {
    return this.coordinator.withAdmission(async () => {
      if (projectId !== undefined && !await this.global.getProject(projectId)) {
        throw Object.assign(new Error('Project not found'), { code: 'PROJECT_NOT_FOUND' })
      }
      const rows = (await Promise.all(
        this.manager.listDatabases().map((identity) =>
          this.agent(identity.agentId!).listSessionsWithActiveStatus(projectId)),
      )).flat()
      const seen = new Set<string>()
      for (const session of rows) {
        if (seen.has(session.id) || parseSessionKey(session.sessionKey).agentId !== session.agentId) {
          throw consistencyError('Aggregated Session has inconsistent Agent ownership')
        }
        seen.add(session.id)
      }
      return rows.sort((left, right) =>
        Buffer.compare(Buffer.from(right.createdAt), Buffer.from(left.createdAt)) ||
        Buffer.compare(Buffer.from(right.id), Buffer.from(left.id)),
      )
    })
  }

  /** 聚合所有 Agent 当前待审批、待回答与中断态提醒清单，按时间倒序排列。 */
  listNotificationAttentionItems(): Promise<readonly NotificationAttentionItem[]> {
    return this.coordinator.withAdmission(async () => {
      const items = this.manager.listDatabases()
        .flatMap((identity) => this.agent(identity.agentId!).listNotificationAttentionItems())
      return items.sort((left, right) =>
        Buffer.compare(Buffer.from(right.timestamp), Buffer.from(left.timestamp)) ||
        Buffer.compare(Buffer.from(right.id), Buffer.from(left.id)),
      )
    })
  }

  /** 聚合各 Agent 的实体摘要；由调用方选择当前会话或包含历史。 */
  listSessionSummaries(projectId?: string): Promise<readonly SessionSummary[]> {
    return this.coordinator.withAdmission(async () => {
      if (projectId !== undefined && !await this.global.getProject(projectId)) {
        throw Object.assign(new Error('Project not found'), { code: 'PROJECT_NOT_FOUND' })
      }
      const batches = await Promise.all(this.manager.listDatabases().map((identity) =>
        this.agent(identity.agentId!).listSessionSummaries(projectId)))
      const summaries = batches.flat()
      for (const summary of summaries) {
        const resolved = await this.resolveSession(summary.id)
        if (!resolved || resolved.sessionKey !== summary.sessionKey ||
            resolved.agentId !== summary.agentId) {
          throw consistencyError('Session summary has inconsistent Agent ownership')
        }
      }
      return summaries.sort((left, right) =>
        Buffer.compare(Buffer.from(right.updatedAt), Buffer.from(left.updatedAt)) ||
        Buffer.compare(Buffer.from(right.id), Buffer.from(left.id)))
    })
  }

  /** 执行与审批入口共用的最终门禁；冻结事务提交后再抛出过期错误。 */
  assertSessionUsable(sessionId: string, agentId?: string): Promise<void> {
    return this.coordinator.withAdmission(async () => { await this.assertSessionUsableWithinAdmission(sessionId, agentId) })
  }

  /** 渠道认领已持有同一门禁时复用，返回已核验会话，禁止递归获取准入锁。 */
  async assertSessionUsableWithinAdmission(sessionId: string, agentId?: string): Promise<Session> {
    const session = await this.resolveSession(sessionId, agentId)
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' })
    await this.agent(session.agentId).assertSessionUsable(sessionId)
    return session
  }

  /** 按 Agent、时间、实体 ID 分页；各 Agent 至多读取本轮剩余额度。 */
  scanSessionHistory(input: SessionHistoryScan): Promise<readonly Session[]> {
    return this.coordinator.withAdmission(async () => {
      const items: Session[] = []
      const identities = [...this.manager.listDatabases()].sort((a, b) =>
        Buffer.compare(Buffer.from(a.agentId!), Buffer.from(b.agentId!)))
      for (const identity of identities) {
        if (input.after && Buffer.compare(Buffer.from(identity.agentId!), Buffer.from(input.after.agentId)) < 0) continue
        items.push(...await this.agent(identity.agentId!).scanSessionHistory({ ...input,
          after: input.after?.agentId === identity.agentId ? input.after : undefined,
          limit: input.limit - items.length }))
        if (items.length >= input.limit) break
      }
      return items
    })
  }

  /** 接收对账先于冻结，避免漏掉已预留但尚未应用的旧队列。 */
  expireSessionAtomic(sessionId: string, now: string): Promise<ExpiredSession | null> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session ? this.agent(session.agentId).expireSessionAtomic(sessionId, now) : null
    })
  }

  /** 按稳定 SessionKey 读取当前路由，并核对指向的 Session 归属。 */
  getSessionRoute(sessionKey: SessionKey): Promise<SessionRouteSnapshot | null> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionKey(sessionKey)
      const route = await this.agent(parseSessionKey(normalized).agentId)
        .getSessionRoute(normalized)
      if (!route?.session) return route
      const ownerSession = await this.resolveSession(route.session.id)
      if (!ownerSession || ownerSession.sessionKey !== route.session.sessionKey) {
        throw consistencyError('Session route has no matching local Session')
      }
      return route
    })
  }

  /** 当前指针和新 Session 只在所属 Agent 库内原子提交。 */
  getOrCreateSessionRoute(params: {
    sessionKey: SessionKey
    session: Session
  }): Promise<{ session: Session; created: boolean }> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionCandidate({ ...params.session, sessionKey: params.sessionKey })
      this.assertAgentAvailable(normalized.agentId)
      const agent = this.agent(normalized.agentId)
      const original = await this.resolveSessionCandidate(normalized)
      if (original) {
        if (!await agent.getSessionRoute(normalized.sessionKey)) {
          throw consistencyError('Session route candidate has no local route')
        }
        return { session: original, created: false }
      }
      return agent.getOrCreateSessionRoute({ sessionKey: normalized.sessionKey, session: normalized })
    })
  }

  /** 本地重置已提交时返回原候选；新重置仍须匹配旧指针。 */
  resetSessionRoute(params: {
    sessionKey: SessionKey
    expectedSessionId: string
    session: Session
  }): Promise<Session> {
    return this.coordinator.withAdmission(async () => {
      const normalized = normalizeSessionCandidate({ ...params.session, sessionKey: params.sessionKey })
      this.assertAgentAvailable(normalized.agentId)
      const agent = this.agent(normalized.agentId)
      const previous = await this.resolveSession(params.expectedSessionId)
      if (!previous || previous.agentId !== agent.agentId) {
        throw consistencyError('Route reset target is missing or belongs to another Agent')
      }
      const existing = await this.resolveSessionCandidate(normalized)
      if (existing) {
        if (!await agent.getSessionRoute(normalized.sessionKey)) {
          throw consistencyError('Route reset candidate has no local route')
        }
        return existing
      }
      return agent.resetSessionRoute({
        sessionKey: normalized.sessionKey,
        expectedSessionId: params.expectedSessionId,
        session: normalized,
      })
    })
  }

  /** 只查询目标会话所属的 Agent 库，绝不通过摘要跨会话查找。 */
  findRunSubmission(sessionId: string, receipt: import('@keiko/protocol').RunSubmissionReceipt): Promise<Run | null> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.assertSessionUsableWithinAdmission(sessionId)
      return this.agent(session.agentId).findRunSubmission(sessionId, receipt)
    })
  }

  /** 统一准入核对实体归属与资源；Run、渠道绑定和事件留在本地事务。 */
  createRunAtomic(params: Parameters<SessionStore['createRunAtomic']>[0]): Promise<Run> {
    return this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      const agent = this.agent(params.run.agentId)
      const session = await this.resolveSession(params.run.sessionId)
      if (!session || session.agentId !== agent.agentId) {
        throw consistencyError('Run Session is missing or belongs to another Agent')
      }
      await agent.assertSessionUsable(session.id)
      this.sandboxRunAdmission?.(session)
      if (
        (params.userMessage ? params.run.planImplementation !== undefined || params.userMessage.runId !== params.run.id ||
          params.userMessage.sessionId !== params.run.sessionId || params.userMessage.role !== 'user'
          : !params.run.planImplementation || params.run.execution.origin.kind !== 'local' || params.run.input !== '') ||
        params.createdEvent.runId !== params.run.id ||
        params.createdEvent.type !== 'run.created'
      ) throw consistencyError('Run creation facts do not share one Run')
      assertRunExecutionSnapshot(params.run.execution)
      assertRunExecutionSessionBinding(params.run.execution, session)
      const channelSource = params.run.execution.origin.kind === 'channel'
      if (channelSource) {
        if (!this.channelRunAdmission || !params.userMessage) {
          throw consistencyError('Channel Run source admission or user message is unavailable')
        }
        await this.channelRunAdmission({ ...params, userMessage: params.userMessage }, session)
      }
      await this.assertRunProjectDirectory(params, session)
      const directory = params.config.workingDirectory.path
      if (directory) this.directoryAdmission(directory)
      for (const root of params.config.resourceAccess.allowedRoots) this.directoryAdmission(root)
      if (await this.isExecutorActive(session.id)) {
        throw Object.assign(new Error('Session executor has not exited'), {
          code: 'WORKSPACE_BUSY',
        })
      }
      if (params.config.mcp && !this.mcpAdmission) {
        throw consistencyError('MCP Run admission is unavailable')
      }
      this.mcpAdmission?.(params.config.mcp)
      if (await this.findEntityAgent('run', params.run.id)) {
        throw idConflict('Run ID is already in use')
      }
      const followup = parseSessionKey(session.sessionKey).kind === 'automation' && params.run.execution.origin.kind === 'local'
      if (followup) {
        if (!this.automationGuards || !params.automationFollowupOperatorId || this.getSessionDeletion(session.id)) {
          throw Object.assign(new Error('独立自动化输出续聊不可用'), { code: 'AUTOMATION_SESSION_UNAVAILABLE' })
        }
        this.automationGuards.assertFollowupAdmission(session, params.automationFollowupOperatorId, params.config.accessPolicy.mode)
      }
      return agent.createRunAtomic(params, {
        mcp: true, channel: channelSource, automationFollowup: followup,
        onSessionTitle: (job) => this.sessionTitleJobs.set(job.sessionId, job),
      }).catch((error) => { throw params.run.attachments?.length ? attachmentStorageError(error) : error })
    })
  }

  /** 显式编辑/继续与新建共享准入；旧执行器和排队输入仍占用 Session。 */
  async reopenRunAtomic(params: Parameters<SessionStore['reopenRunAtomic']>[0]): ReturnType<SessionStore['reopenRunAtomic']> {
    const receipt = await this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      // 已持有准入锁，直接解析 Run，避免经 getRun 再次排队造成死锁。
      const run = await this.resolveRunState(params.runId)
      if (!run) throw Object.assign(new Error('Run not found'), { code: 'RUN_NOT_FOUND' })
      const session = await this.assertSessionUsableWithinAdmission(run.sessionId)
      this.sandboxRunAdmission?.(session)
      const previous = await this.agent(run.agentId).getRunReopen(run.id)
      if (previous?.data.idempotencyKey !== params.input.idempotencyKey) {
        if (await this.isExecutorActive(session.id)) throw Object.assign(new Error('旧执行器尚未退出'), { code: 'WORKSPACE_BUSY' })
        await this.assertRunProjectDirectory({ ...params, run }, session)
        for (const root of params.config.resourceAccess.allowedRoots) this.directoryAdmission(root)
        if (params.config.workingDirectory.path) this.directoryAdmission(params.config.workingDirectory.path)
        if (params.config.mcp && !this.mcpAdmission) throw consistencyError('MCP admission is unavailable')
        if (params.config.mcp) this.mcpAdmission!(params.config.mcp)
      }
      return this.agent(run.agentId).reopenRunAtomic(params).catch((error) => {
        throw params.input.kind === 'edit' ? attachmentStorageError(error) : error
      })
    })
    if (params.input.kind === 'edit' && receipt.changed) {
      // 已在编辑事务中撤销权限；进程中断或删除失败时由启动对账补收，不改变实际编辑回执。
      await this.reclaimRevokedFiles?.({ id: receipt.run.sessionId, agentId: receipt.run.agentId }).catch(() => undefined)
    }
    return receipt
  }

  async getRunReopen(runId: string): ReturnType<SessionStore['getRunReopen']> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getRunReopen(runId) : null
  }

  async getRunCancelRequest(runId: string): ReturnType<SessionStore['getRunCancelRequest']> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getRunCancelRequest(runId) : null
  }

  /** 仅复核实际使用的目录绑定；项目改名、简介更新不影响本次执行。 */
  private async assertRunProjectDirectory(
    params: Pick<Parameters<SessionStore['createRunAtomic']>[0], 'config' | 'projectDirectory'> & { run: Pick<Run, 'id' | 'sessionId' | 'agentId' | 'status'> }, session: Session,
  ): Promise<void> {
    if (params.config.execution.origin.kind !== 'local' && params.config.execution.origin.kind !== 'automation') return
    if ((params.config.workingDirectory.workDirectory ?? null) !== (session.workDirectory ?? null) ||
        session.workDirectory && await realpath(session.workDirectory) !== params.config.workingDirectory.path) {
      throw Object.assign(new Error('Session directory has changed'), { code: 'WORKING_DIRECTORY_CHANGED' })
    }
    const projectId = session.projectId
    if (!projectId) return
    const project = await this.global.getProject(projectId)
    if (!project || project.agentId && project.agentId !== session.agentId) {
      throw Object.assign(new Error('Selected project is unavailable'), { code: 'PROJECT_NOT_FOUND' })
    }
    if (!params.projectDirectory || params.projectDirectory.projectId !== projectId) {
      throw consistencyError('Project directory selection has no preparation binding')
    }
    if ((!session.workDirectory && project.directory !== params.projectDirectory.directory) ||
        JSON.stringify([...(project.additionalDirectories ?? [])].sort()) !== JSON.stringify([...(params.projectDirectory.additionalDirectories ?? [])].sort())) {
      throw Object.assign(new Error('Selected project directory has changed'), { code: 'WORKING_DIRECTORY_CHANGED' })
    }
  }

  getRun(id: string, agentId?: string): Promise<Run | null> {
    return this.coordinator.withAdmission(async () => {
      const state = await this.resolveRunState(id, agentId)
      return state ? this.agent(state.agentId).getRun(id) : null
    })
  }

  /** 审批身份须与本地 Run 一致；申请和事件只在所属 Agent 库提交。 */
  createApprovalAtomic(approval: Approval, event: RunEvent): Promise<void> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(approval.runId)
      if (!run) return
      const agent = this.agent(run.agentId)
      const existingAgent = await this.findEntityAgent('approval', approval.id)
      if (existingAgent && existingAgent.agentId !== agent.agentId) {
        throw idConflict('Approval ID belongs to another Agent')
      }
      await agent.createApprovalAtomic(approval, event)
      this.wakeChannelDelivery()
    })
  }

  getApproval(id: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(() => this.resolveApproval(id))
  }

  getApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      if (!run) return null
      const row = await this.agent(run.agentId).getApprovalByToolCall(runId, toolCallId)
      return row ? this.resolveApproval(row.id) : null
    })
  }

  getPendingApprovalByToolCall(runId: string, toolCallId: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      if (!run) return null
      const row = await this.agent(run.agentId)
        .getPendingApprovalByToolCall(runId, toolCallId)
      return row ? this.resolveApproval(row.id) : null
    })
  }

  /** 所有问题操作均以本地 Run 归属定位 Agent。 */
  createQuestionAtomic(input: { runId: string; toolCallId: string; questions: readonly QuestionItem[] }): Promise<RunQuestion> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(input.runId)
      if (!run) throw Object.assign(new Error('原任务不存在'), { code: 'RUN_NOT_FOUND' })
      await this.assertSessionUsableWithinAdmission(run.sessionId)
      return this.agent(run.agentId).createQuestionAtomic(input)
    })
  }
  async getQuestion(runId: string, questionId: string): Promise<RunQuestion | null> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getQuestion(runId, questionId) : null
  }
  async getQuestionByToolCall(runId: string, toolCallId: string): Promise<RunQuestion | null> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getQuestionByToolCall(runId, toolCallId) : null
  }
  async getPendingQuestionByRun(runId: string): Promise<RunQuestion | null> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getPendingQuestionByRun(runId) : null
  }
  resolveQuestionAtomic(runId: string, questionId: string, input: ResolveQuestionInput): Promise<RunQuestion> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      if (!run) throw Object.assign(new Error('问题不存在'), { code: 'QUESTION_NOT_FOUND' })
      await this.assertSessionUsableWithinAdmission(run.sessionId)
      return this.agent(run.agentId).resolveQuestionAtomic(runId, questionId, input)
    })
  }

  getPendingApprovalByRun(runId: string, agentId?: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId, agentId)
      if (!run) return null
      const row = await this.agent(run.agentId).getPendingApprovalByRun(runId)
      if (agentId !== undefined) {
        if (row && row.runId !== run.id) throw consistencyError('Approval does not belong to its local Run')
        return row
      }
      return row ? this.resolveApproval(row.id) : null
    })
  }

  listApprovalsByRun(runId: string): Promise<readonly Approval[]> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      if (!run) return []
      const rows = await this.agent(run.agentId).listApprovalsByRun(runId)
      const resolved = await Promise.all(rows.map((row) => this.resolveApproval(row.id)))
      if (resolved.some((row) => !row)) {
        throw consistencyError('Approval list has a missing local Run')
      }
      return resolved as Approval[]
    })
  }

  expireApprovalAtomic(approvalId: string, expiredAt: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const approval = await this.resolveApproval(approvalId)
      if (!approval) return null
      const run = await this.resolveRunState(approval.runId)
      return run ? this.agent(run.agentId).expireApprovalAtomic(approvalId, expiredAt) : null
    })
  }

  /** 按本地 Run 定位原审批，保持审批身份和授权请求不变。 */
  restoreSupersededApprovalAtomic(approvalId: string, timestamp: string): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const approval = await this.resolveApproval(approvalId)
      if (!approval) return null
      const run = await this.resolveRunState(approval.runId)
      return run ? this.agent(run.agentId).restoreSupersededApprovalAtomic(approvalId, timestamp) : null
    })
  }

  cancelPendingApprovalsAtomic(runId: string, resolvedAt: string): Promise<readonly Approval[]> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      if (!run) return []
      const result = await this.agent(run.agentId)
        .cancelPendingApprovalsAtomic(runId, resolvedAt)
      for (const approval of result) await this.resolveApproval(approval.id)
      return result
    })
  }

  resolveApprovalAtomic(params: {
    approvalId: string
    decision: ApprovalDecision
    resolvedAt: string
    event: RunEvent
    isCurrent?: () => boolean
  }): Promise<Approval | null> {
    return this.coordinator.withAdmission(async () => {
      const approval = await this.resolveApproval(params.approvalId)
      if (!approval) return null
      const run = await this.resolveRunState(approval.runId)
      if (!run) return null
      const agent = this.agent(run.agentId)
      await agent.assertSessionUsable(run.sessionId)
      return agent.resolveApprovalAtomic(params)
    })
  }

  listActiveRuns(): Promise<readonly Run[]> {
    return this.coordinator.withAdmission(async () => {
      const rows = (await Promise.all(
        this.manager.listDatabases().map((identity) =>
          this.agent(identity.agentId!).listActiveRuns()),
      )).flat()
      for (const run of rows) {
        const resolved = await this.resolveRunState(run.id)
        if (!resolved || resolved.sessionId !== run.sessionId ||
            resolved.agentId !== run.agentId) {
          throw consistencyError('Aggregated Run has inconsistent Agent ownership')
        }
      }
      return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    })
  }

  getActiveRunBySession(sessionId: string, agentId?: string): Promise<Run | null> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId, agentId)
      if (!session) return null
      const run = await this.agent(session.agentId).getActiveRunBySession(sessionId)
      return run
    })
  }

  /** 按 Run 归属转发状态与事件提交；最终结果仅通过完成事件保存和投影。 */
  async transitionRunStatus(params: Parameters<SessionStore['transitionRunStatus']>[0]): Promise<boolean> {
    const run = await this.resolveRunState(params.runId)
    if (!run) return false
    const committed = await this.agent(run.agentId).transitionRunStatus(params)
    if (committed && (isRunTerminalStatus(params.toStatus) ||
        (params.toStatus === 'interrupted' && params.event?.type === 'run.status_changed'))) this.wakeChannelDelivery()
    return committed
  }

  /** 在准入门禁内复核本次目录与资源，原子记录生效权限；不保存目录或配置正文。 */
  persistRunExecutionAtomic(params: Parameters<SessionStore['persistRunExecutionAtomic']>[0]): Promise<boolean> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(params.runId)
      if (!run || isRunTerminalStatus(run.status) || isRunCancelPending(run)) return false
      const session = await this.resolveSession(run.sessionId)
      if (!session || session.agentId !== params.config.agentId) throw consistencyError('Run Session binding changed')
      await this.agent(run.agentId).assertSessionUsable(session.id)
      await this.assertRunProjectDirectory({ run, config: params.config,
        projectDirectory: params.projectDirectory }, session)
      const directory = params.config.workingDirectory.path
      if (directory) this.directoryAdmission(directory)
      for (const root of params.config.resourceAccess.allowedRoots) this.directoryAdmission(root)
      if (params.config.mcp && !this.mcpAdmission) throw consistencyError('MCP Run admission is unavailable')
      this.mcpAdmission?.(params.config.mcp)
      return this.agent(run.agentId).persistRunExecutionAtomic(params)
    })
  }

  /** 有界历史查询按 Agent 库中的实体事实定位；到期即排除，不等待清理 Worker。 */
  /** 有限 Session 位置投影；正文交付仍须逐消息核对 live 实体。 */
  historySessions(input: HistoryPageInput): Promise<readonly Session[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) throw consistencyError('历史 Session 批次非法')
    return this.coordinator.withAdmission(async () => {
      const rows = await this.agent(input.agentId).historySessions(input)
      const result: Session[] = []
      for (const row of rows) {
        const current = await this.resolveSession(row.id)
        // 不可用 Session 的内部位置仍推进；正文查询会再次拒绝，不暴露其标题/ID。
        result.push(current?.agentId === input.agentId ? current : { ...row, expiresAt: new Date(0).toISOString() })
      }
      return result
    })
  }

  /** 有界正式历史批次，不可读记录仅用于内部推进，不返回正文。 */
  historyMessages(input: HistoryBatchInput): Promise<readonly HistoryMessage[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 200 || input.maxBytes !== undefined && (!Number.isInteger(input.maxBytes) || input.maxBytes < 0 || input.maxBytes > 2 * 1024 * 1024)) throw consistencyError('历史消息批次非法')
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(input.sessionId)
      if (!session || !this.historyUsable(session)) return []
      const rows = await this.agent(session.agentId).historyMessages(input)
      const result: HistoryMessage[] = []
      // 不可读记录只保留内部扫描位置，防止过滤后的短批次跳过后续有权消息。
      for (const row of rows) result.push(await this.historyRunLive(row, session) ? row : { ...row, content: null, execution: null })
      return result
    })
  }

  /** 原始引用读取每次校验所属 Agent、归属、到期与执行绑定。 */
  historyMessage(agentId: string, sessionId: string, messageId: string): Promise<HistoryMessage | null> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      if (!session || session.agentId !== agentId || !this.historyUsable(session)) return null
      const row = await this.agent(agentId).historyMessage(sessionId, messageId)
      return row && await this.historyRunLive(row, session) ? row : null
    })
  }

  /** 自动整理新增来源查询，不读取旧日记或助手/工具正文。 */
  historyNewUsers(input: HistoryNewInput): Promise<readonly HistoryMessage[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500 || input.maxBytes !== undefined && (!Number.isInteger(input.maxBytes) || input.maxBytes < 0 || input.maxBytes > 2 * 1024 * 1024)) throw consistencyError('新增历史批次非法')
    return this.coordinator.withAdmission(async () => {
      const rows = await this.agent(input.agentId).historyNewUsers(input)
      const result: HistoryMessage[] = []
      for (const row of rows) {
        const session = await this.resolveSession(row.sessionId)
        const live = session && session.agentId === input.agentId && this.historyUsable(session) && await this.historyRunLive(row, session)
        result.push(live ? row : { ...row, content: null, execution: null })
      }
      return result
    })
  }

  /** 与 Session/Run 创建共用短准入锁，捕获序号及旧在途 Run。 */
  captureHistoryBaseline(agentId: string): Promise<HistoryBaseline> {
    return this.coordinator.withAdmission(() => this.agent(agentId).captureHistoryBaseline())
  }

  private historyUsable(session: Session): boolean {
    return !session.expiresAt || Date.parse(session.expiresAt) > Date.now()
  }

  private async historyRunLive(row: HistoryMessage, session: Session): Promise<boolean> {
    const run = await this.resolveRunState(row.runId)
    if (!run || run.agentId !== session.agentId || run.sessionId !== session.id || !row.execution) return false
    try { assertRunExecutionSessionBinding(row.execution, session); return true } catch { return false }
  }

  /** 通过 Session 本地事实定位 Agent，在该库内原子读取对话页。 */
  async getConversationSnapshot(
    sessionId: string,
    before?: string,
    limit = 20,
    options?: { after?: string; anchorRunId?: string },
  ): Promise<ConversationReadSnapshot | null> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session ? this.agent(session.agentId).getConversationSnapshot(sessionId, before, limit, options) : null
    })
  }

  async getMessagesBySession(
    sessionId: string,
    afterId = '0',
    limit = 100,
  ): Promise<readonly Message[]> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session
        ? this.agent(session.agentId).getMessagesBySession(sessionId, afterId, limit)
        : []
    })
  }

  /** 先定位 Run 归属，再在所属 Agent 库按提交引用读取当前轮正文。 */
  async getMessagesByRun(runId: string): Promise<readonly Message[]> {
    return this.coordinator.withAdmission(async () => {
      const run = await this.resolveRunState(runId)
      return run ? this.agent(run.agentId).getMessagesByRun(runId) : []
    })
  }

  /** 轻量历史索引与普通查询共用会话归属及存储准入，不启动执行器。 */
  async getSessionMessageIndex(sessionId: string): Promise<SessionMessageIndex> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session ? this.agent(session.agentId).getSessionMessageIndex(sessionId) : { latestRecordId: '0', toolNames: [] }
    })
  }

  async saveMessageAtomic(
    message: Message,
    event?: RunEvent,
    options?: { requireNative: boolean },
  ): Promise<void> {
    const run = await this.resolveRunState(message.runId)
    if (!run) return
    if (run.sessionId !== message.sessionId || (event && event.runId !== run.id)) {
      throw consistencyError('Message and event have different Run owners')
    }
    await this.agent(run.agentId)
      .saveMessageAtomic(message, event, options)
      .catch((error) => { throw message.attachments?.length ? attachmentStorageError(error) : error })
  }

  async recordToolInvocation(
    record: {
      runId: string
      toolCallId: string
      parentToolCallId?: string | null
      name: string
      toolVersion?: string | null
      arguments: string
      status: 'pending' | 'waiting_approval' | 'waiting_input' | 'running'
      extensionProvider?: import('@keiko/protocol/extension/host').ExtensionToolProvider | null
      mcpServerId?: string | null
      mcpCredentialVersion?: number | null
      mcpConfigFingerprint?: string | null
      authorization?: AuthorizationDecision | null
    },
    event?: RunEvent,
  ): Promise<void> {
    const run = await this.resolveRunState(record.runId)
    if (!run) return
    await this.agent(run.agentId).recordToolInvocation(record, event)
  }

  async saveToolResultAtomic(params: Parameters<SessionStore['saveToolResultAtomic']>[0]): Promise<ToolResult> {
    const run = await this.resolveRunState(params.runId)
    if (!run) {
      return params.taskGroupWrite || params.result.stagedFileIds?.length
        ? { ...params.result, stagedFileIds: undefined, status: 'failed', errorCode: 'TOOL_CANCELLED', output: 'TOOL_CANCELLED: Run is no longer executable' }
        : params.result
    }
    if (params.toolMessage && params.toolMessage.sessionId !== run.sessionId) {
      throw consistencyError('Tool result message belongs to another Session')
    }
    const staged = params.result.stagedFileIds
    const agent = this.agent(run.agentId)
    try {
      return await agent.saveToolResultAtomic({
        ...params,
        ...(this.toolResultFileCommitter ? { commitStagedFiles: this.toolResultFileCommitter } : {}),
      })
    } catch (error) {
      if (!staged?.length) throw error
      const invocation = await agent.getToolInvocation(run.id, params.toolCallId)
      if (!invocation?.name.startsWith('mcp/')) throw attachmentStorageError(error)
      if (invocation.result?.fileRef && invocation.result.output === params.result.output) return invocation.result
      if (params.fileCommitSignal?.aborted && invocation.result &&
          (invocation.result.errorCode === 'TOOL_CANCELLED' || invocation.result.errorCode === 'MCP_RESULT_DELIVERY_FAILED')) {
        // 并发收口先登记取消或停机，本次只清理迟到的暂存，不改写已提交结果。
        return invocation.result
      }
      if (invocation.result || invocation.status !== 'running') throw attachmentStorageError(error)
      // 远端已返回。只在确认未提交后补写本地失败，不重试远端或发布同一批文件。
      const result = failedMcpFileDelivery(params.result, error)
      return await agent.saveToolResultAtomic({ ...params, result }).catch((saveError) => {
        throw Object.assign(new Error(result.output, { cause: saveError }), { code: result.errorCode })
      })
    } finally {
      // 外层事务已结束；取消、失败和回滚的批次不能等到下次启动才释放暂存空间。
      if (staged?.length) await this.discardToolFiles?.({ id: run.sessionId, agentId: run.agentId }, staged).catch(() => undefined)
    }
  }

  getCurrentTaskGroup(sessionId: string): ReturnType<SessionStore['getCurrentTaskGroup']> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session ? this.agent(session.agentId).getCurrentTaskGroup(sessionId) : null
    })
  }

  getTaskGroup(sessionId: string, groupId: string): ReturnType<SessionStore['getTaskGroup']> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      return session ? this.agent(session.agentId).getTaskGroup(sessionId, groupId) : null
    })
  }

  listTaskGroups(sessionId: string, cursor?: string): ReturnType<SessionStore['listTaskGroups']> {
    return this.coordinator.withAdmission(async () => {
      const session = await this.resolveSession(sessionId)
      if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND' })
      return this.agent(session.agentId).listTaskGroups(sessionId, cursor)
    })
  }

  async getToolInvocation(
    runId: string,
    toolCallId: string,
  ): Promise<ToolInvocationRecord | null> {
    const run = await this.resolveRunState(runId)
    return run
      ? this.agent(run.agentId).getToolInvocation(runId, toolCallId)
      : null
  }

  async listToolInvocationsByRun(runId: string, afterEventSeq?: number): Promise<readonly ToolInvocationRecord[]> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).listToolInvocationsByRun(runId, afterEventSeq) : []
  }

  async getEvents(runId: string, afterSeq = 0, limit = 100, agentId?: string): Promise<readonly RunEvent[]> {
    const run = await this.resolveRunState(runId, agentId)
    return run ? this.agent(run.agentId).getEvents(runId, afterSeq, limit) : []
  }

  async getSessionEvents(sessionId: string, afterId = '0', limit = 100, agentId?: string): Promise<readonly (RunEvent & { recordId: string })[]> {
    const session = await this.resolveSession(sessionId, agentId)
    return session ? this.agent(session.agentId).getSessionEvents(sessionId, afterId, limit) : []
  }

  async getLatestSessionRecordId(sessionId: string, agentId?: string): Promise<string> {
    const session = await this.resolveSession(sessionId, agentId)
    return session ? this.agent(session.agentId).getLatestSessionRecordId(sessionId) : '0'
  }

  /** 自动化时限只读取原 Run 所属 Agent 库的首次运行事件。 */
  async getAutomationRunDeadline(runId: string, agentId: string): Promise<number | null> {
    return this.agent(agentId).getAutomationRunDeadline(runId)
  }

  /** 观察提示仍按业务 owner 路由，观测库不可用不影响读取。 */
  async getRunObservation(runId: string): Promise<import('@keiko/protocol').TelemetryContext | undefined> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getRunObservation(runId) : undefined
  }

  async appendEvents(events: readonly RunEvent[]): Promise<void> {
    if (!events.length) return
    const run = await this.resolveRunState(events[0]!.runId)
    if (run) await this.agent(run.agentId).appendEvents(events)
  }

  async appendEvent(event: RunEvent): Promise<void> {
    const run = await this.resolveRunState(event.runId)
    if (run) await this.agent(run.agentId).appendEvent(event)
  }

  async appendSkillLoadedOnce(
    runId: string,
    data: SkillLoadedEventData,
    timestamp: string,
  ): Promise<boolean> {
    const run = await this.resolveRunState(runId)
    return run
      ? this.agent(run.agentId).appendSkillLoadedOnce(runId, data, timestamp)
      : false
  }

  /** 渠道已掌握收件归属，只读取该 Agent 库内的执行水位。 */
  async getChannelRunSnapshot(agentId: string, runId: string): Promise<import('@keiko/protocol').ChannelRunSnapshot | null> {
    return this.manager.isOpen(agentId) && !this.manager.isBlocked(agentId) ? this.agent(agentId).getChannelRunSnapshot(runId) : null
  }

  async getLastEventSeq(runId: string): Promise<number> {
    const run = await this.resolveRunState(runId)
    return run ? this.agent(run.agentId).getLastEventSeq(runId) : 0
  }

  /** 规则已关闭新提交；在清理任何会话前，一次复核全部实体、准备操作和未退出的执行器。 */
  assertAutomationSessionsDeletable(sessionIds: readonly string[]): Promise<void> {
    return this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      for (const sessionId of sessionIds) {
        if (await this.isSessionExecutorActive(sessionId)) {
          throw Object.assign(new Error('关联会话仍有执行或正在准备，未删除任何会话'), { code: 'AUTOMATION_BUSY' })
        }
        const session = await this.resolveSession(sessionId)
        if (session && this.agent(session.agentId).isSessionDeletionBlocked(sessionId, false)) {
          throw Object.assign(new Error('关联会话仍有未结束任务，未删除任何会话'), { code: 'AUTOMATION_BUSY' })
        }
      }
    })
  }

  /** 先持久化共享意图；手动请求仍在本地实体删除后返回，携带 expectedRevision 时先核验乐观锁。 */
  deleteSession(sessionId: string, expectedRevision?: string): Promise<boolean> {
    return this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      const session = await this.resolveSession(sessionId)
      if (!session) return false
      if (expectedRevision !== undefined && session.revision !== expectedRevision) {
        throw resourceVersionConflict('会话已被其他操作修改，请刷新后重试', session.revision)
      }
      const agent = this.agent(session.agentId)
      if (await this.isSessionExecutorActive(sessionId) || agent.isSessionDeletionBlocked(sessionId, false)) {
        throw Object.assign(new Error('Session is still executing'), { code: 'SESSION_BUSY' })
      }
      const markAutomationDeleted = this.automationGuards?.prepareSessionDeletion(session.id, session.sessionKey) ?? null
      const operation = this.deletions().prepare(session, 'manual', new Date().toISOString())
      markAutomationDeleted?.()
      return this.commitSessionDeletionWithinAdmission(operation)
    })
  }

  /** Runner 重试与前台提交共用短时准入；真实执行器退出前不能删除业务事实。 */
  commitSessionDeletion(operation: SessionDeleteArgs): Promise<boolean> {
    return this.coordinator.withAdmission(() => this.commitSessionDeletionWithinAdmission(operation))
  }

  private async commitSessionDeletionWithinAdmission(operation: SessionDeleteArgs): Promise<boolean> {
    const intent = this.getSessionDeletion(operation.sessionId)
    if (!intent || intent.operationId !== operation.operationId || intent.agentId !== operation.agentId) {
      throw consistencyError('Session deletion has no shared intent')
    }
    if (await this.isSessionExecutorActive(operation.sessionId)) {
      throw Object.assign(new Error('Session still has an executor'), { code: 'SESSION_BUSY' })
    }
    const deleted = await this.agent(operation.agentId).commitSessionDeletion(operation)
    if (deleted) this.sessionTitleJobs.delete(operation.sessionId)
    return deleted
  }

  /** 仅打开已发现且未隔离的所属库；缺失库不能当作实体已经删除。 */
  getSessionDeletionTarget(operation: SessionDeleteArgs): Promise<Session | null> {
    return this.coordinator.withAdmission(async () => this.agent(operation.agentId).getSession(operation.sessionId))
  }

  async isSessionExecutorActive(sessionId: string): Promise<boolean> {
    return await this.isExecutorActive(sessionId) || this.isSessionOperationActive(sessionId)
  }

  /** 渠道接收已持有准入；本地 applied 会原子记录创建结果，无需全局预留。 */
  async assertSessionIdUnusedWithinAdmission(sessionId: string): Promise<void> {
    if (await this.findEntityAgent('session', sessionId)) {
      throw idConflict('Session ID is already in use')
    }
    await this.assertSessionNotDeleting(sessionId)
  }

  /** 未完成的目录清理任务仍独占 Session ID，避免迟到清理误删新会话文件。 */
  private async assertSessionNotDeleting(sessionId: string): Promise<void> {
    this.sessionCleanupAdmission(sessionId)
    if (this.getSessionDeletion(sessionId)) throw idConflict('Session ID is pending deletion')
    for (const identity of this.manager.listDatabases()) {
      if (this.manager.getDatabase(identity.agentId).prepare('SELECT 1 FROM channel_inbox_messages WHERE session_id = ? LIMIT 1').get(sessionId)) {
        throw idConflict('Session ID is retained by channel history')
      }
    }
  }

  /** 只复用相同 Agent、SessionKey 和项目的创建重试；不维护永久创建摘要。 */
  private async resolveSessionCandidate(candidate: Session): Promise<Session | null> {
    const existing = await this.resolveSession(candidate.id)
    if (existing) {
      if (this.getSessionDeletion(candidate.id)) throw idConflict('Session ID is pending deletion')
      if (existing.agentId !== candidate.agentId || existing.sessionKey !== candidate.sessionKey ||
          (existing.projectId ?? null) !== (candidate.projectId ?? null)) {
        throw idConflict('Session ID belongs to another creation')
      }
      return existing
    }
    await this.assertSessionNotDeleting(candidate.id)
    return null
  }

  /** 从本地事实定位公开 ID；遍历全部已发现库以拒绝跨 Agent 的重复 ID。 */
  private async findEntityAgent(entityType: 'session' | 'run' | 'approval', entityId: string): Promise<SqliteAgentStore | null> {
    let found: SqliteAgentStore | null = null
    for (const identity of this.manager.listDatabases()) {
      const agent = this.agent(identity.agentId)
      if (await agent.getEntitySessionId(entityType, entityId) === null) continue
      if (found) throw consistencyError('Entity ID exists in multiple Agent databases: ' + entityType + '/' + entityId)
      found = agent
    }
    return found
  }

  private agent(agentId: string): SqliteAgentStore {
    const normalized = normalizeAgentId(agentId)
    this.manager.assertAvailable(normalized)
    let store = this.agents.get(normalized)
    if (!store) {
      store = new SqliteAgentStore(this.manager, normalized, this.historyCleanup, this.content, (run, session) => this.currentRunConfiguration(run, session), {
        find: (id) => this.getSessionDeletion(id),
        list: (id) => this.deletions().list(id),
        prepare: (session, source, now) => this.deletions().prepare(session, source, now),
        assertCreationKeyUnused: (hash) => this.deletions().assertCreationKeyUnused(hash),
      }, {
        stage: (event) => this.notificationStager?.(normalized, event) === true,
        publishCommitted: (events) => this.publishNotificationEvents(events),
      })
      this.agents.set(normalized, store)
    }
    return store
  }

  /** 已知归属也要检查删除门禁；未打开的目标库不回退到其他库。 */
  private agentForRead(agentId: string): SqliteAgentStore | null {
    return this.manager.isOpen(agentId) && !this.manager.isBlocked(agentId) ? this.agent(agentId) : null
  }

  /** 核对本地 Agent 和 canonical SessionKey，并补计算到期时间。 */
  private async resolveSession(id: string, agentId?: string): Promise<Session | null> {
    const agent = agentId === undefined ? await this.findEntityAgent('session', id) : this.agentForRead(agentId)
    if (!agent) return null
    const session = await agent.getSession(id)
    if (!session) return null
    if (session.agentId !== agent.agentId || parseSessionKey(session.sessionKey).agentId !== agent.agentId) {
      throw consistencyError('Session does not belong to its Agent database')
    }
    return { ...session, expiresAt: getSessionExpiresAt(session, this.historyCleanup,
      this.getSessionDeletion(id)?.deletedAt) }
  }

  /** 高频回调可与删除交错；实体消失按不存在处理，归属不一致才报错。 */
  private async resolveRunState(id: string, agentId?: string): Promise<import('@keiko/protocol').RunState | null> {
    const agent = agentId === undefined ? await this.findEntityAgent('run', id) : this.agentForRead(agentId)
    if (!agent) return null
    const run = await agent.getRunState(id)
    if (!run) return null
    const session = await agent.getSession(run.sessionId)
    if (!session) return null
    if (session.agentId !== agent.agentId || run.agentId !== agent.agentId) {
      throw consistencyError('Run does not belong to its Agent database and Session')
    }
    return run
  }

  /** 审批须与其本地 Run 属于同一 Agent；删除后的迟到请求返回不存在。 */
  private async resolveApproval(id: string): Promise<Approval | null> {
    const agent = await this.findEntityAgent('approval', id)
    if (!agent) return null
    const approval = await agent.getApproval(id)
    if (!approval) return null
    const run = await this.resolveRunState(approval.runId)
    if (!run) return null
    if (run.agentId !== agent.agentId) {
      throw consistencyError('Approval does not belong to its Agent database and Run')
    }
    return approval
  }

  private async verifyExistingSession(session: Session, agent: SqliteAgentStore): Promise<void> {
    const resolved = await this.resolveSession(session.id)
    if (!resolved || resolved.agentId !== agent.agentId || resolved.sessionKey !== session.sessionKey) {
      throw consistencyError('Reused Session does not belong to its Agent database')
    }
  }
}

function normalizeSessionCandidate(session: Session): Session {
  const agentId = normalizeAgentId(session.agentId)
  const sessionKey = normalizeSessionKey(session.sessionKey)
  if (parseSessionKey(sessionKey).agentId !== agentId) {
    throw consistencyError('SessionKey belongs to another Agent')
  }
  const executionMode = session.executionMode ?? 'host'
  if (executionMode !== 'host' && executionMode !== 'sandbox') {
    throw Object.assign(new Error('Invalid Session executionMode'), { code: 'INVALID_ARGUMENTS' })
  }
  const projectId = session.projectId ?? null
  const sessionKind = parseSessionKey(sessionKey).kind
  if (executionMode === 'sandbox') {
    if (sessionKind !== 'local') {
      throw Object.assign(new Error('Sandbox Sessions must be local Sessions'), { code: 'INVALID_ARGUMENTS' })
    }
    if (projectId !== null || session.workDirectory != null) {
      throw Object.assign(new Error('Sandbox Sessions cannot bind a project or host directory'), { code: 'INVALID_ARGUMENTS' })
    }
    if (session.mode !== 'normal') {
      throw Object.assign(new Error('Sandbox Sessions only support normal mode'), { code: 'INVALID_ARGUMENTS' })
    }
  }
  if (projectId !== null && (typeof projectId !== 'string' || !projectId.trim() || (sessionKind !== 'local' && sessionKind !== 'automation'))) {
    throw Object.assign(new Error('Only local or automation Sessions can be associated with a project'), { code: 'INVALID_ARGUMENTS' })
  }
  return { ...session, agentId, sessionKey, executionMode, projectId }
}

function idConflict(message: string): KeikoStorageError {
  return new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_ID_CONFLICT, message)
}

function consistencyError(message: string): KeikoStorageError {
  return new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR, message)
}
