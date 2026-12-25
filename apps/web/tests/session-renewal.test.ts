import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayConnectionError } from '@keiko/gateway-client'

const apiMocks = vi.hoisted(() => ({
  getExpiresAt: vi.fn<() => string | undefined>(),
  renew: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}))

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayCredentialKind: () => 'user',
  getGatewaySessionExpiresAt: () => apiMocks.getExpiresAt(),
  renewCurrentUserSession: (...args: unknown[]) => apiMocks.renew(...args),
  subscribeGatewaySessionChanged: () => apiMocks.subscribe(),
}))

import {
  computeSessionRenewalDelay,
  SessionRenewalScheduler,
} from '../src/models/auth/session-renewal.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('SessionRenewalScheduler 会话续期排程', () => {
  it('默认 7 天在到期前约 1 天续期，1 小时 TTL 在剩余一半时续期', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z')
    expect(computeSessionRenewalDelay(now + 7 * DAY, now)).toBe(6 * DAY)
    expect(computeSessionRenewalDelay(now + HOUR, now)).toBe(30 * MINUTE)
    expect(computeSessionRenewalDelay(now, now)).toBe(0)
  })

  it('在到期前自动续期成功，并按新的有效期重排下一次定时器', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    vi.setSystemTime(base)
    let expiresAt = new Date(base + 7 * DAY).toISOString()
    const renew = vi.fn(async () => {
      expiresAt = new Date(Date.now() + 7 * DAY).toISOString()
    })
    const scheduler = new SessionRenewalScheduler({ getExpiresAt: () => expiresAt, renew })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(6 * DAY - 1)
    expect(renew).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(renew).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(6 * DAY - 1)
    expect(renew).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(renew).toHaveBeenCalledTimes(2)
    scheduler.stop()
  })

  it('网络瞬态失败按退避重试且不触发登出回调', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    vi.setSystemTime(base)
    let expiresAt = new Date(base + HOUR).toISOString()
    let attempts = 0
    const renew = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('network down')
      expiresAt = new Date(Date.now() + HOUR).toISOString()
    })
    const onAuthenticationError = vi.fn()
    const scheduler = new SessionRenewalScheduler({
      getExpiresAt: () => expiresAt,
      renew,
      onAuthenticationError,
      retryDelaysMs: [1000],
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(renew).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(renew).toHaveBeenCalledTimes(2)
    expect(onAuthenticationError).not.toHaveBeenCalled()
    scheduler.stop()
  })

  it('认证失败交给统一恢复流程，清理凭据后不再继续排程', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    vi.setSystemTime(base)
    let expiresAt: string | undefined = new Date(base + HOUR).toISOString()
    const renew = vi.fn(async () => {
      throw new GatewayConnectionError('登录凭据已失效', 'GATEWAY_AUTH_INVALID', 401)
    })
    const onAuthenticationError = vi.fn(async () => {
      // 模拟恢复流程确认失效后清空凭据并通知调度重排。
      expiresAt = undefined
    })
    const scheduler = new SessionRenewalScheduler({
      getExpiresAt: () => expiresAt,
      renew,
      onAuthenticationError,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(renew).toHaveBeenCalledTimes(1)
    expect(onAuthenticationError).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(DAY)
    expect(renew).toHaveBeenCalledTimes(1)
    scheduler.stop()
  })

  it('停止调度会取消在途续期并忽略迟到结果', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    vi.setSystemTime(base)
    const expiresAt = new Date(base + HOUR).toISOString()
    const pending = Promise.withResolvers<void>()
    const renew = vi.fn(() => pending.promise)
    const scheduler = new SessionRenewalScheduler({ getExpiresAt: () => expiresAt, renew })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(renew).toHaveBeenCalledTimes(1)
    scheduler.stop()
    pending.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(DAY)
    expect(renew).toHaveBeenCalledTimes(1)
  })
})
