interface SessionExecutionWaiter {
  runId: string
  signal: AbortSignal
  resolve: (acquired: boolean) => void
  promise: Promise<boolean>
  onAbort: () => void
}

interface SessionExecutionQueue {
  ownerRunId: string | null
  waiters: SessionExecutionWaiter[]
}

/**
 * 同一 Session 的进程内物理执行互斥。
 * Run 终态提交不释放所有权，只有执行器、工具和事件投影退出后才移交给队首。
 */
export class SessionExecutionGate {
  private readonly queues = new Map<string, SessionExecutionQueue>()

  /** 同步占定 Session 顺序；AbortSignal 可取消尚未取得所有权的等待者。 */
  reserve(runId: string, sessionId: string, signal: AbortSignal): Promise<boolean> {
    if (!runId || !sessionId) throw new TypeError('Session execution identity must be non-empty')
    if (signal.aborted) return Promise.resolve(false)
    const queue = this.queues.get(sessionId) ?? { ownerRunId: null, waiters: [] }
    this.queues.set(sessionId, queue)
    if (queue.ownerRunId === null) {
      queue.ownerRunId = runId
      return Promise.resolve(true)
    }
    if (queue.ownerRunId === runId) return Promise.resolve(true)
    const existing = queue.waiters.find((waiter) => waiter.runId === runId)
    if (existing) return existing.promise
    let resolve!: (acquired: boolean) => void
    const promise = new Promise<boolean>((accept) => { resolve = accept })
    const waiter = {} as SessionExecutionWaiter
    waiter.runId = runId
    waiter.signal = signal
    waiter.promise = promise
    waiter.resolve = resolve
    waiter.onAbort = () => {
      const index = queue.waiters.indexOf(waiter)
      if (index >= 0) queue.waiters.splice(index, 1)
      signal.removeEventListener('abort', waiter.onAbort)
      resolve(false)
      this.pump(sessionId, queue)
    }
    signal.addEventListener('abort', waiter.onAbort, { once: true })
    queue.waiters.push(waiter)
    return promise
  }

  /** 物理执行完整收口后释放；重复调用安全，不会夺走其他 Run 的所有权。 */
  release(runId: string, sessionId: string): void {
    const queue = this.queues.get(sessionId)
    if (!queue) return
    if (queue.ownerRunId === runId) queue.ownerRunId = null
    else {
      const index = queue.waiters.findIndex((waiter) => waiter.runId === runId)
      if (index >= 0) {
        const [waiter] = queue.waiters.splice(index, 1)
        if (waiter) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
          waiter.resolve(false)
        }
      }
    }
    this.pump(sessionId, queue)
  }

  /** 调度预检：已有所有者或 FIFO 等待者时不创建新的持久队列 Run。 */
  hasCapacity(sessionId: string): boolean {
    const queue = this.queues.get(sessionId)
    return !queue || queue.ownerRunId === null && queue.waiters.length === 0
  }

  private pump(sessionId: string, queue: SessionExecutionQueue): void {
    if (queue.ownerRunId === null) {
      while (queue.waiters.length) {
        const waiter = queue.waiters.shift()!
        waiter.signal.removeEventListener('abort', waiter.onAbort)
        if (waiter.signal.aborted) { waiter.resolve(false); continue }
        queue.ownerRunId = waiter.runId
        waiter.resolve(true)
        break
      }
    }
    if (queue.ownerRunId === null && queue.waiters.length === 0) this.queues.delete(sessionId)
  }
}
