import { isOrcaModelId, NOOP_TELEMETRY, type TelemetryPort } from '@keiko/protocol'
import type { SessionTitleGenerator, SessionTitleStore } from '@keiko/protocol'

/** 串行消费当前进程的标题候选；失败保留兜底标题，停机后不恢复未完成任务。 */
export class SessionTitleWorker {
  private timer?: NodeJS.Timeout
  private current?: Promise<void>
  private controller?: AbortController
  private stopping = false
  private updateBlocked: () => boolean = () => false

  /** 更新期间暂停新模型请求，已有调用仍计入占用。 */
  installUpdateAdmission(blocked: () => boolean): void { this.updateBlocked = blocked }
  /** 扫描与模型回调未收尾时保持占用，不以请求取消代替退出。 */
  isActive(): boolean { return Boolean(this.current) }

  constructor(
    private readonly store: SessionTitleStore,
    private readonly generator: SessionTitleGenerator,
    private readonly onFailure: (code: string) => void,
    private readonly telemetry: TelemetryPort = NOOP_TELEMETRY,
    private readonly isOrcaModel: (modelId: string) => boolean = isOrcaModelId,
  ) {}

  /** ready 后开始有界读取内存候选，至多一个独立模型请求在途。 */
  start(): void {
    if (this.timer || this.stopping) return
    this.timer = setInterval(() => this.trigger(), 1000)
    this.timer.unref()
    this.trigger()
  }

  /** 停止新准入并中止在途模型调用，先于关闭数据库执行。 */
  beginDrain(): void {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.controller?.abort()
  }

  async stop(): Promise<void> {
    this.beginDrain()
    await this.current
  }

  private trigger(): void {
    if (this.current || this.stopping || this.updateBlocked()) return
    this.current = this.runOnce().catch((error: unknown) => this.report(error))
      .finally(() => { this.current = undefined })
  }

  private async runOnce(): Promise<void> {
    const job = await this.store.getSessionTitleJob()
    if (!job || this.stopping || this.updateBlocked()) return
    if (this.isOrcaModel(job.modelId)) return this.store.finishSessionTitle(job, null)
    const controller = new AbortController()
    this.controller = controller
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('Title generation timed out'), { code: 'MODEL_TIMEOUT' })), 15_000)
    const span = this.telemetry.startSpan('keiko.background.execute', { scope: 'keiko.background', parent: null,
      attributes: { 'keiko.background.type': 'session_title', 'keiko.session.id': job.sessionId } })
    try {
      const title = await span.run(() => this.generator.generate(job, controller.signal))
      if (!this.stopping) await this.store.finishSessionTitle(job, title)
    } catch (error) {
      span.end(this.stopping ? 'UNSET' : 'ERROR', this.stopping ? undefined : 'SESSION_TITLE_GENERATION_FAILED')
      if (!this.stopping) {
        await this.store.finishSessionTitle(job, null)
        this.report(error)
      }
    } finally {
      span.end()
      clearTimeout(timer)
      this.controller = undefined
      await this.store.finishSessionTitle(job, null)
    }
  }

  private report(error: unknown): void {
    this.onFailure((error as { code?: string } | null)?.code ?? 'SESSION_TITLE_GENERATION_FAILED')
  }
}
