import { describe, expect, it, vi } from 'vitest'
import { ChannelOrchestrator } from '../src/channels/channel-orchestrator.js'
import type { ChannelInboundMessage, ChannelInboundRecord, Run } from '@keiko/protocol'

vi.mock('@keiko/pi-runtime', () => ({ createSessionId: () => 'unused-session' }))

function inboundRecord(overrides: Partial<ChannelInboundRecord> = {}): ChannelInboundRecord {
  return {
    seq: 2, id: 'in_2', messageKind: 'text',
    channelType: 'wecom', accountId: 'account-1', messageId: 'external-2',
    peer: { kind: 'group', id: 'group-1' }, senderId: 'sender-b', sessionId: 'session-1', eventId: '22',
    status: 'queued', resultCode: null, receivedAt: '2026-12-17T00:00:00.000Z',
    runId: null, inputRevision: 1, agentId: 'main', baseSessionKey: 'agent:main:wecom:shared:group:group-1',
    runtimeKey: 'runtime-key', dmScope: null, sessionKey: 'agent:main:wecom:shared:group:group-1', input: 'hello',
    ...overrides,
  }
}

function inboundMessage(overrides: Partial<ChannelInboundMessage> = {}): ChannelInboundMessage {
  return { kind: 'input', channelType: 'wecom', accountId: 'account-1', externalMessageId: 'external-2',
    peer: { kind: 'group', id: 'group-1' }, senderId: 'sender-b', input: 'hello', ...overrides } as ChannelInboundMessage
}

function makeOrchestrator(now: () => string, options: {
  toolsActive?: boolean
  runStatus?: Run['status']
  head?: Partial<ChannelInboundRecord> | null
} = {}) {
  const activeRun = {
    id: 'run-a',
    status: options.runStatus ?? 'running',
    execution: { origin: { kind: 'channel', channelType: 'wecom', accountId: 'account-1',
      peer: { kind: 'group', id: 'group-1' }, senderId: 'sender-a' } },
  } as unknown as Run
  const sessionStore = { getActiveRunBySession: vi.fn(async () => activeRun) }
  const messageStore = { peekNextQueued: vi.fn(async () => options.head === undefined ? { id: 'in_2', senderId: 'sender-b' } : options.head) }
  const runtime = { getActiveRunActivity: vi.fn(() => ({ hasActiveTools: options.toolsActive ?? false })) }
  const orchestrator = new ChannelOrchestrator(sessionStore as never, messageStore as never, runtime as never,
    {} as never, new Map(), { now })
  const notify = (orchestrator as unknown as {
    queueNoticeIfWaiting(message: ChannelInboundMessage, record: ChannelInboundRecord): Promise<string | undefined>
  }).queueNoticeIfWaiting.bind(orchestrator)
  return { notify }
}

describe('Channel queue notice cooldowns', () => {
  it('limits queued notices to once per Session and sender per three seconds without suppressing others', async () => {
    let timestamp = Date.parse('2026-12-17T00:00:00.000Z')
    const { notify } = makeOrchestrator(() => new Date(timestamp).toISOString())
    expect(await notify(inboundMessage(), inboundRecord())).toBe('已收到，你的消息已排队。')
    timestamp += 2_999
    expect(await notify(inboundMessage(), inboundRecord())).toBeUndefined()
    // Different sender or different session is not suppressed by sender-b's cooldown.
    expect(await notify(inboundMessage({ senderId: 'sender-c' }), inboundRecord({ senderId: 'sender-c' }))).toBe('已收到，你的消息已排队。')
    expect(await notify(inboundMessage(), inboundRecord({ sessionId: 'session-2' }))).toBe('已收到，你的消息已排队。')
    timestamp += 1
    expect(await notify(inboundMessage(), inboundRecord())).toBe('已收到，你的消息已排队。')
  })

  it('throttles same-sender tool progress separately by Run at five seconds', async () => {
    let timestamp = Date.parse('2026-12-17T00:00:00.000Z')
    const { notify } = makeOrchestrator(() => new Date(timestamp).toISOString(), {
      toolsActive: true,
      head: { id: 'in_a', senderId: 'sender-a' },
    })
    const msgA = inboundMessage({ senderId: 'sender-a' })
    const recA = inboundRecord({ id: 'in_a', senderId: 'sender-a' })
    expect(await notify(msgA, recA)).toBe('正在处理你的消息，请稍候。')
    timestamp += 4_999
    // Within 5s progress cooldown, same-sender supplement is not misreported as queued.
    expect(await notify(msgA, recA)).toBeUndefined()
    // Meanwhile another sender still gets the queued notice independently.
    expect(await notify(inboundMessage({ senderId: 'sender-b' }), inboundRecord({ senderId: 'sender-b' }))).toBe('已收到，你的消息已排队。')
    timestamp += 1
    expect(await notify(msgA, recA)).toBe('正在处理你的消息，请稍候。')
  })
})
