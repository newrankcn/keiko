/** JavaScript setTimeout 的安全单段上限（24 天），防止超长审批有效期触发 32-bit 溢出。 */
const MAX_TIMEOUT_MS = 2_000_000_000

/**
 * 重启后保留在 waiting_approval 的未决审批到期调度器。
 * 仅在内存中维护轻量定时器（unref），避免为等待态常驻完整 Pi AgentSession；
 * 到期时触发宿主回调完成过期收口，停机或取消时统一释放。
 */
export class ApprovalExpiryScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private stopped = false

  constructor(
    private readonly onExpired: (entry: { readonly runId: string; readonly approvalId: string }) => Promise<void>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 为指定未决审批登记到期触发；重复登记同一 approvalId 时先覆盖旧定时器。 */
  schedule(runId: string, approvalId: string, expiresAt: string): void {
    if (this.stopped) return
    this.cancel(approvalId)
    const deadlineMs = Date.parse(expiresAt)
    if (!Number.isFinite(deadlineMs)) return
    this.arm(runId, approvalId, deadlineMs)
  }

  /** 取消单个审批的到期监听（例如审批已由操作者提前决策或 Run 已取消）。 */
  cancel(approvalId: string): void {
    const existing = this.timers.get(approvalId)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.timers.delete(approvalId)
    }
  }

  /** 关闭调度器并清理全部未触发定时器；之后的新增登记将被忽略。 */
  stop(): void {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /** 允许在未退出的进程中重置停机标记（如更新未停机失败回退后重新恢复）。 */
  reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.stopped = false
  }

  /** 当前已挂接的未决审批定时器数量（用于确定性测试验证）。 */
  get size(): number {
    return this.timers.size
  }

  private arm(runId: string, approvalId: string, deadlineMs: number): void {
    if (this.stopped) return
    const remaining = deadlineMs - this.now()
    if (remaining <= 0) {
      const timer = setTimeout(() => {
        this.timers.delete(approvalId)
        if (!this.stopped) void this.onExpired({ runId, approvalId }).catch(() => undefined)
      }, 0)
      timer.unref()
      this.timers.set(approvalId, timer)
      return
    }
    const delayMs = Math.min(remaining, MAX_TIMEOUT_MS)
    const timer = setTimeout(() => {
      this.timers.delete(approvalId)
      if (this.stopped) return
      if (deadlineMs - this.now() > 0) {
        this.arm(runId, approvalId, deadlineMs)
        return
      }
      void this.onExpired({ runId, approvalId }).catch(() => undefined)
    }, delayMs)
    timer.unref()
    this.timers.set(approvalId, timer)
  }
}
