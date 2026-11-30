import { randomUUID } from 'node:crypto'
import type { BusinessJob, BusinessJobHandler, JobJson, JobStore, JobSummary } from '@keiko/protocol'

/** 显式装配受信类型处理器；同步调用直接执行，后台领取总并发为一。 */
export class JobRunner {
  private readonly handlers = new Map<string, BusinessJobHandler>()
  private readonly active = new Map<string, Promise<JobSummary>>()
  private timer?: NodeJS.Timeout
  private scan?: Promise<void>
  private cursor?: Pick<JobSummary, 'executeAt' | 'createdAt' | 'id'>
  private stopping = false
  private blocked: () => boolean = () => false
  /** 更新排空期间暂停领取和新执行，已进入的实际工作继续受跟踪。 */
  installAdmission(blocked: () => boolean): void { this.blocked = blocked }
  constructor(readonly store: JobStore) {}

  /** 受信类型只由宿主显式登记，重复类型视为装配错误。 */
  register(type: string, handler: BusinessJobHandler): void {
    if (this.handlers.has(type)) throw new Error(`Duplicate Job handler: ${type}`)
    this.handlers.set(type, handler)
  }
  /** 业务必须先完成准入和去重，再登记；不接受外部任意 type/args。 */
  enqueue(type: string, args: JobJson, executeAt = new Date().toISOString()): BusinessJob {
    this.assertOpen()
    this.handler(type)
    const now = new Date().toISOString()
    const job: BusinessJob = { id: `job_${randomUUID()}`, type, status: 'queued', args, result: null,
      executeAt, createdAt: now, updatedAt: now }
    this.store.create(job)
    return job
  }
  /** 同请求共享实际 Promise；重试也必须等待旧执行真实退出。 */
  executeNow(id: string, retry = false): Promise<JobSummary> {
    const active = this.active.get(id)
    if (active) return active
    this.assertOpen()
    if (this.blocked()) throw jobError('KEIKO_UPDATE_BUSY')
    const job = this.require(id)
    const task = Promise.resolve().then(async () => {
      const handler = this.handler(job.type)
      if (retry) {
        if (!['failed', 'blocked', 'retry_wait'].includes(job.status) || !handler.retry) throw jobError('JOB_CONFLICT')
        await handler.retry(job)
      } else if (job.status !== 'queued' && job.status !== 'retry_wait') return this.summary(this.require(id))
      if (handler.available && !handler.available(job)) throw jobError('JOB_CONFLICT')
      if (!this.store.transition(id, job.status, 'running', null, new Date().toISOString())) throw jobError('JOB_CONFLICT')
      const running = this.require(id)
      try {
        const result = await handler.execute(running)
        if (!this.store.transition(id, 'running', 'succeeded', result)) throw jobError('JOB_CONFLICT')
      } catch (error) {
        const failure = handler.failure(error)
        if (!this.store.transition(id, 'running', failure.status, failure.result, failure.executeAt)) throw error
      }
      const finished = this.require(id)
      handler.settled?.(finished)
      return this.summary(finished)
    }).finally(() => { if (this.active.get(id) === task) this.active.delete(id) })
    this.active.set(id, task)
    return task
  }
  /** 未知类型和崩溃中的执行不盲目重放；业务可以核验后通过显式 retry 接续。 */
  async recover(): Promise<void> {
    let before: string | undefined
    do {
      const jobs = this.store.list({ limit: 100, ...(before ? { before } : {}) })
      for (const job of jobs) {
        const handler = this.handlers.get(job.type)
        if (job.status !== 'running' && !(job.status === 'queued' && (!handler || !handler.background))) continue
        await handler?.recover?.(job)
        this.store.transition(job.id, job.status, 'blocked', handler?.failure(jobError('JOB_INTERRUPTED')).result ?? null)
      }
      before = jobs.length === 100 ? jobs.at(-1)!.id : undefined
    } while (before)
  }
  /** 只有业务脱敏投影进入查询响应，内部参数始终省略。 */
  summary(job: BusinessJob): JobSummary {
    const { args: _args, ...summary } = job
    return { ...summary, result: this.handlers.get(job.type)?.project(job) ?? null }
  }
  /** 在最新存储事实中定位 Job，未知 ID 使用稳定错误。 */
  require(id: string): BusinessJob {
    const job = this.store.get(id)
    if (!job) throw jobError('JOB_NOT_FOUND')
    return job
  }
  /** 同时包含同步、后台和取消核验，实际退出后才释放执行槽位。 */
  hasActive(agentId?: string, type?: string): boolean {
    return [...this.active.keys()].some((id) => {
      const job = this.require(id)
      return (!type || job.type === type) && (!agentId || (job.args as Record<string, JobJson> | null)?.agentId === agentId)
    })
  }
  /** 取消与执行互斥，业务证明安全后才提交取消终态。 */
  async cancel(id: string): Promise<JobSummary> {
    this.assertOpen()
    if (this.blocked()) throw jobError('KEIKO_UPDATE_BUSY')
    if (this.active.has(id)) throw jobError('JOB_CONFLICT')
    const job = this.require(id)
    if (!['queued', 'retry_wait', 'failed', 'blocked'].includes(job.status)) throw jobError('JOB_CONFLICT')
    const handler = this.handler(job.type)
    if (!handler.cancel) throw jobError('JOB_CONFLICT')
    // 先保留执行槽位，防止扫描或 retry 穿过取消核验。
    const task = Promise.resolve().then(async () => {
      await handler.cancel!(job)
      if (!this.store.transition(id, job.status, 'cancelled', null)) throw jobError('JOB_CONFLICT')
      const cancelled = this.require(id)
      handler.settled?.(cancelled)
      return this.summary(cancelled)
    }).finally(() => { if (this.active.get(id) === task) this.active.delete(id) })
    this.active.set(id, task)
    return task
  }
  /** 就绪后每秒扫描有限到期页，关闭时先停止领取。 */
  start(onError: (error: unknown) => void): void {
    if (this.timer || this.stopping) return
    const trigger = () => {
      if (this.scan || this.stopping) return
      this.scan = this.runDue().catch(onError).finally(() => { this.scan = undefined })
    }
    this.timer = setInterval(trigger, 1000)
    this.timer.unref()
    trigger()
  }
  beginDrain(): void {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
  async stop(): Promise<void> {
    this.beginDrain()
    await this.scan
    await Promise.allSettled(this.active.values())
  }
  private async runDue(): Promise<void> {
    const due = this.store.due(new Date().toISOString(), 50, this.cursor)
    this.cursor = due.length === 50 ? due.at(-1)! : undefined
    for (const job of due) {
      if (this.stopping || this.blocked()) break
      const handler = this.handlers.get(job.type)
      if (!handler) { this.store.transition(job.id, job.status, 'blocked', null); continue }
      if (!handler.background) continue
      try {
        if (handler.available && !handler.available(job)) continue
        await this.executeNow(job.id)
      } catch (error) {
        this.store.transition(job.id, job.status, 'blocked', handler.failure(error).result)
      }
    }
    this.store.prune(new Date(Date.now() - 7 * 86_400_000).toISOString())
  }
  private handler(type: string): BusinessJobHandler {
    const handler = this.handlers.get(type)
    if (!handler) throw jobError('JOB_TYPE_UNSUPPORTED')
    return handler
  }
  private assertOpen(): void { if (this.stopping) throw jobError('GATEWAY_NOT_READY') }
}

function jobError(code: string): Error & { code: string } { return Object.assign(new Error(code), { code }) }
