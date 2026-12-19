import { describe, expect, it, vi } from 'vitest'
import { ChannelDeliveryWorker } from '../src/channels/channel-delivery-worker.js'
import type { ChannelDeliveryRecord, ChannelInboundRecord, ChannelSentMessage } from '@keiko/protocol'

function source(id: string, accountId: string, peerId = id): ChannelInboundRecord {
  return {
    seq: Number(id.replace(/\D/g, '')) || 1,
    id: `in_${id}`,
    direction: 0,
    kind: 'text',
    replyToId: null,
    channelType: 'wecom',
    accountId,
    messageId: `external_${id}`,
    peer: { kind: 'direct', id: peerId },
    senderId: `sender_${id}`,
    sessionId: null,
    eventId: null,
    status: 'failed',
    resultCode: 'CHANNEL_QUEUE_FULL',
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    runId: null,
    inputRevision: null,
    agentId: 'main',
    baseSessionKey: 'agent:main:shared:shared:direct:shared',
    runtimeKey: 'channel-runtime',
    dmScope: 'main',
    sessionKey: 'agent:main:shared:shared:direct:shared',
    input: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

function harness(sources: readonly ChannelInboundRecord[], options: { maxGlobal?: number; maxPerAccount?: number } = {}) {
  const pending = new Map<string, ChannelSentMessage>()
  const calls: Array<{ sourceId: string; accountId: string; peerId: string; done: ReturnType<typeof deferred<{ success: true; mode: 'passive' }>> }> = []
  const messageStore = {
    listQueuedSessionIds: vi.fn(async () => []),
    listDeliverySources: vi.fn(async () => sources.filter((item) => !pending.has(item.id) || pending.get(item.id)?.status === 'pending')),
    getInboundMessage: vi.fn(async (_channel: string, _account: string, messageId: string) => sources.find((item) => item.messageId === messageId) ?? null),
    saveOutput: vi.fn(async ({ sourceId, updatedAt }: { sourceId: string; updatedAt: string }) => {
      const parent = sources.find((item) => item.id === sourceId)!
      const prior = pending.get(sourceId)
      if (prior) return prior
      const message: ChannelSentMessage = {
        seq: 1, id: `out_${sourceId}`, direction: 1, kind: 'text', replyToId: sourceId,
        channelType: parent.channelType, accountId: parent.accountId, messageId: `out_msg_${sourceId}`,
        peer: parent.peer, senderId: null, sessionId: null, eventId: null, status: 'pending', resultCode: null,
        createdAt: updatedAt, updatedAt,
      }
      pending.set(sourceId, message)
      return message
    }),
    listPendingOutputs: vi.fn(async (sourceId: string): Promise<readonly ChannelDeliveryRecord[]> => {
      const message = pending.get(sourceId)
      const parent = sources.find((item) => item.id === sourceId)
      return message && message.status === 'pending' && parent ? [{ message, source: parent }] : []
    }),
    beginSending: vi.fn(async () => true),
    completeDeliveryAttempt: vi.fn(async ({ sourceId }: { sourceId: string }) => {
      const message = pending.get(sourceId)
      if (message) pending.set(sourceId, { ...message, status: 'sent' })
      return true
    }),
  }
  const adapter = {
    deliver: vi.fn(async (message: { externalMessageId: string; accountId: string; peer: { id: string } }) => {
      const done = deferred<{ success: true; mode: 'passive' }>()
      calls.push({ sourceId: message.externalMessageId.replace('external_', 'in_'), accountId: message.accountId, peerId: message.peer.id, done })
      return done.promise
    }),
  }
  const manager = {
    executeDeliveryTask: vi.fn(async (_channel: string, _account: string, operation: () => Promise<void>) => { await operation(); return true }),
    resolveDeliveryAdapter: vi.fn(async () => adapter),
    getReasoningDisplay: vi.fn(() => 'summary'),
  }
  const orchestrator = { reconcileStrandedStarting: vi.fn(async () => undefined), wakeSession: vi.fn(async () => undefined) }
  const worker = new ChannelDeliveryWorker('instance', messageStore as never, {} as never, manager as never,
    orchestrator as never, { concurrency: options })
  return { worker, calls, adapter }
}

describe('ChannelDeliveryWorker bounded concurrency', () => {
  it('starts scans without waiting for acknowledgements and enforces global/account caps fairly', async () => {
    const sources = [
      ...Array.from({ length: 8 }, (_, index) => source(`a${index}`, 'account-a')),
      ...Array.from({ length: 8 }, (_, index) => source(`b${index}`, 'account-b')),
    ]
    const { worker, calls } = harness(sources)
    await worker.runOnce()
    await vi.waitFor(() => expect(calls).toHaveLength(8))
    expect(calls.filter((call) => call.accountId === 'account-a')).toHaveLength(4)
    expect(calls.filter((call) => call.accountId === 'account-b')).toHaveLength(4)
    for (const call of calls) call.done.resolve({ success: true, mode: 'passive' })
    await worker.stop()
  })

  it('serializes delivery to the same peer while allowing other peers in parallel', async () => {
    const sources = [source('p1', 'account-a', 'peer-x'), source('p2', 'account-a', 'peer-x'), source('q1', 'account-a', 'peer-y')]
    const { worker, calls } = harness(sources, { maxGlobal: 8, maxPerAccount: 4 })
    await worker.runOnce()
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls.map((call) => call.peerId)).toContain('peer-x')
    expect(calls.map((call) => call.peerId)).toContain('peer-y')
    calls.forEach((call) => call.done.resolve({ success: true, mode: 'passive' }))
    const inFlight = (worker as unknown as { inFlightSources: Map<string, Promise<void>> }).inFlightSources
    await vi.waitFor(() => expect(inFlight.size).toBe(0))
    await worker.runOnce()
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    calls.at(-1)!.done.resolve({ success: true, mode: 'passive' })
    await worker.stop()
  })
})
