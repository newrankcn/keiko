import { NOOP_TELEMETRY, type TelemetryPort } from '@keiko/protocol'
import type { AgentCatalog } from '@keiko/protocol'
import type { MemoryCurationService } from './memory-curation-service.js'

/** 内部轮转维护：全局生成并发一，清理与草稿生成独立推进。 */
export class MemoryCurationWorker {
  private timer: ReturnType<typeof setInterval> | null = null
  private current: Promise<void> | null = null
  private draining = false
  private updateBlocked: () => boolean = () => false

  /** 更新门禁可恢复，下载失败后下一轮维护可继续执行。 */
  installUpdateAdmission(blocked: () => boolean): void { this.updateBlocked = blocked }
  /** 包括后台文件维护在内的在途轮次，供更新前核对空闲。 */
  isActive(agentId?: string): boolean { return Boolean(this.current) && (agentId === undefined || agentId === this.currentAgentId) }
  private currentAgentId?: string
  private agentBlocked: (agentId: string) => boolean = () => false
  /** 已登记删除的目标不再进入维护轮次，既有轮次仍参与忙碌检查。 */
  installAgentAdmission(blocked: (agentId: string) => boolean): void { this.agentBlocked = blocked }
  private cursor = 0
  private readonly recovered = new Set<string>()

  /** 同 ID 新建时重新核验维护起点，不沿用已删除实例的恢复缓存。 */
  forgetAgent(agentId: string): void { this.recovered.delete(agentId) }

  constructor(private readonly service: MemoryCurationService, private readonly agents: AgentCatalog,
    private readonly onError: (error: unknown) => void, private readonly telemetry: TelemetryPort = NOOP_TELEMETRY) {}

  /** Gateway ready 后启动；每分钟只维护一个 Agent 的最多 20 项，再轮转。 */
  start(): void {
    if (this.timer || this.draining) return
    this.timer = setInterval(() => { void this.runOnce().catch(this.onError) }, 60_000)
    this.timer.unref()
    void this.runOnce().catch(this.onError)
  }
  runOnce(): Promise<void> {
    if (this.draining || this.updateBlocked()) return Promise.resolve()
    if (this.current) return this.current
    const current = this.process(); this.current = current
    void current.finally(() => { if (this.current === current) this.current = null }).catch(() => {})
    return current
  }
  beginDrain(): void { this.draining = true; if (this.timer) clearInterval(this.timer); this.timer = null; this.service.beginDrain() }
  /** 等实际生成/管理操作完成；失败由应用保留库与实例锁并允许再次 stop。 */
  async stop(): Promise<void> { this.beginDrain(); await this.current?.catch(() => {}); await this.service.stop() }

  private async process(): Promise<void> {
    const ids = [...this.agents.keys()].filter((id) => !this.agentBlocked(id))
    if (!ids.length || this.draining || this.updateBlocked()) return
    const agentId = ids[this.cursor++ % ids.length]
    this.currentAgentId = agentId
    const span = this.telemetry.startSpan('keiko.background.execute', { scope: 'keiko.background', parent: null,
      attributes: { 'keiko.background.type': 'memory_curation', 'keiko.agent.id': agentId } })
    try { await span.run(async () => {
    await this.service.maintain(agentId, !this.recovered.has(agentId)); this.recovered.add(agentId)
    if (this.draining || this.updateBlocked()) return
    try { await this.service.automatic(agentId) } catch (error) { this.onError(error) }
    if (!this.draining && !this.updateBlocked()) await this.service.generateNext(agentId)
    }) } catch (error) { span.end('ERROR', 'MEMORY_CURATION_UNAVAILABLE'); throw error }
    finally { span.end(); this.currentAgentId = undefined }
  }
}
