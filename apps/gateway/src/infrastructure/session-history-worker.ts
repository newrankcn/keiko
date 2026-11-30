import type { Session, SessionHistoryScan } from '@keiko/protocol'
import type { StorageFacade } from './database/storage-facade.js'

const DISCOVERY_INTERVAL_MS = 60 * 60 * 1_000
const BATCH_LIMIT = 50

/** 仅发现并登记到期历史；取消、实体及文件删除全部交由共享 session.delete Job。 */
export class SessionHistoryWorker {
  private timer?: NodeJS.Timeout
  private current?: Promise<void>
  private stopping = false
  private nextDiscoveryAt = 0
  private dueCursor?: SessionHistoryScan['after']

  constructor(private readonly storage: StorageFacade,
    private readonly onDiagnostic: (event: string, sessionId: string | null, code?: string) => void) {}

  /** Run 恢复前分批登记并冻结到期历史；原有删除意图由删除处理器先恢复门禁。 */
  async prepareStartup(): Promise<void> {
    let after: SessionHistoryScan['after']
    const now = new Date().toISOString()
    while (!this.stopping) {
      const items = await this.storage.scanSessionHistory({ kind: 'due', now, limit: BATCH_LIMIT, after })
      for (const session of items) await this.freeze(session, now)
      if (items.length < BATCH_LIMIT) break
      after = this.cursor(items.at(-1)!)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    this.nextDiscoveryAt = Date.now() + DISCOVERY_INTERVAL_MS
  }

  /** 就绪后按分钟检查是否到发现时间；每轮扫描有界且不重叠。 */
  start(): void {
    if (this.timer || this.stopping) return
    this.timer = setInterval(() => this.trigger(), 60_000)
    this.timer.unref()
    this.trigger()
  }
  beginDrain(): void {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
  async stop(): Promise<void> { this.beginDrain(); await this.current }

  /** 创建时间游标覆盖已登记删除，防止大量冻结历史遮挡后面的新到期会话。 */
  async runOnce(): Promise<void> {
    if (this.stopping || Date.now() < this.nextDiscoveryAt) return
    const now = new Date().toISOString()
    const items = await this.storage.scanSessionHistory({ kind: 'due', now, limit: BATCH_LIMIT, after: this.dueCursor })
    for (const session of items) {
      if (this.stopping) return
      try { await this.freeze(session, now) }
      catch (error) {
        this.onDiagnostic('failed', session.id, (error as { code?: string })?.code ?? 'SESSION_HISTORY_CLEANUP_FAILED')
      }
    }
    this.dueCursor = items.length === BATCH_LIMIT ? this.cursor(items.at(-1)!) : undefined
    if (!this.dueCursor) this.nextDiscoveryAt = Date.now() + DISCOVERY_INTERVAL_MS
  }

  private trigger(): void {
    if (this.current || this.stopping) return
    this.current = this.runOnce().catch((error) => this.onDiagnostic('failed', null,
      (error as { code?: string })?.code ?? 'SESSION_HISTORY_CLEANUP_FAILED')).finally(() => { this.current = undefined })
  }
  private async freeze(session: Session, now: string): Promise<void> {
    if (this.storage.getSessionDeletion(session.id)) return
    if (await this.storage.expireSessionAtomic(session.id, now)) this.onDiagnostic('expired', session.id)
  }
  private cursor(session: Session): NonNullable<SessionHistoryScan['after']> {
    return { agentId: session.agentId, sessionId: session.id, timestamp: session.createdAt }
  }
}
