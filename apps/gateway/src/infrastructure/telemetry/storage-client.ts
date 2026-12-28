import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { TelemetryStatus } from '@keiko/protocol'
import { resolveGatewayDistPath } from '../app-root.js'

const OPEN_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const RECOVERY_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000] as const

/**
 * 单 Worker 的受限请求通道；超时或异常退出后终止旧线程，避免遗留写入与隐藏消息积压。
 * 对启动/操作超时与线程异常等可恢复故障支持退避惰性重建，不永久卡死观测能力；
 * 对格式或迁移失败等不可恢复故障保持降级，不重复触发建库。
 */
export class TelemetryStorageClient {
  private worker?: Worker
  private nextId = 0
  private closed = false
  private closing = false
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (cause: Error) => void; timer: NodeJS.Timeout }>()
  private exitWork: Promise<number> | undefined
  private readyPromise?: Promise<void>
  private completeReady?: () => void
  private recoveryAttempts = 0
  private retryAfter = 0
  private recoverable = false
  state: TelemetryStatus['storage'] = 'starting'
  reasonCode: string | null = null

  constructor(
    private readonly options: { file: string; enabled: boolean; historyDays: number },
    private readonly diagnostic: (code: string, detail?: string) => void,
  ) {}

  /** 显式启动或按退避窗口重建后台线程；构造失败回收不应先创建线程。 */
  start(): Promise<void> {
    if (this.closed || this.closing) return Promise.resolve()
    if (this.readyPromise && (this.state === 'starting' || this.state === 'available' || this.state === 'absent')) {
      return this.readyPromise
    }
    if (this.state === 'unavailable') {
      if (!this.recoverable || Date.now() < this.retryAfter) return Promise.resolve()
    }
    this.state = 'starting'
    this.recoverable = false
    let resolveReady!: () => void
    const ready = this.readyPromise = new Promise<void>((resolve) => { resolveReady = resolve })
    this.completeReady = resolveReady
    void this.spawn(ready, resolveReady)
    return ready
  }

  private async spawn(ready: Promise<void>, resolveReady: () => void): Promise<void> {
    const priorExit = this.exitWork
    if (priorExit) {
      try { await priorExit } catch { /* 旧线程退出异常不影响新线程重建。 */ }
      if (this.exitWork === priorExit) this.exitWork = undefined
    }
    if (this.closed || this.closing || this.readyPromise !== ready) {
      resolveReady()
      return
    }
    // 只传递可克隆的存储参数，避免结构兼容的宿主配置夹带 diagnostic 等函数。
    const options = { file: this.options.file, enabled: this.options.enabled, historyDays: this.options.historyDays }
    try {
      const localWorker = new URL('./storage-worker.js', import.meta.url)
      const workerUrl = import.meta.url.endsWith('.ts') || fs.existsSync(localWorker)
        ? localWorker
        : pathToFileURL(resolveGatewayDistPath('infrastructure', 'telemetry', 'storage-worker.js'))
      const worker = this.worker = new Worker(workerUrl, { workerData: options, execArgv: [] })
      const timer = setTimeout(() => {
        if (this.worker === worker) this.fail('TELEMETRY_OPEN_TIMEOUT', true, `timeoutMs=${OPEN_TIMEOUT_MS}`)
      }, OPEN_TIMEOUT_MS)
      timer.unref()
      worker.on('message', (message: { event?: string; storage?: TelemetryStatus['storage']; reasonCode?: string; detail?: string; id?: number; ok?: boolean; data?: unknown }) => {
        if (this.worker !== worker) return
        if (message.event === 'ready') {
          clearTimeout(timer)
          if (this.closed || this.state !== 'starting') return
          this.state = message.storage ?? 'unavailable'
          this.reasonCode = message.reasonCode ?? null
          if (this.state === 'available' || this.state === 'absent') {
            this.recoveryAttempts = 0
            this.retryAfter = 0
            this.recoverable = false
          } else {
            // 数据库格式或迁移失败属于持久化异常，降级后释放线程且不自动自旋重试。
            this.recoverable = false
            this.worker = undefined
            this.exitWork = worker.terminate()
          }
          if (this.reasonCode) this.diagnostic(this.reasonCode, message.detail)
          resolveReady()
          return
        }
        if (message.event === 'diagnostic') {
          this.reasonCode = message.reasonCode ?? 'TELEMETRY_UNAVAILABLE'
          this.diagnostic(this.reasonCode, message.detail)
          return
        }
        const request = this.pending.get(message.id!)
        if (!request) return
        clearTimeout(request.timer)
        this.pending.delete(message.id!)
        if (message.ok) request.resolve(message.data)
        else {
          this.reasonCode = message.reasonCode ?? 'TELEMETRY_UNAVAILABLE'
          this.diagnostic(this.reasonCode, message.detail)
          request.reject(unavailable())
        }
      })
      worker.on('error', (error: Error) => {
        clearTimeout(timer)
        if (this.worker === worker) this.fail('TELEMETRY_WORKER_FAILED', true, error.message)
      })
      worker.on('exit', (exitCode: number) => {
        clearTimeout(timer)
        if (this.worker === worker) {
          this.worker = undefined
          if (!this.closed && !this.closing && this.state !== 'unavailable') {
            this.fail('TELEMETRY_WORKER_EXITED', true, `exitCode=${exitCode}`)
          }
          resolveReady()
        }
      })
    } catch (error) {
      this.fail('TELEMETRY_WORKER_FAILED', true, error instanceof Error ? error.message : String(error))
    }
  }

  async request<T>(operation: string, input?: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
    if (operation !== 'close') await this.start()
    if (this.closed || this.state === 'unavailable' || !this.worker) throw unavailable()
    if (this.pending.size >= 16) throw Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY' })
    const id = ++this.nextId
    const activeWorker = this.worker
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.worker === activeWorker) this.fail('TELEMETRY_OPERATION_TIMEOUT', true, `operation=${operation} timeoutMs=${timeoutMs}`)
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      try { activeWorker.postMessage({ id, operation, input }) }
      catch (error) {
        if (this.worker === activeWorker) this.fail('TELEMETRY_WORKER_FAILED', true, error instanceof Error ? error.message : String(error))
        else { clearTimeout(timer); this.pending.delete(id); reject(unavailable()) }
      }
    })
  }

  /** 在宿主总关闭预算耗尽时立即终止 I/O，不再排队关闭请求。 */
  abort(): void { this.fail('TELEMETRY_FLUSH_TIMEOUT', false) }

  private fail(code: string, recoverable: boolean, detail?: string): void {
    this.state = 'unavailable'
    this.reasonCode = code
    const canRecover = recoverable && !this.closed && !this.closing
    this.recoverable = canRecover
    if (canRecover) {
      const backoff = RECOVERY_BACKOFF_MS[Math.min(this.recoveryAttempts, RECOVERY_BACKOFF_MS.length - 1)]!
      this.recoveryAttempts++
      this.retryAfter = Date.now() + backoff
    }
    this.completeReady?.()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(unavailable())
    }
    this.pending.clear()
    const activeWorker = this.worker
    this.worker = undefined
    if (activeWorker) this.exitWork = activeWorker.terminate()
    this.diagnostic(code, detail)
  }

  /** 明确等待物理线程退出，观测停用也不遗留维护计时器。 */
  async close(): Promise<void> {
    if (this.closed) { await this.exitWork; return }
    this.closing = true
    this.recoverable = false
    try {
      if (this.state === 'starting' && this.readyPromise) await this.readyPromise
      if (this.worker && this.state !== 'unavailable') await this.request('close', undefined, 3000)
    } catch { /* 降级后仍需终止线程。 */ }
    this.closed = true
    this.completeReady?.()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(unavailable())
    }
    this.pending.clear()
    const activeWorker = this.worker
    this.worker = undefined
    if (activeWorker) this.exitWork = activeWorker.terminate()
    await this.exitWork
  }
}
function unavailable(): Error { return Object.assign(new Error('TELEMETRY_UNAVAILABLE'), { code: 'TELEMETRY_UNAVAILABLE' }) }
