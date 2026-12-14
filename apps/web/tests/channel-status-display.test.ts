import { describe, expect, it } from 'vitest'
import type { ChannelAccountSummary } from '@keiko/protocol'
import {
  describeChannelStatusAlert,
  getChannelStatusBadgeVariant,
} from '../src/app/settings/channel-status-display.js'

function createSummary(overrides: Partial<ChannelAccountSummary> = {}): ChannelAccountSummary {
  return {
    channelType: 'wecom',
    accountId: 'spark-keiko',
    configured: true,
    enabled: true,
    defaultAgentId: 'main',
    agentIds: ['main'],
    peerBindingCount: 0,
    status: 'connected',
    identityStatus: 'verified',
    hasCredentials: true,
    ingressBlockedCode: null,
    queueBlockedCode: null,
    deliveryBlockedCode: null,
    queuedCount: 0,
    startingCount: 0,
    activeRunCount: 0,
    noRunTerminalCount: 0,
    ingressRecordLimitReached: false,
    pendingDeliveryCount: 0,
    failedDeliveryCount: 0,
    abandonedDeliveryCount: 0,
    interruptedRunCount: 0,
    waitingApprovalRunCount: 0,
    lastConnectedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    lastErrorAt: null,
    ...overrides,
  }
}

describe('channel status display helpers', () => {
  it('returns error alert with detail, code, and timestamp when connection is degraded', () => {
    const alert = describeChannelStatusAlert(createSummary({
      status: 'degraded',
      identityStatus: 'unbound',
      ingressBlockedCode: 'CHANNEL_AUTH_FAILED',
      lastErrorCode: 'CHANNEL_AUTH_FAILED',
      lastErrorMessage: '企业微信认证失败：invalid secret (errcode: 40001)',
      lastErrorAt: '2026-12-11T04:00:00.000Z',
    }))

    expect(alert).toEqual({
      tone: 'error',
      title: '企业微信认证失败，请检查 Bot ID 和 Secret 是否正确。',
      detail: '企业微信认证失败：invalid secret (errcode: 40001)',
      code: 'CHANNEL_AUTH_FAILED',
      occurredAt: '2026-12-11T04:00:00.000Z',
    })
    expect(getChannelStatusBadgeVariant('degraded')).toBe('destructive')
  })

  it('provides a fallback alert when degraded has no error code or detail', () => {
    const alert = describeChannelStatusAlert(createSummary({
      status: 'degraded',
      identityStatus: 'unbound',
    }))

    expect(alert).not.toBeNull()
    expect(alert?.tone).toBe('error')
    expect(alert?.title).toContain('连接异常')
    expect(alert?.detail).toBeNull()
  })

  it('falls back to ingressBlockedCode for misconfigured accounts', () => {
    const alert = describeChannelStatusAlert(createSummary({
      status: 'misconfigured',
      hasCredentials: false,
      ingressBlockedCode: 'CHANNEL_CREDENTIALS_UNAVAILABLE',
    }))

    expect(alert).toMatchObject({
      tone: 'error',
      code: 'CHANNEL_CREDENTIALS_UNAVAILABLE',
    })
    expect(alert?.title).toContain('Secret')
    expect(getChannelStatusBadgeVariant('misconfigured')).toBe('destructive')
  })

  it('returns warning for reconnecting and hides alerts for connected or disabled accounts', () => {
    const reconnecting = describeChannelStatusAlert(createSummary({
      status: 'reconnecting',
      lastErrorCode: 'CHANNEL_CONNECTION_FAILED',
      lastErrorMessage: '无法解析企业微信服务器地址（ENOTFOUND）',
    }))
    expect(reconnecting).toMatchObject({
      tone: 'warning',
      code: 'CHANNEL_CONNECTION_FAILED',
      detail: '无法解析企业微信服务器地址（ENOTFOUND）',
    })
    expect(getChannelStatusBadgeVariant('reconnecting')).toBe('warning')

    expect(describeChannelStatusAlert(createSummary({
      status: 'connected',
      lastErrorCode: 'CHANNEL_CONNECTION_FAILED',
      lastErrorMessage: '旧错误',
    }))).toBeNull()
    expect(describeChannelStatusAlert(createSummary({ status: 'disabled', enabled: false }))).toBeNull()
    expect(getChannelStatusBadgeVariant('connected')).toBe('success')
  })
})
