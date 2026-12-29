import { randomUUID } from 'node:crypto'
import type { BusinessJob, BusinessJobHandler, JobJson, Session, SessionDeleteArgs, SessionDeletionPort, TelemetryPort } from '@keiko/protocol'
import { NOOP_TELEMETRY } from '@keiko/protocol'
import { resolveSessionStorageDirectory, type StoragePaths } from './storage-path.js'
import { directoryIdentity, removeOwnedDirectory } from './job-directories.js'
import { channelCleanupArgs, factsConflict, sessionDeleteArgs } from './job-arguments.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { JobRunner } from './job-runner.js'

/** 全局 Job 是唯一删除意图；本地事务与文件操作按实际事实幂等接续。 */
export class SessionCleanupWorker implements BusinessJobHandler, SessionDeletionPort {
  readonly background = true
  private readonly pending = new Map<string, { id: string; args: SessionDeleteArgs }>()
  private readonly keys = new Map<string, string>()
  private readonly settlements = new Map<string, Promise<void>>()
  private stopping = false
  private messageCleanup: (operation: SessionDeleteArgs) => void = () => { throw factsConflict() }
  private sandboxCleanup: (sessionId: string) => Promise<void> = async () => undefined

  constructor(private readonly paths: StoragePaths, private readonly storage: StorageFacade,
    private readonly runner: JobRunner, private readonly coordinator: StorageCoordinator,
    private readonly agents: AgentStoreManager, private readonly cancelRun: (runId: string) => Promise<unknown>,
    private readonly telemetry: TelemetryPort = NOOP_TELEMETRY) {
    for (const job of runner.store.byType('session.delete')) {
      if (!['succeeded', 'cancelled'].includes(job.status)) this.index(job)
    }
  }

  /** 消息清理必须持久登记，主删除 Job 才允许成功并释放文件/创建键门禁。 */
  installMessageCleanup(enqueue: (operation: SessionDeleteArgs) => void): void { this.messageCleanup = enqueue }

  /** 删除会话目录前销毁关联的空闲沙盒解释器（不持存储锁等待退出）。 */
  installSandboxCleanup(cleanup: (sessionId: string) => Promise<void>): void { this.sandboxCleanup = cleanup }

  /** 所有未解决状态都保持门禁，普通失败不会重新启用会话。 */
  find(sessionId: string): SessionDeleteArgs | null { return this.pending.get(sessionId)?.args ?? null }
  /** 返回删除固定范围，供启动恢复及 Agent 物理占用检查使用。 */
  list(agentId?: string): readonly SessionDeleteArgs[] {
    return [...this.pending.values()].map(({ args }) => args).filter((args) => !agentId || args.agentId === agentId)
  }
  /** 原创建绑定已随实体删除；未完成 Job 仍独占摘要，避免重试创建另一实体。 */
  assertCreationKeyUnused(keyHash: string): void {
    if (this.keys.has(keyHash)) throw Object.assign(new Error('Session deletion is not finished'), { code: 'IDEMPOTENCY_CONFLICT' })
  }

  /** 调用方持有统一准入；全部核验和全局 INSERT 必须先于任何本地删除事务。 */
  prepare(session: Session, source: SessionDeleteArgs['source'], deletedAt: string): SessionDeleteArgs {
    const prior = this.find(session.id)
    if (prior) {
      this.assertSession(prior, session)
      return prior
    }
    this.coordinator.assertAdmissionHealthy()
    const db = this.agents.getDatabase(session.agentId)
    if (this.stopping || db.inTransaction) throw factsConflict()
    const args: SessionDeleteArgs = { version: 1, operationId: randomUUID(), agentId: session.agentId,
      sessionId: session.id, deletedAt, source, session: { sessionKey: session.sessionKey, createdAt: session.createdAt },
      creationKeyHashes: (db.prepare("SELECT json_extract(data, '$.keyHash') AS hash FROM run_events WHERE session_id IS NULL AND type = 'session.idempotency' AND json_extract(data, '$.targetSessionId') = ? ORDER BY hash")
        .all(session.id) as { hash: string }[]).map(({ hash }) => hash),
      directory: directoryIdentity(this.paths.dataRoot, resolveSessionStorageDirectory(this.paths, session.agentId, session.id)) }
    sessionDeleteArgs({ args: args as unknown as JobJson })
    for (const hash of args.creationKeyHashes) this.assertCreationKeyUnused(hash)
    const job = this.runner.enqueue('session.delete', args as unknown as JobJson)
    this.index(job)
    return args
  }

  /** Run/渠道恢复前补交历史冻结；即使策略已关闭，原删除意图仍不可撤销。 */
  async prepareStartup(): Promise<void> {
    for (const args of this.list()) {
      if (args.source !== 'history' || this.agents.isBlocked(args.agentId)) continue
      const session = await this.storage.getSessionDeletionTarget(args)
      if (session) {
        this.assertSession(args, session)
        if (!await this.storage.expireSessionAtomic(args.sessionId, args.deletedAt)) throw factsConflict()
      }
    }
  }

  /** 超时后仍在途的取消继续占用 Agent，不能因为 Runner 已转重试而提前关闭库。 */
  isSessionActive(sessionId: string): boolean { return this.settlements.has(sessionId) }
  beginDrain(): void { this.stopping = true }
  async stop(): Promise<void> { this.beginDrain(); await Promise.allSettled(this.settlements.values()) }
  available(job: BusinessJob): boolean { return !this.stopping && !this.agents.isBlocked(sessionDeleteArgs(job).agentId) }

  /** 无阶段检查点：实体存在则先收口删除，实体不存在才允许安排消息和清理原目录。 */
  async execute(job: BusinessJob): Promise<JobJson> {
    const args = sessionDeleteArgs(job)
    const session = await this.storage.getSessionDeletionTarget(args)
    if (session) {
      this.assertSession(args, session)
      if (args.source === 'history') {
        const expired = await this.storage.expireSessionAtomic(args.sessionId, args.deletedAt)
        if (!expired) throw factsConflict()
        await this.settle(args.sessionId, expired.runIds)
      }
      await this.storage.commitSessionDeletion(args)
    }
    await this.coordinator.withAdmission(async () => {
      if (!this.available(job)) throw factsConflict()
      const db = this.agents.getDatabase(args.agentId)
      if (db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(args.sessionId) ||
          db.prepare('SELECT 1 FROM runs WHERE session_id = ?').get(args.sessionId) ||
          await this.storage.isSessionExecutorActive(args.sessionId)) throw factsConflict()
      this.messageCleanup(args)
    })
    const span = this.telemetry.startSpan('keiko.background.execute', { scope: 'keiko.background', parent: null,
      attributes: { 'keiko.background.type': 'session_cleanup', 'keiko.session.id': args.sessionId, 'keiko.agent.id': args.agentId } })
    try {
      await this.sandboxCleanup(args.sessionId)
      await span.run(() => removeOwnedDirectory(this.paths.dataRoot,
        resolveSessionStorageDirectory(this.paths, args.agentId, args.sessionId), args.directory))
      return { sessionDeleted: true, filesRemoved: true }
    } finally { span.end() }
  }

  failure(error: unknown): ReturnType<BusinessJobHandler['failure']> {
    const code = (error as { code?: string })?.code
    if (code && ['SESSION_BUSY', 'EACCES', 'EPERM', 'EBUSY', 'ENOTEMPTY', 'EIO', 'EMFILE', 'ENFILE', 'SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code)) {
      return { status: 'retry_wait', executeAt: new Date(Date.now() + 60_000).toISOString(), result: { reason: '等待执行器退出或存储清理，稍后重试' } }
    }
    const blocked = code && ['JOB_FACTS_CONFLICT', 'JOB_INTERRUPTED', 'STORAGE_IDENTITY_MISMATCH', 'STORAGE_CONSISTENCY_ERROR'].includes(code)
    return { status: blocked ? 'blocked' : 'failed', result: { reason: blocked ? '会话或目录身份需要核对' : '会话删除未完成' } }
  }
  /** 查询只公开目标身份和业务结果，不暴露目录身份或创建键摘要。 */
  project(job: BusinessJob): JobJson {
    const args = sessionDeleteArgs(job)
    const result = job.result && typeof job.result === 'object' && !Array.isArray(job.result) ? job.result : {}
    return { ...result, agentId: args.agentId, sessionId: args.sessionId }
  }
  async retry(job: BusinessJob): Promise<void> { if (!this.available(job)) throw factsConflict() }
  /** 仅在成功状态已持久化后释放门禁；failed/blocked 仍保留全部原身份。 */
  settled(job: BusinessJob): void {
    if (!['succeeded', 'cancelled'].includes(job.status)) return
    const args = sessionDeleteArgs(job)
    if (this.pending.get(args.sessionId)?.id !== job.id) return
    this.pending.delete(args.sessionId)
    for (const hash of args.creationKeyHashes) this.keys.delete(hash)
  }

  /** 整个 Agent 完成删除后覆盖其会话清理，不读取已关闭的私有库。 */
  completeAgent(agentId: string): void {
    for (const type of ['channel.messages_cleanup', 'session.delete']) {
      for (const job of this.runner.store.byType(type)) {
        const owner = type === 'channel.messages_cleanup' ? channelCleanupArgs(job).agentId : sessionDeleteArgs(job).agentId
        if (owner !== agentId || ['succeeded', 'cancelled'].includes(job.status)) continue
        if (this.runner.store.transition(job.id, job.status, 'succeeded', { coveredByAgentDeletion: true })) {
          if (type === 'session.delete') this.settled(this.runner.require(job.id))
        }
      }
    }
  }

  private index(job: BusinessJob): void {
    const args = sessionDeleteArgs(job)
    const prior = this.pending.get(args.sessionId)
    if (prior && prior.id !== job.id) throw factsConflict()
    for (const hash of args.creationKeyHashes) {
      if (this.keys.has(hash) && this.keys.get(hash) !== args.sessionId) throw factsConflict()
      this.keys.set(hash, args.sessionId)
    }
    this.pending.set(args.sessionId, { id: job.id, args })
  }
  private assertSession(args: SessionDeleteArgs, session: Session): void {
    if (!args.session || session.id !== args.sessionId || session.agentId !== args.agentId ||
        session.sessionKey !== args.session.sessionKey || session.createdAt !== args.session.createdAt) throw factsConflict()
  }
  private async settle(sessionId: string, runIds: readonly string[]): Promise<void> {
    let task = this.settlements.get(sessionId)
    if (!task) {
      task = Promise.allSettled(runIds.map((id) => this.cancelRun(id))).then((results) => {
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })
        .finally(() => { if (this.settlements.get(sessionId) === task) this.settlements.delete(sessionId) })
      this.settlements.set(sessionId, task)
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([task, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Session cancellation is still in progress'), { code: 'SESSION_BUSY' })), 5000)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
}
