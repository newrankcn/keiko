import type { AgentLimits, ModelRequestTiming } from '@keiko/protocol'

/** 监视一次真实模型流调用；有效增量只重置空闲预算，整轮上限保持独立。 */
export class ModelRequestMonitor {
  private readonly startedAt = performance.now()
  private firstTokenAt?: number
  private finishedAt?: number
  private totalTimer?: NodeJS.Timeout
  private idleTimer?: NodeJS.Timeout

  constructor(
    limits: Pick<AgentLimits, 'modelTimeoutMs' | 'modelIdleTimeoutMs'>,
    onTimeout: (reason: 'model-timeout' | 'model-idle-timeout') => void,
  ) {
    const timeout = (reason: 'model-timeout' | 'model-idle-timeout') => {
      if (this.finishedAt !== undefined) return
      this.finish()
      onTimeout(reason)
    }
    this.totalTimer = setTimeout(() => timeout('model-timeout'), limits.modelTimeoutMs)
    if (limits.modelIdleTimeoutMs !== undefined) {
      this.idleTimer = setTimeout(() => timeout('model-idle-timeout'), limits.modelIdleTimeoutMs)
    }
  }

  /** 仅在非空正文、可见推理或工具参数增量到达时调用；结束后的迟到增量无效。 */
  activity(): void {
    if (this.finishedAt !== undefined) return
    this.firstTokenAt ??= performance.now()
    this.idleTimer?.refresh()
  }

  /** 幂等释放全部计时器并冻结统计；无输出时不补造首 token 或生成耗时。 */
  finish(): ModelRequestTiming {
    this.finishedAt ??= performance.now()
    clearTimeout(this.totalTimer)
    clearTimeout(this.idleTimer)
    this.totalTimer = undefined
    this.idleTimer = undefined
    const round = (value: number) => Math.round(value * 10) / 10
    return {
      requestDurationMs: round(this.finishedAt - this.startedAt),
      firstTokenMs: this.firstTokenAt === undefined ? null : round(this.firstTokenAt - this.startedAt),
      generationDurationMs: this.firstTokenAt === undefined ? null : round(this.finishedAt - this.firstTokenAt),
    }
  }
}
