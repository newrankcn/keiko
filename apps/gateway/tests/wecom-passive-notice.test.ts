import { describe, expect, it, vi } from 'vitest'
import { CHAT_IMAGE_LIMITS, type ChannelInboundConsumer, type ChannelOutboundMessage } from '@keiko/protocol'
import { WecomChannelAdapter, type WecomSdkClient } from '../src/channels/wecom/wecom-channel-adapter.js'
import { mapWecomMessage } from '../src/channels/wecom/wecom-message-mapper.js'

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

const image = { url: 'https://media.example.test/image?ticket=temporary', aeskey: 'ephemeral-key' }
const mapOptions = { accountId: 'acc-1', authenticatedBotId: 'bot-1' }

function imageFrame(id: string) {
  const frame = textFrame(id, 'user-a', '')
  return { ...frame, body: { ...frame.body, msgtype: 'image', image } }
}

describe('企微图片回调', () => {
  it('纯图的正文为空，群图文保留原顺序且不取引用图片', () => {
    const standalone = mapWecomMessage(imageFrame('single-image').body, mapOptions)
    expect(standalone.message).toMatchObject({ kind: 'input', input: '', imageCount: 1 })
    expect(standalone.images).toEqual([{ url: image.url, aesKey: image.aeskey }])
    const second = { ...image, url: 'https://media.example.test/second' }
    const mixed = mapWecomMessage({ ...imageFrame('group-mixed').body, chattype: 'group', chatid: 'group-a', msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'image', image }, { msgtype: 'text', text: { content: ' 两张图 ' } }, { msgtype: 'image', image: second }] },
      quote: { msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '历史文字' } }, { msgtype: 'image', image }] } },
    }, mapOptions)
    expect(mixed.message).toMatchObject({ kind: 'input', input: '[引用消息]\n历史文字\n\n[当前消息]\n两张图',
      imageCount: 2, peer: { kind: 'group', id: 'group-a' } })
    expect(mixed.images?.map((item) => item.url)).toEqual([image.url, second.url])
    expect(JSON.stringify(mixed.message)).not.toContain(image.url)
    expect(JSON.stringify(mixed.message)).not.toContain(image.aeskey)
  })

  it('拒绝畸形/超量图文，不把含图的独立指令降级为控制操作', () => {
    const mixed = (msg_item: unknown[]) => mapWecomMessage({ ...imageFrame('mixed').body, msgtype: 'mixed', mixed: { msg_item } }, mapOptions)
    const text = (content: string) => ({ msgtype: 'text', text: { content } })
    const item = { msgtype: 'image', image }
    expect(mixed([text('正文'), { msgtype: 'image', image: { url: image.url } }])).toMatchObject({ message: { kind: 'rejected', reason: 'ATTACHMENT_INVALID' } })
    expect(mixed(Array.from({ length: CHAT_IMAGE_LIMITS.maxCount + 1 }, () => item)))
      .toMatchObject({ message: { kind: 'rejected', reason: 'ATTACHMENT_LIMIT_EXCEEDED' } })
    for (const command of ['/new', '/clear', '/stop', '/compact', '/plan']) {
      expect(mixed([item, text(command)])).toMatchObject({ message: { kind: 'rejected', reason: 'CHANNEL_IMAGE_CONTROL_UNSUPPORTED' } })
    }
    expect(mixed([item, text('/plan 识别截图')])).toMatchObject({ message: { kind: 'input', input: '/plan 识别截图', imageCount: 1 } })
  })

  it('只把读图能力交给入站消费者；被动回复缓存不携带原始正文或媒体凭据', async () => {
    const fake = createFakeClient()
    const download = vi.fn(async () => Buffer.from('picture'))
    const receive = vi.fn<ChannelInboundConsumer>().mockResolvedValue({ retainReplyContext: true })
    const adapter = new WecomChannelAdapter({ accountId: 'acc-1', botId: 'bot-1', secret: 'secret-1',
      endpoint: 'wss://openws.work.weixin.qq.com', clientFactory: () => fake.client, downloadImage: download })
    try {
      await adapter.start(receive, async () => undefined)
      fake.emit('authenticated')
      await vi.waitFor(() => expect(adapter.getStatus().status).toBe('connected'))
      fake.emit('message', imageFrame('unread-image'))
      await expect(adapter.deliver({ channelType: 'wecom', accountId: 'acc-1', externalMessageId: 'unread-image',
        peer: { kind: 'direct', id: 'user-a' }, messageId: 'out-image', replyContext: true, kind: 'status',
        deliveryPolicy: 'active_allowed', finish: true, content: '当前模型不支持图片' })).resolves.toMatchObject({ success: true, mode: 'passive' })
      expect(receive.mock.calls[0]?.[0]).toMatchObject({ kind: 'input', input: '', imageCount: 1 })
      const reader = receive.mock.calls[0]?.[2]
      expect(reader).toBeTypeOf('function')
      expect(() => reader?.(0, 100, new AbortController().signal)).toThrow()
      expect(download).not.toHaveBeenCalled()
      expect(fake.replyStream).toHaveBeenCalledWith({ headers: { req_id: 'req_unread-image' } }, 'out-image', '当前模型不支持图片', true)
    } finally { await adapter.stop() }
  })
})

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
