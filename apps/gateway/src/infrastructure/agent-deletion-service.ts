import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeAgentId, type AgentConfig, type AgentDeleteArgs, type AgentDeletionPreview, type BusinessJob,
  type BusinessJobHandler, type DeleteAgentInput, type DeleteAgentResponse, type JobJson, type JobSummary, type Project } from '@keiko/protocol'
import type { SettingsManager, KeikoSettings } from './settings-manager.js'
import type { StoragePaths } from './storage-path.js'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import type { SqliteGlobalStore } from './database/sqlite-global-store.js'
import type { ChannelConfigurationService } from './channel-configuration-service.js'
import type { ChannelManager } from '../channels/channel-manager.js'
import type { JobRunner } from './job-runner.js'
import type { SessionCleanupWorker } from './session-cleanup-worker.js'
import { agentDeleteArgs, factsConflict } from './job-arguments.js'
import { directoryIdentity, removeOwnedDirectory } from './job-directories.js'
import { channelInputStateSql, channelRunIdSql } from './database/sqlite-channel-messages.js'

/** 完整删除的宿主编排；固定 args 只授权原范围，任何失败均保留目标隔离。 */
export class AgentDeletionService implements BusinessJobHandler {
  private readonly operations = new Map<string, number>()
  private readonly channelDeletionJobs = new Map<string, readonly string[]>()
  /** HTTP/IPC 管理读取也参与生命周期，防止 Skill 扫描等异步调用跨越物理删除。 */
  enter(agentId: string): () => void {
    const id = normalizeAgentId(agentId)
    this.stores.assertAvailable(id)
    this.operations.set(id, (this.operations.get(id) ?? 0) + 1)
    return () => { const remaining = (this.operations.get(id) ?? 1) - 1; if (remaining) this.operations.set(id, remaining); else this.operations.delete(id) }
  }
  isDeleting(agentId: string): boolean { return this.stores.isBlocked(agentId) }
  /** 排重覆盖库被隔离期间，账号不可接收、认领或发送，重启也沿持久的任务范围恢复。 */
  isChannelAccountBlocked(accountId: string): boolean {
    for (const accounts of this.channelDeletionJobs.values()) if (accounts.includes(accountId)) return true
    return false
  }
  /** 删除范围内禁止新目录引用，配置、项目和会话准入共用此校验。 */
  assertDirectoryAvailable(directory: string): void {
    for (const job of this.runner.store.byType('agent.delete')) {
      if (['succeeded', 'cancelled'].includes(job.status)) continue
      const args = agentDeleteArgs(job)
      const roots = [path.join(this.paths.agentsPath, args.agentId), ...(args.workspace ? [path.join(this.paths.dataRoot, 'workspace', args.agentId)] : [])]
      if (roots.some((root) => overlaps(root, directory))) throw problem('AGENT_DELETING', '目录正在被智能体删除操作占用')
    }
  }
  private busy(agentId: string): boolean { return (this.operations.get(agentId) ?? 0) > 0 || this.lifecycle.isBusy(agentId) }

  constructor(private readonly paths: StoragePaths, private readonly settings: SettingsManager,
    private readonly agents: Map<string, AgentConfig>, private readonly stores: AgentStoreManager,
    private readonly storage: StorageFacade, private readonly global: SqliteGlobalStore,
    private readonly coordinator: StorageCoordinator, private readonly runner: JobRunner,
    private readonly channels: ChannelConfigurationService, private readonly channelManager: ChannelManager,
    private readonly sessionCleanup: SessionCleanupWorker,
    private readonly lifecycle: { defaultAgentId: string; hostManaged: boolean;
      isBusy: (agentId: string) => boolean; isAccountBusy: (accountId: string, exceptAgentId: string) => boolean;
      resourceRoots: () => readonly string[]; forget: (agentId: string) => void;
      getAutomationBlockers?: (agentId: string) => readonly string[] }) {
    for (const job of runner.store.byType('agent.delete')) {
      if (!['succeeded', 'cancelled'].includes(job.status)) this.channelDeletionJobs.set(job.id, agentDeleteArgs(job).accounts)
    }
  }

  /** 预览只读，不设置门禁；忙碌时返回具体原因，用户可以结束工作后重新发起。 */
  preview(agentId: string): Promise<AgentDeletionPreview> {
    return this.coordinator.withAdmission(() => this.inspect(normalizeAgentId(agentId)))
  }
  /** 同请求重复提交先查记录，再查名单；同步等待完整清理与成功状态提交。 */
  async delete(agentId: string, input: DeleteAgentInput): Promise<DeleteAgentResponse> {
    const id = normalizeAgentId(agentId)
    if (!input || typeof input.impactRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.impactRevision)) {
      throw problem('AGENT_DELETION_CONFIRMATION_REQUIRED', '请先预览并确认永久删除范围')
    }
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 256 ||
        input.idempotencyKey.trim() !== input.idempotencyKey || /[\u0000-\u001f\u007f]/.test(input.idempotencyKey)) throw problem('MISSING_IDEMPOTENCY_KEY')
    const requestKey = digest(input.idempotencyKey)
    const job = await this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      const previous = this.runner.store.byType('agent.delete').find((entry) => {
        const args = agentDeleteArgs(entry)
        return args.agentId === id && args.requestKey === requestKey
      })
      if (previous) {
        if (agentDeleteArgs(previous).impactRevision !== input.impactRevision) throw problem('IDEMPOTENCY_CONFLICT')
        return previous
      }
      this.assertEditable(id)
      const revision = this.settings.revision()
      const preview = await this.inspect(id)
      if (!preview.canDelete) throw problem(id === this.lifecycle.defaultAgentId ? 'AGENT_IS_DEFAULT' : 'AGENT_IN_USE', preview.blockers.join('；'))
      if (preview.impactRevision !== input.impactRevision) throw problem('CONFIG_REVISION_CONFLICT', '删除影响范围已变化，请重新预览')
      const current = this.settings.loadSettings()
      const projects = (await this.global.listProjects()).filter((project) => project.agentId === id)
      const workspace = this.deletableWorkspace(id)
      const args: AgentDeleteArgs = { version: 1, agentId: id, requestKey, impactRevision: preview.impactRevision,
        definitionDigest: digest(definition(current, id)), accounts: preview.accounts,
        routingDigest: digest(routing(current, id, preview.accounts)),
        routingAfterDigest: digest(routing(withoutAgent(current, id, preview.accounts), id, preview.accounts)),
        projects: projects.map((project) => ({ id: project.id, digest: digest(project) })),
        agentDirectory: directoryIdentity(this.paths.dataRoot, path.join(this.paths.agentsPath, id))!, workspace }
      if (!args.agentDirectory || revision !== this.settings.revision()) throw factsConflict()
      if (this.channelManager.isApplyingConfiguration()) throw problem('AGENT_IN_USE', '渠道配置正在切换')
      if (this.busy(id) || this.runner.hasActive(id)) throw problem('AGENT_IN_USE', '仍有任务、管理或文件操作未退出')
      this.assertEditable(id)
      const created = this.runner.enqueue('agent.delete', args as unknown as JobJson)
      this.channelDeletionJobs.set(created.id, args.accounts)
      this.stores.block(id)
      return created
    })
    return { job: await this.requireSuccess(await this.runner.executeNow(job.id)) }
  }
  /** 业务重试继续等待；不把普通失败转为后台预约。 */
  async retry(job: BusinessJob): Promise<void> {
    const args = agentDeleteArgs(job)
    this.assertEditable(args.agentId)
    if (this.busy(args.agentId)) throw problem('AGENT_IN_USE')
  }
  async execute(job: BusinessJob): Promise<JobJson> {
    const args = agentDeleteArgs(job)
    const id = args.agentId
    this.assertEditable(id)
    // 所有删除副作用之前先核验范围；恢复时原目录缺失表示该部分已完成。
    this.assertDirectories(args)
    await this.channels.removeAgent(id, args.accounts, (save) => this.coordinator.withAdmission(async () => {
      this.coordinator.assertAdmissionHealthy()
      const current = this.settings.loadSettings()
      const configured = definition(current, id)
      if (configured && digest(configured) !== args.definitionDigest) throw factsConflict()
      const routeDigest = digest(routing(current, id, args.accounts))
      if (routeDigest !== args.routingDigest && routeDigest !== args.routingAfterDigest) throw factsConflict()
      if (this.busy(id)) throw problem('AGENT_IN_USE')
      if (args.accounts.some((account) => this.lifecycle.isAccountBusy(account, id))) throw problem('AGENT_IN_USE', '共享账号仍有执行器未退出')
      // 启动恢复不会重新打开已隔离私有库；同进程既有连接仍可核对实际占用。
      if (this.stores.isOpen(id)) await this.storage.assertAgentIdleWithinAdmission(id)
      await this.assertReferences(id, args.accounts, args.projects.map((project) => project.id), args.workspace !== null)
      const projects = await this.global.listProjects()
      if (projects.some((project) => project.agentId === id && !args.projects.some((expected) => expected.id === project.id && expected.digest === digest(project)))) throw factsConflict()
      for (const expected of args.projects) {
        const project = projects.find((entry) => entry.id === expected.id)
        if (project && (project.agentId !== id || digest(project) !== expected.digest)) throw factsConflict()
      }
      save()
      this.agents.delete(id)
    }))
    // 配置落盘后才删除项目资料；目录及 Git 工作树始终保留。
    await this.coordinator.withAdmission(async () => {
      for (const expected of args.projects) {
        const project = await this.global.getProject(expected.id)
        if (!project) continue
        if (project.agentId !== id || digest(project) !== expected.digest) throw factsConflict()
        await this.global.deleteProject(expected.id)
      }
      this.lifecycle.forget(id)
      this.storage.closeAgentWithinAdmission(id)
    })
    if (args.workspace) await removeOwnedDirectory(this.paths.dataRoot, path.join(this.paths.dataRoot, 'workspace', id), args.workspace)
    await removeOwnedDirectory(this.paths.dataRoot, path.join(this.paths.agentsPath, id), args.agentDirectory)
    this.sessionCleanup.completeAgent(id)
    return { agentId: id, deleted: true, accountsDisabled: args.accounts }
  }
  /** 仅同进程、无渠道影响且所有事实仍在提交前时允许撤销；重启隔离不尝试重开库。 */
  async cancel(job: BusinessJob): Promise<void> {
    const args = agentDeleteArgs(job)
    await this.coordinator.withAdmission(async () => {
      const current = this.settings.loadSettings()
      if (args.accounts.length || !this.agents.has(args.agentId) || !this.stores.isOpen(args.agentId) ||
          digest(definition(current, args.agentId)) !== args.definitionDigest || digest(routing(current, args.agentId, args.accounts)) !== args.routingDigest) throw problem('JOB_CONFLICT')
      this.assertDirectories(args)
      if (!directoryIdentity(this.paths.dataRoot, path.join(this.paths.agentsPath, args.agentId)) || args.workspace &&
          !directoryIdentity(this.paths.dataRoot, path.join(this.paths.dataRoot, 'workspace', args.agentId))) throw problem('JOB_CONFLICT')
    })
  }

  /** 只有成功状态已落盘才允许同 ID 创建；失败不解锁。 */
  settled(job: BusinessJob): void {
    if (job.status === 'succeeded' || job.status === 'cancelled') {
      this.stores.unblock(agentDeleteArgs(job).agentId)
      this.channelDeletionJobs.delete(job.id)
    }
  }
  failure(error: unknown): ReturnType<BusinessJobHandler['failure']> {
    const code = (error as { code?: string })?.code
    return { status: code === 'JOB_FACTS_CONFLICT' || code === 'JOB_INTERRUPTED' ? 'blocked' : 'failed',
      result: { cleanupComplete: false, reason: code === 'JOB_FACTS_CONFLICT' ? '操作范围与现存事实不一致，需核对后重试'
        : code === 'JOB_INTERRUPTED' ? '执行中断，请核对结果后同步重试' : '智能体已被隔离，专属数据清理未完成' } }
  }
  project(job: BusinessJob): JobJson {
    const result = job.result && typeof job.result === 'object' && !Array.isArray(job.result) ? job.result : {}
    return { ...result, agentId: agentDeleteArgs(job).agentId }
  }
  /** 错误响应带脱敏 Job，HTTP/IPC/客户端能在名单移除后继续核对。 */
  async requireSuccess(job: JobSummary): Promise<JobSummary> {
    if (job.status !== 'succeeded') throw Object.assign(problem('AGENT_DELETION_FAILED', '智能体已停止使用，清理未完成'), { job })
    return job
  }
  private async inspect(id: string): Promise<AgentDeletionPreview> {
    const agent = this.agents.get(id)
    if (!agent) throw problem('AGENT_NOT_FOUND')
    const current = this.settings.loadSettings()
    // 已改绑的账号仍须为原 Agent 库执行排重，直到该库的删除完成。
    const historical = this.stores.isOpen(id) ? this.stores.getDatabase(id).prepare(
      "SELECT DISTINCT account_id AS accountId FROM channel_inbox_messages WHERE channel_type = 'wecom'",
    ).all() as { accountId: string }[] : []
    const accounts = [...new Set([...(current.bindings ?? []).filter((binding) => normalizeAgentId(binding.agentId) === id).map((binding) => binding.match.accountId),
      ...this.channelManager.getBindings().filter((binding) => binding.agentId === id).map((binding) => binding.match.accountId),
      ...historical.map(({ accountId }) => accountId)])].sort()
    const projects = (await this.global.listProjects()).filter((project) => project.agentId === id)
    const workspace = this.deletableWorkspace(id)
    const blockers: string[] = []
    if (id === this.lifecycle.defaultAgentId) blockers.push('默认智能体不能删除')
    if (this.lifecycle.hostManaged || !definition(current, id)) blockers.push('智能体名单由宿主管理')
    if (this.stores.isBlocked(id)) blockers.push('已有未完成的专属数据清理')
    if (this.channelManager.isApplyingConfiguration()) blockers.push('渠道配置正在切换')
    if (accounts.length && !this.channels.getWecomConfiguration().editable) blockers.push('受影响渠道由宿主管理')
    if (this.busy(id) || this.runner.hasActive(id)) blockers.push('智能体仍有后台操作未退出')
    const automationBlockers = this.lifecycle.getAutomationBlockers?.(id) ?? []
    blockers.push(...automationBlockers)
    try {
      await this.storage.assertAgentIdleWithinAdmission(id)
      await this.assertReferences(id, accounts, projects.map((project) => project.id), workspace !== null)
    } catch (error) { blockers.push(error instanceof Error ? error.message : '智能体仍被占用') }
    const privateDirectory = path.join(this.paths.agentsPath, id)
    const workspacePath = path.join(this.paths.dataRoot, 'workspace', id)
    const identity = directoryIdentity(this.paths.dataRoot, privateDirectory)
    if (!identity) blockers.push('专属目录身份缺失')
    const remove = [privateDirectory, ...projects.map((project) => `项目资料：${project.id}`), ...(workspace ? [workspacePath] : [])]
    const preserve = [...new Set([...(agent.workspace && canonical(agent.workspace) !== canonical(workspacePath) ? [agent.workspace] : []),
      ...projects.flatMap(projectPaths)])]
    const impactRevision = digest({ id, definition: definition(current, id), accounts, routing: routing(current, id, accounts),
      activeBindings: this.channelManager.getBindings().filter((binding) => binding.agentId === id), projects, identity, workspace, preserve })
    return { agentId: id, canDelete: blockers.length === 0, blockers, remove, preserve, accounts,
      projectIds: projects.map((project) => project.id), impactRevision }
  }
  /** 固定默认目录随智能体清理；显式指向该路径的配置遵循相同归属规则，拒绝链接根。 */
  private deletableWorkspace(id: string) {
    return directoryIdentity(this.paths.dataRoot, path.join(this.paths.dataRoot, 'workspace', id))
  }
  private assertEditable(id: string): void {
    if (id === this.lifecycle.defaultAgentId) throw problem('AGENT_IS_DEFAULT')
    if (this.lifecycle.hostManaged) throw problem('AGENT_CONFIGURATION_MANAGED_EXTERNALLY')
  }
  private assertDirectories(args: AgentDeleteArgs): void {
    for (const [directory, expected] of [[path.join(this.paths.agentsPath, args.agentId), args.agentDirectory],
      ...(args.workspace ? [[path.join(this.paths.dataRoot, 'workspace', args.agentId), args.workspace] as const] : [])] as const) {
      const actual = directoryIdentity(this.paths.dataRoot, directory)
      if (actual && (actual.dev !== expected.dev || actual.ino !== expected.ino)) throw factsConflict()
    }
  }
  private async assertReferences(id: string, accounts: readonly string[], projectIds: readonly string[], workspace: boolean): Promise<void> {
    const automationBlockers = this.lifecycle.getAutomationBlockers?.(id) ?? []
    if (automationBlockers.length > 0) throw problem('AGENT_IN_USE', automationBlockers.join('；'))
    if (accounts.some((account) => this.lifecycle.isAccountBusy(account, id))) throw problem('AGENT_IN_USE', '共享渠道账号仍有其他智能体的执行器未退出')
    const ownedRoots = [path.join(this.paths.agentsPath, id), ...(workspace ? [path.join(this.paths.dataRoot, 'workspace', id)] : [])]
    const projects = await this.global.listProjects()
    const otherPaths = [...this.agents.values()].filter((agent) => agent.id !== id).flatMap((agent) => agent.workspace ? [agent.workspace] : [])
    // 项目目录永远保留；即使项目资料属于目标，也不能递归删除它的文件。
    otherPaths.push(...projects.flatMap(projectPaths), ...this.lifecycle.resourceRoots(), this.paths.dbPath, this.paths.settingsFilePath)
    for (const identity of this.stores.listDatabases()) {
      if (identity.agentId === id) continue
      const db = this.stores.getDatabase(identity.agentId)
      const sessions = db.prepare('SELECT project_id, work_directory FROM sessions').all() as { project_id: string | null; work_directory: string | null }[]
      for (const session of sessions) {
        if (session.project_id && projectIds.includes(session.project_id)) throw problem('AGENT_IN_USE', '专属项目仍被其他智能体会话引用')
        if (session.work_directory) otherPaths.push(session.work_directory)
      }
      for (const account of accounts) {
        const busy = db.prepare(`SELECT 1 FROM channel_inbox_messages m LEFT JOIN runs r ON r.id = ${channelRunIdSql('m')}
          WHERE m.account_id = ? AND m.channel_type = 'wecom' AND (${channelInputStateSql('m', 'pending')} OR EXISTS(SELECT 1 FROM channel_outbox_messages o WHERE o.inbox_id = m.id AND o.status IN ('pending','sending'))
            OR r.status IN ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling')) LIMIT 1`).get(account)
        if (busy) throw problem('AGENT_IN_USE', `渠道账号「${account}」仍有其他智能体的未完成工作`)
      }
    }
    if (otherPaths.some((candidate) => ownedRoots.some((root) => overlaps(root, candidate)))) throw problem('AGENT_IN_USE', '专属目录仍被其他智能体、项目、会话或执行资源引用')
  }
}
function definition(settings: KeikoSettings, id: string) { return settings.agents?.find((agent) => normalizeAgentId(agent.id) === id) }
function withoutAgent(settings: KeikoSettings, id: string, accounts: readonly string[]): KeikoSettings {
  const wecom = settings.channels?.wecom
  return { ...settings, bindings: (settings.bindings ?? []).filter((binding) => normalizeAgentId(binding.agentId) !== id),
    channels: { ...settings.channels, ...(wecom ? { wecom: { ...wecom, accounts: Object.fromEntries(Object.entries(wecom.accounts)
      .map(([key, account]) => [key, accounts.includes(key) ? { ...account, enabled: false } : account])) } } : {}) } }
}
function routing(settings: KeikoSettings, id: string, accounts: readonly string[]) {
  return { bindings: (settings.bindings ?? []).filter((binding) => accounts.includes(binding.match.accountId) || normalizeAgentId(binding.agentId) === id),
    accounts: accounts.map((key) => [key, settings.channels?.wecom?.accounts[key] ?? null]) }
}
function projectPaths(project: Project): string[] { return [project.directory, ...(project.additionalDirectories ?? [])] }
function overlaps(left: string, right: string): boolean {
  left = canonical(left)
  right = canonical(right)
  const contains = (parent: string, child: string) => { const relative = path.relative(parent, child); return !relative || !relative.startsWith('..') && !path.isAbsolute(relative) }
  return contains(left, right) || contains(right, left)
}
function canonical(directory: string): string {
  try { return fs.realpathSync(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(directory)
    throw error
  }
}
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex') }
function problem(code: string, message = code): Error & { code: string } { return Object.assign(new Error(message), { code }) }
