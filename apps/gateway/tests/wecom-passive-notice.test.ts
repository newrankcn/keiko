import { describe, expect, it, vi } from 'vitest'
import type { ChannelInboundConsumer, ChannelOutboundMessage } from '@keiko/protocol'
import { WecomChannelAdapter, type WecomSdkClient } from '../src/channels/wecom/wecom-channel-adapter.js'

interface FakeWecomClient {
  client: WecomSdkClient
  emit(event: string, ...args: unknown[]): void
  replyStream: ReturnType<typeof vi.fn>
  sendMessage: ReturnType<typeof vi.fn>
}

function createFakeClient(): FakeWecomClient {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let connected = false
  const replyStream = vi.fn(async () => ({ errcode: 0 }))
  const sendMessage = vi.fn(async () => ({ errcode: 0 }))
  const client: WecomSdkClient = {
    get isConnected() { return connected },
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(listener)
      return client
    },
    off(event, listener) { listeners.get(event)?.delete(listener); return client },
    connect() { connected = true },
    disconnect() { connected = false },
    replyStream,
    async updateTemplateCard() { return undefined },
    async replyWelcome() { return undefined },
    sendMessage,
  }
  return {
    client,
    replyStream,
    sendMessage,
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
  }
}

function textFrame(msgid: string, userid: string, content: string) {
  return {
    headers: { req_id: `req_${msgid}` },
    body: {
      msgid,
      aibotid: 'bot-1',
      chattype: 'single',
      from: { userid },
      msgtype: 'text',
      text: { content },
    },
  }
}

describe('WecomChannelAdapter passive notice and active fallback', () => {
  it('SDK 认证后有界暂存消息，宿主核验通过后只按序分发当前连接的帧', async () => {
    const fake = createFakeClient()
    const receive = vi.fn<ChannelInboundConsumer>().mockResolvedValue({ retainReplyContext: false })
    const onDiagnostic = vi.fn()
    const adapter = new WecomChannelAdapter({ accountId: 'acc-1', botId: 'bot-1', secret: 'secret-1', callbackLimit: 2,
      endpoint: 'wss://openws.work.weixin.qq.com', clientFactory: () => fake.client, onDiagnostic })
    let finish!: () => void
    const verification = new Promise<void>((resolve) => { finish = resolve })
    const verify = vi.fn(() => verification)
    try {
      await adapter.start(receive, verify)
      fake.emit('authenticated')
      fake.emit('message', textFrame('old', 'user-a', '旧连接'))
      fake.emit('disconnected')
      fake.emit('authenticated')
      fake.emit('message', textFrame('first', 'user-a', '第一条'))
      fake.emit('authenticated')
      fake.emit('message', textFrame('second', 'user-a', '第二条'))
      fake.emit('message', textFrame('overflow', 'user-a', '超出缓存容量'))
      expect(verify).toHaveBeenCalledTimes(2)
      expect(receive).not.toHaveBeenCalled()
      expect(onDiagnostic).toHaveBeenCalledWith('CHANNEL_CALLBACK_CACHE_FULL', undefined)

      finish()
      await vi.waitFor(() => expect(adapter.getStatus().status).toBe('connected'))
      expect(receive.mock.calls.map(([message]) => message.externalMessageId)).toEqual(['first', 'second'])
    } finally {
      finish()
      await adapter.stop()
    }
  })

  it('候选认证期间不接收帧；重连后原帧的准入凭据失效', async () => {
    const fake = createFakeClient()
    const adapter = new WecomChannelAdapter({ accountId: 'acc-1', botId: 'bot-1', secret: 'secret-1',
      endpoint: 'wss://openws.work.weixin.qq.com', clientFactory: () => fake.client })
    try {
      const prepared = adapter.prepare(async () => undefined)
      await vi.waitFor(() => expect(fake.client.isConnected).toBe(true))
      fake.emit('authenticated')
      fake.emit('message', textFrame('verifying', 'user-a', '候选核验中'))
      await prepared
      fake.emit('message', textFrame('candidate', 'user-a', 'should be ignored'))
      const receive = vi.fn<ChannelInboundConsumer>().mockResolvedValue({ retainReplyContext: true })
      adapter.activate(receive)
      expect(receive).not.toHaveBeenCalled()

      fake.emit('message', textFrame('before', 'user-a', 'first generation'))
      const old = receive.mock.calls[0]?.[1]
      expect(old?.()).toBe(true)
      fake.emit('disconnected')
      fake.emit('authenticated')
      await vi.waitFor(() => expect(adapter.getStatus().status).toBe('connected'))
      expect(old?.()).toBe(false)
      fake.emit('message', textFrame('after', 'user-a', 'next generation'))
      expect(receive.mock.calls[1]?.[1]?.()).toBe(true)
    } finally { await adapter.stop() }
  })

  it('预览 ACK 不明后，未尝试的最终回复仍可主动送达', async () => {
    const fake = createFakeClient()
    fake.replyStream.mockRejectedValueOnce(new Error('preview ack lost'))
    const adapter = new WecomChannelAdapter({ accountId: 'acc-1', botId: 'bot-1', secret: 'secret-1',
      endpoint: 'wss://openws.work.weixin.qq.com', clientFactory: () => fake.client })
    try {
      await adapter.start(async () => ({ retainReplyContext: true }), async () => undefined)
      fake.emit('authenticated')
      await vi.waitFor(() => expect(adapter.getStatus().status).toBe('connected'))
      fake.emit('message', textFrame('preview-failed', 'user-a', 'hello'))
      const content = { channelType: 'wecom', accountId: 'acc-1', externalMessageId: 'preview-failed',
        peer: { kind: 'direct', id: 'user-a' }, messageId: 'stream-1', replyContext: true } as const
      await expect(adapter.deliver({ ...content, kind: 'stream_update', deliveryPolicy: 'passive_only', finish: false, content: '预览' }))
        .resolves.toMatchObject({ success: false })
      const final: ChannelOutboundMessage = { ...content, kind: 'terminal', deliveryPolicy: 'active_allowed', finish: true, content: '正式答复' }
      await expect(adapter.deliver(final)).resolves.toMatchObject({ success: true, mode: 'active' })
      expect(fake.replyStream).toHaveBeenCalledTimes(1)
      expect(fake.sendMessage).toHaveBeenCalledTimes(1)
    } finally { await adapter.stop() }
  })

  it('sends passiveNotice with temporary stream id, releases reply context, and falls back to active send for formal reply', async () => {
    const fake = createFakeClient()
    const adapter = new WecomChannelAdapter({
      accountId: 'acc-1',
      botId: 'bot-1',
      secret: 'secret-1',
      endpoint: 'wss://openws.work.weixin.qq.com',
      clientFactory: () => fake.client,
    })

    await adapter.start(async () => ({
      retainReplyContext: true,
      passiveNotice: '已收到，你的消息已排队。',
    }), async () => undefined)
    fake.emit('authenticated')
    await new Promise((resolve) => setTimeout(resolve, 10))

    fake.emit('message', textFrame('msg-1', 'user-b', 'hello'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(fake.replyStream).toHaveBeenCalledTimes(1)
    expect(fake.replyStream.mock.calls[0]?.[1]).toBe('notice_msg-1')
    expect(fake.replyStream.mock.calls[0]?.[2]).toContain('已收到，你的消息已排队。')
    expect(fake.replyStream.mock.calls[0]?.[3]).toBe(true)

    // 被动上下文已释放，后续正式回复回退为主动发送。
    const receipt = await adapter.deliver({
      kind: 'terminal',
      channelType: 'wecom',
      accountId: 'acc-1',
      externalMessageId: 'msg-1',
      peer: { kind: 'direct', id: 'user-b' },
      messageId: 'out-1',
      replyContext: true,
      content: '正式回复内容',
      deliveryPolicy: 'active_allowed',
      finish: true,
    })
    expect(receipt).toMatchObject({ success: true, mode: 'active' })
    expect(fake.sendMessage).toHaveBeenCalledTimes(1)
    await adapter.stop()
  })

  it('skips passive notice on duplicate callback and cleans up safely when passive replyStream fails', async () => {
    const fake = createFakeClient()
    fake.replyStream.mockRejectedValueOnce(new Error('ack failed'))
    const adapter = new WecomChannelAdapter({
      accountId: 'acc-1',
      botId: 'bot-1',
      secret: 'secret-1',
      endpoint: 'wss://openws.work.weixin.qq.com',
      clientFactory: () => fake.client,
    })

    let calls = 0
    await adapter.start(async () => {
      calls += 1
      if (calls === 1) return { retainReplyContext: false, passiveNotice: '不应发送的重复回执' }
      return { retainReplyContext: true, passiveNotice: '正在处理你的消息，请稍候。' }
    }, async () => undefined)
    fake.emit('authenticated')
    await new Promise((resolve) => setTimeout(resolve, 10))

    fake.emit('message', textFrame('dup-1', 'user-a', 'dup'))
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(fake.replyStream).toHaveBeenCalledTimes(0)

    fake.emit('message', textFrame('msg-2', 'user-a', 'still working?'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.replyStream).toHaveBeenCalledTimes(1)
    expect(fake.replyStream.mock.calls[0]?.[1]).toBe('notice_msg-2')

    // 即使被动提示发送失败，上下文也已安全释放，不阻碍后续主动发送。
    const receipt = await adapter.deliver({
      kind: 'terminal',
      channelType: 'wecom',
      accountId: 'acc-1',
      externalMessageId: 'msg-2',
      peer: { kind: 'direct', id: 'user-a' },
      messageId: 'out-2',
      replyContext: true,
      content: '最终答复',
      deliveryPolicy: 'active_allowed',
      finish: true,
    })
    expect(receipt).toMatchObject({ success: true, mode: 'active' })
    expect(fake.sendMessage).toHaveBeenCalledTimes(1)
    await adapter.stop()
  })
})
