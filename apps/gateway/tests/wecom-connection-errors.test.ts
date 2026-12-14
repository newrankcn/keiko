import { describe, expect, it } from 'vitest'
import { WecomChannelAdapter, type WecomSdkClient } from '../src/channels/wecom/wecom-channel-adapter.js'

interface FakeWecomClient {
  client: WecomSdkClient
  emit(event: string, ...args: unknown[]): void
}

function createFakeClient(): FakeWecomClient {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let connected = false
  const client: WecomSdkClient = {
    get isConnected() {
      return connected
    },
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return client
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener)
      return client
    },
    connect() {
      connected = true
    },
    disconnect() {
      connected = false
    },
    async replyStream() { return undefined },
    async updateTemplateCard() { return undefined },
    async replyWelcome() { return undefined },
    async sendMessage() { return undefined },
  }
  return {
    client,
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args)
      }
    },
  }
}

describe('WecomChannelAdapter connection error diagnostics', () => {
  it('preserves auth failure detail across reconnects and auth exhaustion', async () => {
    const fake = createFakeClient()
    const diagnostics: Array<{ code: string; detail?: string }> = []
    let tick = 0
    const adapter = new WecomChannelAdapter({
      accountId: 'spark-keiko',
      botId: 'aib-test-bot-id',
      secret: 'super-secret-value-123',
      endpoint: 'wss://openws.work.weixin.qq.com',
      clientFactory: () => fake.client,
      now: () => new Date(1_700_000_000_000 + (tick += 2_000)),
      onDiagnostic: (code, detail) => {
        diagnostics.push({ code, detail })
      },
    })

    await adapter.start(
      async () => ({ retainReplyContext: false }),
      async () => undefined,
    )

    fake.emit('error', new Error('Authentication failed: invalid secret (code: 40001)'))
    expect(adapter.getStatus()).toMatchObject({
      status: 'degraded',
      lastErrorCode: 'CHANNEL_AUTH_FAILED',
      lastErrorMessage: '企业微信认证失败：invalid secret (errcode: 40001)',
    })

    // SDK 认证失败后会紧接着触发 disconnected 和 reconnecting，不得覆盖已记录的认证错误
    fake.emit('disconnected', '1000')
    fake.emit('reconnecting', 1)
    expect(adapter.getStatus()).toMatchObject({
      status: 'reconnecting',
      lastErrorCode: 'CHANNEL_AUTH_FAILED',
      lastErrorMessage: '企业微信认证失败：invalid secret (errcode: 40001)',
    })

    const exhausted = Object.assign(new Error('Max auth failure attempts exceeded (5)'), {
      code: 'WS_AUTH_FAILURE_EXHAUSTED',
    })
    fake.emit('error', exhausted)
    expect(adapter.getStatus()).toMatchObject({
      status: 'degraded',
      lastErrorCode: 'CHANNEL_AUTH_FAILED',
      lastErrorMessage: '企业微信认证失败：invalid secret (errcode: 40001)（认证连续失败次数已达上限，已停止自动重连，请检查 Bot ID 和 Secret）',
    })
    expect(diagnostics.at(-1)?.code).toBe('CHANNEL_AUTH_FAILED')
    expect(diagnostics.at(-1)?.detail).toContain('errcode: 40001')

    await adapter.stop()
  })

  it('classifies network errors, keeps root cause on reconnect exhaustion, and redacts credentials', async () => {
    const fake = createFakeClient()
    const diagnostics: Array<{ code: string; detail?: string }> = []
    let tick = 0
    const adapter = new WecomChannelAdapter({
      accountId: 'spark-keiko',
      botId: 'aib-sensitive-bot',
      secret: 'top-secret-999',
      endpoint: 'wss://openws.work.weixin.qq.com',
      clientFactory: () => fake.client,
      now: () => new Date(1_700_000_000_000 + (tick += 2_000)),
      onDiagnostic: (code, detail) => {
        diagnostics.push({ code, detail })
      },
    })

    await adapter.start(
      async () => ({ retainReplyContext: false }),
      async () => undefined,
    )

    const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND openws.work.weixin.qq.com'), {
      code: 'ENOTFOUND',
    })
    fake.emit('error', dnsError)
    expect(adapter.getStatus()).toMatchObject({
      status: 'degraded',
      lastErrorCode: 'CHANNEL_CONNECTION_FAILED',
      lastErrorMessage: '无法解析企业微信服务器地址（ENOTFOUND）',
    })

    const reconnectExhausted = Object.assign(new Error('Max reconnect attempts exceeded (10)'), {
      code: 'WS_RECONNECT_EXHAUSTED',
    })
    fake.emit('error', reconnectExhausted)
    expect(adapter.getStatus().lastErrorMessage).toBe(
      '无法解析企业微信服务器地址（ENOTFOUND）（重连次数已达上限，已停止自动重连）',
    )

    fake.emit(
      'error',
      new Error('Unexpected response for aib-sensitive-bot with top-secret-999 Bearer abc123 token=xyz'),
    )
    const redacted = adapter.getStatus().lastErrorMessage ?? ''
    expect(redacted).not.toContain('top-secret-999')
    expect(redacted).not.toContain('aib-sensitive-bot')
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('xyz')
    expect(redacted).toContain('[REDACTED]')
    expect(diagnostics.at(-1)?.detail).toBe(redacted)

    await adapter.stop()
  })

  it('records connection replacement and replaces stale error after a recovered connection drops', async () => {
    const fake = createFakeClient()
    let tick = 0
    const adapter = new WecomChannelAdapter({
      accountId: 'spark-keiko',
      botId: 'aib-test-bot-id',
      secret: 'super-secret-value-123',
      endpoint: 'wss://openws.work.weixin.qq.com',
      clientFactory: () => fake.client,
      now: () => new Date(1_700_000_000_000 + (tick += 2_000)),
    })

    await adapter.start(
      async () => ({ retainReplyContext: false }),
      async () => undefined,
    )

    fake.emit('error', new Error('Authentication failed: temporary error (code: 50001)'))
    fake.emit('authenticated')
    // 等待异步 handleAuthenticated 里的 verifyIdentity 完成
    await Promise.resolve()
    await Promise.resolve()
    expect(adapter.getStatus().status).toBe('connected')

    // 恢复成功后再发生普通断线时，应记录新的断线原因，而非沿用旧的认证错误
    fake.emit('disconnected', '1006 abnormal closure')
    expect(adapter.getStatus()).toMatchObject({
      status: 'reconnecting',
      lastErrorCode: 'CHANNEL_CONNECTION_FAILED',
      lastErrorMessage: '长连接已断开：1006 abnormal closure',
    })

    fake.emit('event.disconnected_event')
    expect(adapter.getStatus()).toMatchObject({
      status: 'degraded',
      lastErrorCode: 'CHANNEL_CONNECTION_REPLACED',
      lastErrorMessage: '企业微信机器人长连接已在其他实例建立，当前连接被服务端断开',
    })

    await adapter.stop()
  })
})
