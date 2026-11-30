import type { BusinessJob, BusinessJobHandler, ChannelMessagesCleanupArgs, JobJson, SessionDeleteArgs } from '@keiko/protocol'
import type { AgentStoreManager } from '../infrastructure/database/agent-store-manager.js'
import type { StorageCoordinator } from '../infrastructure/database/storage-coordinator.js'
import type { JobRunner } from '../infrastructure/job-runner.js'
import { channelCleanupArgs, factsConflict } from '../infrastructure/job-arguments.js'
import { AgentChannelStore } from './agent-channel-store.js'

export interface ChannelMaintenanceWorkerOptions {
  now?: () => Date
  onDiagnostic?: (code: string) => void
}

/** 定时器只补登记；实际批量删除由共享 JobRunner 的唯一后台执行槽调度。 */
export class ChannelMaintenanceWorker implements BusinessJobHandler {
  readonly background = true
  private timer?: NodeJS.Timeout
  private current?: Promise<void>
  private stopping = false
  constructor(private readonly agents: AgentStoreManager, private readonly admission: StorageCoordinator,
    private readonly runner: JobRunner, private readonly options: ChannelMaintenanceWorkerOptions = {}) {}
  start(): void {
    if (this.timer || this.stopping) return
    this.timer = setInterval(() => this.trigger(),3600000)
    this.timer.unref()
    this.trigger()
  }
  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.current
  }
  runOnce(): Promise<void> {
    if (this.stopping) return Promise.resolve()
    if (this.current) return this.current
    const current = this.admission.withAdmission(async () => {
      for (const { agentId } of this.agents.listDatabases()) {
        if (this.agents.isBlocked(agentId)) continue
        if (this.runner.store.byType('channel.messages_cleanup').some((job) => {
          const args = channelCleanupArgs(job)
          return args.scope === 'terminal' && args.agentId === agentId && !['succeeded','cancelled'].includes(job.status)
        })) continue
        this.runner.enqueue('channel.messages_cleanup',{ version:1,scope:'terminal',agentId })
      }
    }).finally(() => { if (this.current === current) this.current = undefined })
    this.current = current
    return current
  }
  /** 主删除 Job 成功前幂等登记；共享意图保留期间可从固定参数补漏。 */
  enqueueSession(receipt: SessionDeleteArgs): void {
    const args: ChannelMessagesCleanupArgs = { version:1,scope:'session',agentId:receipt.agentId,
      sessionId:receipt.sessionId,operationId:receipt.operationId,deletedAt:receipt.deletedAt }
    const prior = this.runner.store.byType('channel.messages_cleanup').find((job) => {
      const saved = channelCleanupArgs(job)
      return saved.scope === 'session' && saved.operationId === receipt.operationId
    })
    if (prior) {
      const saved = channelCleanupArgs(prior)
      if (saved.scope !== 'session' || saved.agentId !== args.agentId || saved.sessionId !== args.sessionId || saved.deletedAt !== args.deletedAt) throw factsConflict()
      return
    }
    this.runner.enqueue('channel.messages_cleanup',args,new Date(Date.parse(receipt.deletedAt)+30*86400000).toISOString())
  }
  available(job: BusinessJob): boolean { return !this.agents.isBlocked(channelCleanupArgs(job).agentId) }
  /** 每批根消息与全部输出同事务删除；任何未终结消息都会阻止其整组回收。 */
  async execute(job: BusinessJob): Promise<JobJson> {
    const args = channelCleanupArgs(job)
    const now = (this.options.now?.() ?? new Date()).toISOString()
    if (Date.parse(job.executeAt) > Date.parse(now)) throw Object.assign(new Error('Cleanup is not due'),{ code:'CHANNEL_CLEANUP_PENDING',executeAt:job.executeAt })
    let removed = 0, more = false
    const started = performance.now()
    for (let batch = 0; batch < 10; batch++) {
      const count = await this.admission.withAdmission(async () => {
        if (!this.available(job) || !this.agents.listDatabases().some(({ agentId }) => agentId === args.agentId)) throw factsConflict()
        const db = this.agents.getDatabase(args.agentId)
        if (args.scope === 'session' && (db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(args.sessionId) ||
          db.prepare('SELECT 1 FROM runs WHERE session_id = ?').get(args.sessionId))) throw factsConflict()
        return new AgentChannelStore(this.agents,args.agentId).cleanupTerminal(now,500,args.scope === 'session' ? args.sessionId : undefined)
      })
      removed += count
      more = count === 500
      if (!more) break
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (performance.now()-started >= 50) break
    }
    if (args.scope === 'session') {
      const remaining = this.agents.getDatabase(args.agentId).prepare('SELECT 1 FROM channel_messages WHERE direction = 0 AND session_id = ? LIMIT 1').get(args.sessionId)
      if (remaining && !more) throw factsConflict()
      if (remaining) throw Object.assign(new Error('Cleanup has another batch'),{ code:'CHANNEL_CLEANUP_PENDING',executeAt:new Date(Date.parse(now)+1000).toISOString() })
    }
    return { removedGroups:removed }
  }
  failure(error: unknown): ReturnType<BusinessJobHandler['failure']> {
    const value = error as { code?: string; executeAt?: string }
    if (value.code === 'CHANNEL_CLEANUP_PENDING' || ['SQLITE_BUSY','SQLITE_LOCKED'].includes(value.code ?? '')) return {
      status:'retry_wait',executeAt:value.executeAt ?? new Date(Date.now()+60000).toISOString(),result:{ reason:'等待下一批消息清理' },
    }
    return { status:'blocked',result:{ reason:'消息清理需要核对存储事实' } }
  }
  project(job: BusinessJob): JobJson { return job.result }
  async retry(job: BusinessJob): Promise<void> { if (!this.available(job)) throw factsConflict() }
  private trigger(): void { void this.runOnce().catch((error) => this.options.onDiagnostic?.((error as { code?: string }).code ?? 'CHANNEL_MAINTENANCE_FAILED')) }
}
