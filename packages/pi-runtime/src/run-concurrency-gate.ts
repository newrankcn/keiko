/** 单个 Pi Runtime 默认最多持有的执行槽数量。 */
export const DEFAULT_MAX_CONCURRENT_RUNS = 8
/** 单个 Agent 默认最多持有的执行槽数量。 */
export const DEFAULT_MAX_CONCURRENT_RUNS_PER_AGENT = 4

/** Pi Runtime 进程内 Run 并发门禁的可注入限制与容量释放通知。 */
export interface RunConcurrencyGateOptions {
  /** 全局同时占用的槽位上限。 */
  maxGlobal?: number
  /** 单个 Agent 同时占用的槽位上限。 */
  maxPerAgent?: number
  /** 容量释放后通知宿主持久队列复查；异常会被隔离。 */
  onCapacityAvailable?: (event: { agentId: string; sessionId?: string }) => void
}

interface Lease {
  agentId: string
  sessionId?: string
  acquired: boolean
}

interface Waiter {
  runId: string
  agentId: string
  sessionId?: string
  signal?: AbortSignal
  promise: Promise<boolean>
  resolve: (acquired: boolean) => void
  onAbort?: () => void
}

/**
 * 管理进程内全局与单 Agent 的 Run 执行槽。
 * 数据库 Session 唯一索引仍是同一 Session 单活跃 Run 的最终正确性边界。
 */
export class RunConcurrencyGate {
  private readonly maxGlobal: number
  private readonly maxPerAgent: number
  private readonly leases = new Map<string, Lease>()
  private readonly reservations = new Map<string, Omit<Lease, 'acquired'>>()
  private readonly waiters: Waiter[] = []
  private readonly waiterByRun = new Map<string, Waiter>()

  constructor(private readonly options: RunConcurrencyGateOptions = {}) {
    this.maxGlobal = positiveLimit(options.maxGlobal, DEFAULT_MAX_CONCURRENT_RUNS)
    this.maxPerAgent = positiveLimit(options.maxPerAgent, DEFAULT_MAX_CONCURRENT_RUNS_PER_AGENT)
  }

  /** 判断是否有槽且不会插队于当前已可运行的直接等待者。 */
  hasCapacity(agentId: string): boolean {
    return this.hasFreeSlot(agentId) && !this.hasEligibleWaiter()
  }

  /** 同步占位，供持久化队列在创建 Run 前进行不可竞态的准入。 */
  tryReserve(reservationId: string, agentId: string, sessionId?: string): boolean {
    if (!reservationId || !agentId) throw new TypeError('Run reservation identity must be non-empty')
    if (this.reservations.has(reservationId) || this.leases.has(reservationId)) {
      throw new Error(`Run reservation already exists: ${reservationId}`)
    }
    if (!this.hasCapacity(agentId)) return false
    this.reservations.set(reservationId, { agentId, ...(sessionId ? { sessionId } : {}) })
    return true
  }

  /** 将已占用的预约同步转交给持久化 Run，不释放中间槽位。 */
  promoteReservation(reservationId: string, runId: string, sessionId?: string): void {
    const reservation = this.reservations.get(reservationId)
    if (!reservation) throw new Error(`Run reservation not found: ${reservationId}`)
    if (this.leases.has(runId)) throw new Error(`Run already has a concurrency lease: ${runId}`)
    this.reservations.delete(reservationId)
    this.leases.set(runId, {
      ...reservation,
      ...(sessionId ? { sessionId } : {}),
      acquired: true,
    })
  }

  /** 释放未成功交接的预约；失败路径可安全重复调用。 */
  releaseReservation(reservationId: string): boolean {
    const reservation = this.reservations.get(reservationId)
    if (!reservation) return false
    this.reservations.delete(reservationId)
    this.pump()
    this.notifyCapacity({ agentId: reservation.agentId, ...(reservation.sessionId ? { sessionId: reservation.sessionId } : {}) })
    return true
  }

  /** FIFO 等待执行槽；AbortSignal 中止时即时移出队列并返回 false。 */
  acquire(runId: string, agentId: string, signal?: AbortSignal, sessionId?: string): Promise<boolean> {
    if (!runId || !agentId) throw new TypeError('Run identity must be non-empty')
    const lease = this.leases.get(runId)
    if (lease?.acquired) return Promise.resolve(true)
    const existing = this.waiterByRun.get(runId)
    if (existing) return existing.promise
    if (signal?.aborted) return Promise.resolve(false)

    let resolve!: (acquired: boolean) => void
    const promise = new Promise<boolean>((accept) => { resolve = accept })
    const resolvedSessionId = sessionId ?? lease?.sessionId
    const waiter: Waiter = {
      runId,
      agentId,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(signal ? { signal } : {}),
      promise,
      resolve,
    }
    if (signal) {
      waiter.onAbort = () => {
        this.removeWaiter(waiter)
        waiter.resolve(false)
        this.pump()
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    this.waiters.push(waiter)
    this.waiterByRun.set(runId, waiter)
    this.pump()
    return promise
  }

  /** 审批或人工答复结束后重新取槽；空闲时立即成功，满载时继续 FIFO 等待。 */
  unpause(runId: string, agentId: string, signal?: AbortSignal, sessionId?: string): Promise<boolean> {
    return this.acquire(runId, agentId, signal, sessionId)
  }

  /** 已提交等待状态后释放执行槽，并立即服务其他可运行等待者。 */
  pause(runId: string): boolean {
    const lease = this.leases.get(runId)
    if (!lease || !lease.acquired) return false
    lease.acquired = false
    this.pump()
    this.notifyCapacity({ agentId: lease.agentId, ...(lease.sessionId ? { sessionId: lease.sessionId } : {}) })
    return true
  }

  /** 执行器、工具和事件投影退出后最终归还 Run 槽位。 */
  release(runId: string): boolean {
    const lease = this.leases.get(runId)
    if (!lease) {
      const waiter = this.waiterByRun.get(runId)
      if (!waiter) return false
      this.removeWaiter(waiter)
      waiter.resolve(false)
      this.pump()
      return true
    }
    this.leases.delete(runId)
    const waiter = this.waiterByRun.get(runId)
    if (waiter) {
      this.removeWaiter(waiter)
      waiter.resolve(false)
    }
    this.pump()
    this.notifyCapacity({ agentId: lease.agentId, ...(lease.sessionId ? { sessionId: lease.sessionId } : {}) })
    return true
  }

  /** 当前实际持有槽位数，仅用于确定性测试与运行期诊断。 */
  get activeCount(): number {
    return this.reservations.size + [...this.leases.values()].filter((lease) => lease.acquired).length
  }

  private hasFreeSlot(agentId: string): boolean {
    if (this.activeCount >= this.maxGlobal) return false
    let agentCount = 0
    for (const lease of this.leases.values()) if (lease.acquired && lease.agentId === agentId) agentCount++
    for (const lease of this.reservations.values()) if (lease.agentId === agentId) agentCount++
    return agentCount < this.maxPerAgent
  }

  private hasEligibleWaiter(): boolean {
    return this.waiters.some((waiter) => !waiter.signal?.aborted && this.hasFreeSlot(waiter.agentId))
  }

  /** 可跳过被单 Agent 上限阻塞的等待者，但对实际可运行者维持先到先服务。 */
  private pump(): void {
    while (this.activeCount < this.maxGlobal) {
      const index = this.waiters.findIndex((waiter) => !waiter.signal?.aborted && this.hasFreeSlot(waiter.agentId))
      if (index < 0) break
      const [waiter] = this.waiters.splice(index, 1)
      if (!waiter) break
      this.waiterByRun.delete(waiter.runId)
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
      this.leases.set(waiter.runId, {
        agentId: waiter.agentId,
        ...(waiter.sessionId ? { sessionId: waiter.sessionId } : {}),
        acquired: true,
      })
      waiter.resolve(true)
    }
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter)
    if (index >= 0) this.waiters.splice(index, 1)
    if (this.waiterByRun.get(waiter.runId) === waiter) this.waiterByRun.delete(waiter.runId)
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
  }

  private notifyCapacity(event: { agentId: string; sessionId?: string }): void {
    try { this.options.onCapacityAvailable?.(event) } catch { /* 调度通知不可改变槽位回收结果。 */ }
  }
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Run concurrency limits must be positive safe integers')
  return value
}


