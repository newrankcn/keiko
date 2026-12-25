import { GatewayConnectionError } from '@keiko/gateway-client'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import {
  getGatewayCredentialKind,
  getGatewaySessionExpiresAt,
  renewCurrentUserSession,
  subscribeGatewaySessionChanged,
} from '../gateway/api.js'

/** 续期最早提前量上限；默认 7 天 TTL 在到期前约 1 天续签，短 TTL 则在剩余一半时续签。 */
const MAX_RENEWAL_LEAD_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const

export interface SessionRenewalSchedulerOptions {
  /** 读取当前用户凭据到期时间；Gateway Token 或未连接时返回 undefined。 */
  readonly getExpiresAt: () => string | undefined
  /** 执行一次续期；成功后由调度器按最新到期时间重排。 */
  readonly renew: (signal?: AbortSignal) => Promise<unknown>
  /** 认证错误交由统一恢复流程处理；恢复后可重新排程。 */
  readonly onAuthenticationError?: (cause: unknown) => void | Promise<unknown>
  readonly now?: () => number
  readonly retryDelaysMs?: readonly number[]
}

/** 计算下一次续期延迟：到期前 min(剩余时间/2, 24h) 执行，已到期返回 0。 */
export function computeSessionRenewalDelay(expiresAtMs: number, nowMs: number): number {
  const remaining = expiresAtMs - nowMs
  if (!Number.isFinite(remaining) || remaining <= 0) return 0
  const lead = Math.min(remaining / 2, MAX_RENEWAL_LEAD_MS)
  return Math.max(0, remaining - lead)
}

function isAuthenticationFailure(error: unknown): boolean {
  return error instanceof GatewayConnectionError && (
    error.code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_REQUIRED ||
    error.code === GATEWAY_ERROR_CODES.GATEWAY_AUTH_INVALID
  )
}

/**
 * 活跃用户会话续期调度器。
 * 单定时器、single-flight，认证失败暂停等待统一恢复，瞬态失败按退避重试且不会早于凭据到期放弃。
 */
export class SessionRenewalScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private abortController: AbortController | undefined
  private active = false
  private inFlight = false
  private retryAttempt = 0
  private retryPending = false
  private readonly now: () => number
  private readonly retryDelays: readonly number[]

  constructor(private readonly options: SessionRenewalSchedulerOptions) {
    this.now = options.now ?? Date.now
    this.retryDelays = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS
  }

  /** 启动调度并按当前到期时间安排首次续期。 */
  start(): void {
    if (this.active) return
    this.active = true
    this.reschedule()
  }

  /** 停止调度并取消在途续期；登出或卸载页面后不得再更新认证状态。 */
  stop(): void {
    this.active = false
    this.clearTimer()
    this.abortController?.abort()
    this.abortController = undefined
    this.retryPending = false
    this.retryAttempt = 0
  }

  /** 在凭据或有效期变化后重排；allowImmediate 为 false 时到期不再立即触发，避免认证失败死循环。 */
  reschedule(allowImmediate = true): void {
    this.clearTimer()
    if (!this.active) return
    const expiresAt = this.options.getExpiresAt()
    if (!expiresAt) {
      this.retryPending = false
      return
    }
    const expiresAtMs = Date.parse(expiresAt)
    if (!Number.isFinite(expiresAtMs)) return
    const delay = computeSessionRenewalDelay(expiresAtMs, this.now())
    if (delay <= 0) {
      this.retryPending = false
      if (allowImmediate && !this.inFlight) void this.runRenewal()
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.runRenewal()
    }, delay)
  }

  /** 页面恢复可见或网络恢复时调用：处于重试等待或临近到期时立即续期，否则重算定时器。 */
  handleResume(): void {
    if (!this.active || this.inFlight) return
    if (this.retryPending) {
      this.clearTimer()
      this.retryPending = false
      void this.runRenewal()
      return
    }
    const expiresAt = this.options.getExpiresAt()
    if (!expiresAt) return
    const expiresAtMs = Date.parse(expiresAt)
    if (!Number.isFinite(expiresAtMs)) return
    const delay = computeSessionRenewalDelay(expiresAtMs, this.now())
    if (delay <= 0) {
      this.clearTimer()
      void this.runRenewal()
      return
    }
    this.reschedule()
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private async runRenewal(): Promise<void> {
    if (!this.active || this.inFlight) return
    this.clearTimer()
    this.inFlight = true
    this.retryPending = false
    const controller = new AbortController()
    this.abortController = controller
    let next: 'normal' | 'after-auth' | 'none' = 'none'
    try {
      await this.options.renew(controller.signal)
      if (this.active) {
        this.retryAttempt = 0
        next = 'normal'
      }
    } catch (cause) {
      if (!this.active || controller.signal.aborted) return
      if (isAuthenticationFailure(cause)) {
        this.retryAttempt = 0
        try {
          await this.options.onAuthenticationError?.(cause)
        } catch {
          // 恢复流程自身失败时交由外层重连或登出兜底。
        }
        if (this.active) next = 'after-auth'
      } else {
        this.scheduleRetry()
      }
    } finally {
      if (this.abortController === controller) this.abortController = undefined
      this.inFlight = false
    }
    if (!this.active) return
    if (next === 'normal') this.reschedule()
    else if (next === 'after-auth') this.reschedule(false)
  }

  private scheduleRetry(): void {
    const expiresAt = this.options.getExpiresAt()
    const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN
    const remaining = Number.isFinite(expiresAtMs) ? expiresAtMs - this.now() : 0
    const base = this.retryDelays[Math.min(this.retryAttempt, this.retryDelays.length - 1)] ?? 30_000
    this.retryAttempt += 1
    // 瞬态错误最多退避到固定上限；若凭据更快到期则提前重试，不在网络故障时误登出。
    const delay = remaining > 0 ? Math.max(1000, Math.min(base, remaining)) : Math.max(1000, base)
    this.retryPending = true
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.retryPending = false
      void this.runRenewal()
    }, delay)
  }
}

export interface StartSessionRenewalOptions {
  /** 认证失败时交给应用统一恢复入口；可忽略其返回值。 */
  readonly onAuthError?: (cause: unknown) => void | Promise<unknown>
}

let activeCleanup: (() => void) | undefined

/**
 * 启动当前页面的用户会话续期；返回清理函数。
 * 仅在账号登录凭据下工作，登录、改密、跨标签页同步与续签后由凭据变更订阅自动重排。
 */
export function startSessionRenewal(options: StartSessionRenewalOptions = {}): () => void {
  activeCleanup?.()
  const scheduler = new SessionRenewalScheduler({
    getExpiresAt: () => getGatewayCredentialKind() === 'user' ? getGatewaySessionExpiresAt() : undefined,
    renew: async (signal) => { await renewCurrentUserSession(signal) },
    onAuthenticationError: options.onAuthError,
  })
  const unsubscribeSession = subscribeGatewaySessionChanged(() => scheduler.reschedule())
  const onVisibility = () => {
    if (document.visibilityState === 'visible') scheduler.handleResume()
  }
  const onOnline = () => scheduler.handleResume()
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline)
  scheduler.start()

  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    unsubscribeSession()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
    scheduler.stop()
    if (activeCleanup === stop) activeCleanup = undefined
  }
  activeCleanup = stop
  return stop
}
