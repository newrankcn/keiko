import { describe, expect, it, vi } from 'vitest'
import { buildChannelRuntimeKey, buildChannelSessionKey } from '@keiko/protocol'
import type { ChannelDeliveryRecord, ChannelInboundRecord, ChannelOutboundMessage, ChannelOutboxMessage, Run, Session } from '@keiko/protocol'
import type { WecomReasoningDisplay } from '@keiko/protocol/gateway'
import { ChannelMessageDelivery } from '../src/channels/channel-message-delivery.js'

function source(id: string, accountId: string, peerId = id): ChannelInboundRecord {
  return {
    seq: Number(id.replace(/\D/g, '')) || 1,
    id: `in_${id}`,
    messageKind: 'text',
    channelType: 'wecom',
    accountId,
    messageId: `external_${id}`,
    peer: { kind: 'direct', id: peerId },
    senderId: `sender_${id}`,
    sessionId: null,
    eventId: null,
    status: 'failed',
    resultCode: 'CHANNEL_QUEUE_FULL',
    receivedAt: '2026-12-17T00:00:00.000Z',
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
  const pending = new Map<string, ChannelOutboxMessage>()
  const calls: Array<{ sourceId: string; accountId: string; peerId: string; done: ReturnType<typeof deferred<{ success: true; mode: 'passive' }>> }> = []
  const messageStore = {
    listDeliverySources: vi.fn(async () => sources.filter((item) => !pending.has(item.id) || pending.get(item.id)?.status === 'pending')),
    listPendingOutputs: vi.fn(async (_agentId: string, sourceId: string, _limit?: number): Promise<readonly ChannelDeliveryRecord[]> => {
      const parent = sources.find((item) => item.id === sourceId)!
      const message = pending.get(sourceId) ?? {
        seq: 1, id: `out-${sourceId}`, inboxId: sourceId, deliveryKey: `input-failure:${sourceId}`,
        contentKind: 'input_failure', contentRef: null, contentCode: 'CHANNEL_QUEUE_FULL', contentVersion: 1,
        status: 'pending', resultCode: null, attemptId: null, attemptStartedAt: null, platformReceipt: null,
        createdAt: parent.receivedAt, updatedAt: parent.receivedAt,
      }
      pending.set(sourceId, message)
      return message.status === 'pending' ? [{ message, source: parent }] : []
    }),
    beginSending: vi.fn(async () => 'attempt-1'),
    completeDeliveryAttempt: vi.fn(async ({ inboxId }: { inboxId: string }) => {
      const message = pending.get(inboxId)
      if (message) pending.set(inboxId, { ...message, status: 'sent' })
      return true
    }),
  }
  const adapter = {
    getStatus: () => ({ status: 'connected' }),
    deliver: vi.fn(async (message: { externalMessageId: string; accountId: string; peer: { id: string } }) => {
      const done = deferred<{ success: true; mode: 'passive' }>()
      calls.push({ sourceId: message.externalMessageId.replace('external_', 'in_'), accountId: message.accountId, peerId: message.peer.id, done })
      return done.promise
    }),
  }
  const manager = {
    executeDeliveryTask: vi.fn(async (_channel: string, _account: string, operation: () => Promise<void>) => { await operation(); return true }),
    deliveryBlockCode: () => null,
    resolveDeliveryAdapter: vi.fn(async () => adapter),
    getReasoningDisplay: vi.fn(() => 'summary'),
  }
  const worker = new ChannelMessageDelivery(messageStore as never, {} as never, manager as never, { concurrency: options })
  return { worker, calls, adapter, manager, messageStore }

}

describe('ChannelMessageDelivery bounded concurrency', () => {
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
    const { worker, calls, messageStore } = harness(sources, { maxGlobal: 8, maxPerAccount: 4 })
    await worker.runOnce()
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(messageStore.listPendingOutputs).toHaveBeenCalledWith('main', 'in_p1', 1)
    expect(calls.map((call) => call.peerId)).toContain('peer-x')
    expect(calls.map((call) => call.peerId)).toContain('peer-y')
    calls.forEach((call) => call.done.resolve({ success: true, mode: 'passive' }))
    const inFlight = (worker as unknown as { inFlightSources: Map<string, Promise<void>> }).inFlightSources
    await vi.waitFor(() => expect(inFlight.size).toBe(0))
    await worker.runOnce()
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    expect(calls.filter((call) => call.peerId === 'peer-x').map((call) => call.sourceId)).toEqual(['in_p1', 'in_p2'])
    calls.at(-1)!.done.resolve({ success: true, mode: 'passive' })
    await worker.stop()
  })

  it('leaves disconnected replies pending and persists the platform receipt only after an attempt', async () => {
    const { worker, calls, manager, adapter, messageStore } = harness([source('a1', 'account-a')])
    manager.resolveDeliveryAdapter.mockResolvedValueOnce(null as never)
    await worker.runOnce()
    const inFlight = (worker as unknown as { inFlightSources: Map<string, Promise<void>> }).inFlightSources
    await vi.waitFor(() => expect(inFlight.size).toBe(0))
    expect(calls).toHaveLength(0)
    expect(messageStore.beginSending).not.toHaveBeenCalled()

    adapter.deliver.mockResolvedValueOnce({ success: true, mode: 'passive', externalReceiptId: 'req-ack-1' } as never)
    await worker.runOnce()
    await vi.waitFor(() => expect(messageStore.completeDeliveryAttempt).toHaveBeenCalledWith(expect.objectContaining({
      inboxId: 'in_a1', contentVersion: 1, attemptId: 'attempt-1', platformReceipt: 'req-ack-1', status: 'sent',
    })))
    await worker.stop()
  })

  it('marks ACK ambiguity unknown for the original attempt', async () => {
    const { worker, adapter, messageStore } = harness([source('a1', 'account-a')])
    adapter.deliver.mockResolvedValueOnce({ success: false, mode: 'passive', errorCode: 'CHANNEL_REPLY_ACK_TIMEOUT' } as never)
    await worker.runOnce()
    await vi.waitFor(() => expect(messageStore.completeDeliveryAttempt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'unknown', resultCode: 'CHANNEL_REPLY_ACK_TIMEOUT', attemptId: 'attempt-1',
    })))
    await worker.stop()
  })

  function runDeliveryFixture(webReply?: ChannelDeliveryRecord['webReply']) {
    const inbound = source('stream-1', 'account-a')
    inbound.sessionKey = inbound.baseSessionKey = buildChannelSessionKey({ agentId: 'main', channel: 'wecom', accountId: inbound.accountId, peer: inbound.peer, dmScope: 'main' })
    const runtimeKey = buildChannelRuntimeKey({ agentId: inbound.agentId, channel: inbound.channelType,
      accountId: inbound.accountId, peer: inbound.peer })
    const activeSource: ChannelInboundRecord = {
      ...inbound, status: 'processed', resultCode: null, sessionId: 'session-1', eventId: '10',
      runId: 'run-1', runtimeKey, input: 'hello',
    }
    const session = { id: 'session-1', agentId: inbound.agentId, sessionKey: inbound.sessionKey } as Session
    const execution = {
      version: 1,
      runtimeKey,
      baseSessionKey: inbound.baseSessionKey,
      dmScope: 'main',
      origin: { kind: 'channel', channelType: inbound.channelType, accountId: inbound.accountId,
        peer: inbound.peer, senderId: inbound.senderId, inboundMessageId: inbound.id },
    }
    const run = { id: 'run-1', sessionId: session.id, status: 'running', updatedAt: '2026-12-19T00:00:00.000Z', execution } as Run
    const terminal = { runId: run.id, seq: 11, recordId: '21', type: 'run.completed', data: { result: '最终答复' } }
    const events = [
      { seq: 1, type: 'model.text_delta', data: { delta: 'hello' } },
      { seq: 2, type: 'model.reasoning_delta', data: { delta: '第一' } },
      { seq: 3, type: 'model.reasoning_delta', data: { delta: '轮' } },
      { seq: 4, type: 'message.committed', data: { message: { role: 'assistant', content: 'hello' } } },
      { seq: 5, type: 'model.reasoning_delta', data: { delta: '已撤销' } },
      { seq: 6, type: 'model.output_discarded', data: {} },
      { seq: 7, type: 'model.reasoning_delta', data: { delta: '停机前未提交' } },
      { seq: 8, type: 'model.request_started', data: { modelAttemptId: 'resumed', turn: 4 } },
      { seq: 9, type: 'model.reasoning_delta', data: { delta: '最后一轮' } },
      { seq: 10, type: 'message.committed', data: { messageCommit: { role: 'assistant' } } },
      terminal,
    ]
    const deliver = vi.fn(async (_message: ChannelOutboundMessage) => ({ success: true as const, mode: 'passive' as const }))
    const adapter = { deliver, getStatus: () => ({ status: 'connected' }) }
    const messageStore = {
      listDeliverySources: vi.fn(async () => [activeSource]),
      webReplyTargets: vi.fn(() => [{ inboxId: activeSource.id }]),
      getRunSnapshot: vi.fn(async () => ({ run, session, throughEventSeq: run.status === 'running' ? 2 : terminal.seq })),
      getRunDeliveryEvent: vi.fn(async () => terminal),
      beginSending: vi.fn(async () => 'attempt-1'),
      completeDeliveryAttempt: vi.fn(async () => true),
      listPendingOutputs: vi.fn(async () => webReply ? [{ source: activeSource, webReply,
        message: { id: 'out-web', inboxId: activeSource.id, contentKind: 'web_final_text', contentVersion: 1 } }]
        : run.status === 'completed' ? [{ source: activeSource,
        message: { id: 'out-1', contentVersion: 1, contentKind: 'final_text', contentRef: terminal.recordId } }] : []),
    }
    const getEvents = vi.fn(async (_runId: string, after: number, limit: number, _agentId: string) =>
      events.filter((event) => event.seq > after).slice(0, limit))
    const sessionStore = { assertSessionUsable: vi.fn(async () => undefined), getEvents }
    const manager = {
      executeDeliveryTask: vi.fn(async (_channel: string, _account: string, operation: () => Promise<void>) => { await operation(); return true }),
      deliveryBlockCode: () => null,
      resolveDeliveryAdapter: vi.fn(async (): Promise<typeof adapter | null> => adapter),
      isAccountAdmissionOpen: () => true,
      getReasoningDisplay: vi.fn((): WecomReasoningDisplay => 'summary'),
    }
    const onDiagnostic = vi.fn()
    const worker = new ChannelMessageDelivery(messageStore as never, sessionStore as never, manager as never, { onDiagnostic })
    const scan = async () => {
      await worker.runOnce()
      await vi.waitFor(() => expect(worker.isSessionActive(session.id)).toBe(false))
    }
    return { worker, run, scan, manager, deliver, getEvents, messageStore, onDiagnostic }
  }

  it('Web 断线待发，重连只向选定对端主动投递新回答，跳过旧任务和思考预览', async () => {
    const { worker, scan, manager, deliver, getEvents, messageStore } = runDeliveryFixture({
      runId: 'web-run', operatorId: 'user-1', result: 'Web 最终回答',
    })
    manager.resolveDeliveryAdapter.mockResolvedValueOnce(null)
    await scan()
    expect(messageStore.beginSending).not.toHaveBeenCalled()
    expect(messageStore.completeDeliveryAttempt).not.toHaveBeenCalled()
    await scan()
    expect(messageStore.webReplyTargets).toHaveBeenCalledWith('main', 'session-1', 'user-1', 'in_stream-1')
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver.mock.calls[0]![0]).toMatchObject({ accountId: 'account-a', peer: { kind: 'direct', id: 'stream-1' },
      replyContext: false, externalMessageId: 'out-web', content: '[Agent: main]\nWeb 最终回答', finish: true })
    expect(deliver.mock.calls[0]![0].reasoning).toBeUndefined()
    expect(messageStore.getRunSnapshot).not.toHaveBeenCalled()
    expect(getEvents).not.toHaveBeenCalled()
    await worker.stop()
  })

  it('Web 发件在操作者撤权或原会话失效后关闭，不转投其他对端', async () => {
    const { worker, scan, deliver, messageStore } = runDeliveryFixture({ runId: 'web-run', operatorId: 'user-1', result: '新回答' })
    messageStore.webReplyTargets.mockReturnValue([])
    await scan()
    expect(deliver).not.toHaveBeenCalled()
    expect(messageStore.beginSending).not.toHaveBeenCalled()
    expect(messageStore.completeDeliveryAttempt).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'out-web', status: 'cancelled' }))
    await worker.stop()
  })

  it('预览只更新内存，正式回复从预览水位补齐已提交的思考摘要', async () => {
    const { worker, run, scan, deliver, getEvents, messageStore } = runDeliveryFixture()
    await scan()
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ kind: 'stream_update', finish: false, reasoning: '第一' })
    expect(deliver.mock.calls[0]?.[0].content).toContain('hello')
    expect(messageStore.beginSending).not.toHaveBeenCalled()
    run.status = 'completed'
    await scan()
    expect(getEvents).toHaveBeenLastCalledWith(run.id, 2, 100, 'main')
    expect(deliver.mock.calls[1]?.[0]).toMatchObject({ kind: 'terminal', finish: true, reasoning: '第一轮\n\n最后一轮' })
    await worker.stop()
  })

  it('断线时跳过补读，重连后无预览缓存也能从本 Run 恢复摘要', async () => {
    const { worker, run, scan, manager, deliver, getEvents } = runDeliveryFixture()
    run.status = 'completed'
    manager.resolveDeliveryAdapter.mockResolvedValueOnce(null)
    await scan()
    expect(getEvents).not.toHaveBeenCalled()
    await scan()
    expect(getEvents).toHaveBeenCalledWith(run.id, 0, 100, 'main')
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({ kind: 'terminal', reasoning: '第一轮\n\n最后一轮' })
    await worker.stop()
  })

  it('关闭思考展示时直接投递终态正文', async () => {
    const { worker, run, scan, manager, deliver, getEvents } = runDeliveryFixture()
    run.status = 'completed'
    manager.getReasoningDisplay.mockReturnValue('off')
    await scan()
    expect(getEvents).not.toHaveBeenCalled()
    expect(deliver.mock.calls[0]?.[0].content).toContain('最终答复')
    expect(deliver.mock.calls[0]?.[0].reasoning).toBeUndefined()
    await worker.stop()
  })

  it('摘要补读异常时上报诊断并保留终态正文', async () => {
    const { worker, run, scan, deliver, getEvents, onDiagnostic } = runDeliveryFixture()
    run.status = 'completed'
    getEvents.mockRejectedValueOnce(Object.assign(new Error('读取失败'), { code: 'STORAGE_READ_FAILED' }))
    await scan()
    expect(onDiagnostic).toHaveBeenCalledWith('STORAGE_READ_FAILED')
    expect(deliver.mock.calls[0]?.[0].content).toContain('最终答复')
    await worker.stop()
  })
})
