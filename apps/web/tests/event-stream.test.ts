import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionEventsSubscriptionOptions } from '@keiko/gateway-client'
import type { ConversationSnapshot, SessionListItem } from '@keiko/protocol/gateway'

const getConversationMock = vi.fn()
let capturedStream: { sessionId: string; options: SessionEventsSubscriptionOptions; unsub: ReturnType<typeof vi.fn> } | null = null
const subscribeSessionEventsMock = vi.fn((sessionId: string, options: SessionEventsSubscriptionOptions) => {
  const unsub = vi.fn()
  capturedStream = { sessionId, options, unsub }
  return unsub
})

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  getConversation: (...args: unknown[]) => getConversationMock(...args),
  isGatewayAuthenticationError: (error: unknown) => Boolean((error as { status?: number } | null)?.status === 401),
  subscribeSessionEvents: (sessionId: string, options: SessionEventsSubscriptionOptions) =>
    subscribeSessionEventsMock(sessionId, options),
}))

import { createConversationModel } from '../src/models/conversation/conversation-model.js'
import { appStore } from '../src/models/workspace/app-store.js'

const createdAt = '2026-01-01T00:00:00.000Z'
const sessionKey = 'agent:main:keiko:desktop:local:route-1'

function makeSession(id: string, time: string, title: string | null = null): SessionListItem {
  return {
    id,
    sessionKey,
    agentId: 'main',
    projectId: null,
    workDirectory: null,
    modelId: null,
    thinkingLevel: null,
    title,
    mode: 'normal',
    createdAt: time,
    status: 'active',
    permissionMode: null,
    revision: '1',
    activeRunStatus: null,
    capabilities: { canStartRun: true },
  }
}

function makeSnapshot(sessionId: string, latestRecordId = '42'): ConversationSnapshot {
  return {
    sessionId,
    mode: 'normal',
    latestRecordId,
    activeRunId: 'run-1',
    nextCursor: null,
    capabilities: { canStartRun: true },
    contextUsage: {
      contextTokens: null, contextWindow: null, measurement: null,
      inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0,
    },
    performance: { averageFirstTokenMs: null, tokensPerSecond: null },
    inputQueue: { sessionId, revision: 1, pausedReason: null, activeRunId: 'run-1', inputs: [] },
    currentTaskGroup: null,
    runs: [{
      run: {
        id: 'run-1', sessionId, agentId: 'main', input: 'hi', status: 'running', modelTurns: 0,
        execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } },
        createdAt, updatedAt: createdAt, result: null, errorReason: null,
      },
      origin: { kind: 'local' },
      messages: [],
      blocks: [],
      tools: [],
      pendingApproval: null,
      questions: [],
      pendingQuestion: null,
      compactionAttemptId: null,
      lastEventSeq: 1,
    }],
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  capturedStream = null
  appStore.setState({ sessions: [], currentSessionId: null, isDraftSession: true })
  appStore.getState().resetRunState()
})

describe('Web 控制面统一会话流模型与概览增量更新', () => {
  it('首屏拉取后按 latestRecordId 建立单条 session 订阅，统一消费 Run 事件、输入队列与会话状态', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16))
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id))
    const sess = makeSession('sess-1', createdAt, '测试')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession('sess-1')
    getConversationMock.mockResolvedValue(makeSnapshot('sess-1', '42'))

    const onCapabilities = vi.fn()
    const model = createConversationModel('sess-1', onCapabilities)
    await vi.waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalledTimes(1))

    expect(capturedStream?.sessionId).toBe('sess-1')
    expect(capturedStream?.options.afterId).toBe('42')
    expect(model.getSnapshot().inputQueue?.revision).toBe(1)

    // 推送 Run 流式增量与队列更新，按 revision 单调更新并拒绝旧版本
    capturedStream!.options.onEvent({
      recordId: '43',
      runId: 'run-1',
      seq: 2,
      type: 'model.text_delta',
      timestamp: createdAt,
      data: { delta: 'Hello' },
    })
    await vi.advanceTimersByTimeAsync(20)
    expect(appStore.getState().conversationRuns[0]?.blocks[0]).toMatchObject({ type: 'text', text: 'Hello' })

    capturedStream!.options.onInputs?.({
      sessionId: 'sess-1', revision: 3, pausedReason: null, activeRunId: 'run-1',
      inputs: [{ id: '99', revision: 1, state: 'queued', delivery: 'queue', input: 'next', references: [], attachments: [], errorCode: null }],
    })
    expect(model.getSnapshot().inputQueue?.revision).toBe(3)
    // 迟到的旧 revision 快照被丢弃
    capturedStream!.options.onInputs?.({
      sessionId: 'sess-1', revision: 2, pausedReason: null, activeRunId: 'run-1', inputs: [],
    })
    expect(model.getSnapshot().inputQueue?.revision).toBe(3)

    // 推送 session.state 更新模式
    capturedStream!.options.onState?.({
      sessionId: 'sess-1',
      mode: 'plan',
      capabilities: { canStartRun: true },
      currentTaskGroup: null,
    })
    expect(appStore.getState().sessions[0]?.mode).toBe('plan')

    // 关闭模型立即取消订阅，迟到帧不再生效
    const stream = capturedStream!
    model.close()
    expect(stream.unsub).toHaveBeenCalledTimes(1)
    stream.options.onInputs?.({
      sessionId: 'sess-1', revision: 10, pausedReason: null, activeRunId: 'run-1', inputs: [],
    })
    expect(model.getSnapshot().inputQueue?.revision).toBe(3)
  })

  it('upsertSessionInStore 保持与服务端一致的创建时间倒序并原地更新既有条目', () => {
    const older = makeSession('s1', '2026-01-01T00:00:00.000Z', '旧')
    const newer = makeSession('s2', '2026-01-02T00:00:00.000Z', '新')
    const middle = makeSession('s3', '2026-01-01T12:00:00.000Z', '中')

    appStore.getState().setSessions([newer, older])
    appStore.getState().upsertSessionInStore(middle)
    expect(appStore.getState().sessions.map((s) => s.id)).toEqual(['s2', 's3', 's1'])

    appStore.getState().upsertSessionInStore({ ...older, title: '旧-已改名' })
    expect(appStore.getState().sessions.find((s) => s.id === 's1')?.title).toBe('旧-已改名')
  })

  it('run.status_changed 不触发多余快照拉取；增量刷新按 limit=2 请求并在无重叠时自动回退全量页', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 16))
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id))
    const sess = makeSession('sess-inc', createdAt, '增量测试')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession('sess-inc')
    getConversationMock.mockResolvedValueOnce(makeSnapshot('sess-inc', '42'))

    const model = createConversationModel('sess-inc', vi.fn())
    await vi.waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalledTimes(1))
    expect(getConversationMock).toHaveBeenCalledTimes(1)

    // 推送 run.status_changed 不应触发额外 getConversation
    capturedStream!.options.onEvent({
      recordId: '43',
      runId: 'run-1',
      seq: 2,
      type: 'run.status_changed',
      timestamp: createdAt,
      data: { fromStatus: 'pending', toStatus: 'running' },
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(getConversationMock).toHaveBeenCalledTimes(1)

    // 增量刷新返回与现有 [run-1] 重叠的窗口（含 run-1 与 run-2）：仅发起一次 limit=2 请求，不回退全量
    const overlapSnapshot = makeSnapshot('sess-inc', '50')
    overlapSnapshot.runs = [
      overlapSnapshot.runs[0]!,
      {
        ...overlapSnapshot.runs[0]!,
        run: { ...overlapSnapshot.runs[0]!.run, id: 'run-2', createdAt: '2026-01-01T00:01:00.000Z', updatedAt: '2026-01-01T00:01:00.000Z' },
      },
    ]
    getConversationMock.mockResolvedValueOnce(overlapSnapshot)
    await model.refresh({ incremental: true })
    expect(getConversationMock).toHaveBeenCalledTimes(2)
    expect(getConversationMock).toHaveBeenLastCalledWith('sess-inc', { limit: 2 }, expect.any(AbortSignal))
    expect(appStore.getState().conversationRuns.map((item) => item.run.id)).toEqual(['run-1', 'run-2'])

    // 若增量刷新返回的 2 条 Run 与本地现有 [run-1, run-2] 完全无重叠，必须自动回退全量拉取防止断档
    const disjointSnapshot = makeSnapshot('sess-inc', '80')
    disjointSnapshot.runs = [
      {
        ...disjointSnapshot.runs[0]!,
        run: { ...disjointSnapshot.runs[0]!.run, id: 'run-9', createdAt: '2026-01-01T00:09:00.000Z', updatedAt: '2026-01-01T00:09:00.000Z' },
      },
      {
        ...disjointSnapshot.runs[0]!,
        run: { ...disjointSnapshot.runs[0]!.run, id: 'run-10', createdAt: '2026-01-01T00:10:00.000Z', updatedAt: '2026-01-01T00:10:00.000Z' },
      },
    ]
    const fullFallbackSnapshot = makeSnapshot('sess-inc', '80')
    getConversationMock.mockResolvedValueOnce(disjointSnapshot).mockResolvedValueOnce(fullFallbackSnapshot)
    await model.refresh({ incremental: true })
    expect(getConversationMock).toHaveBeenCalledTimes(4)
    expect(getConversationMock).toHaveBeenNthCalledWith(3, 'sess-inc', { limit: 2 }, expect.any(AbortSignal))
    expect(getConversationMock).toHaveBeenNthCalledWith(4, 'sess-inc', {}, expect.any(AbortSignal))

    model.close()
  })

  it('切换模型后增量刷新窗口并保留会话统计，后续 Run 结束时刷新用量和性能', async () => {
    vi.useFakeTimers()
    const session = { ...makeSession('sess-stats', createdAt), modelId: 'provider/model-a' }
    appStore.getState().setSessions([session])
    appStore.getState().selectSession(session.id)
    const active = makeSnapshot(session.id)
    const run = active.runs[0]!
    const settled = { ...run, run: { ...run.run, status: 'completed' as const } }
    const previous: ConversationSnapshot = {
      ...active, activeRunId: null, runs: [settled],
      inputQueue: { ...active.inputQueue, activeRunId: null },
      contextUsage: { ...active.contextUsage, contextWindow: 1_000, contextTokens: 600,
        measurement: 'usage', cacheWriteTokens: 0, modelCalls: 1 },
      performance: { averageFirstTokenMs: 800, tokensPerSecond: 50 },
    }
    getConversationMock.mockResolvedValueOnce(previous)

    const model = createConversationModel(session.id, vi.fn())
    try {
      await vi.waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalledTimes(1))
      appStore.getState().updateSessionInStore({ ...session, modelId: 'provider/model-b', revision: '2' })
      const switched = { ...previous, contextUsage: { ...previous.contextUsage, contextWindow: 2_000 } }
      getConversationMock.mockResolvedValueOnce(switched)
      await model.refresh({ incremental: true })
      expect(getConversationMock).toHaveBeenLastCalledWith(session.id, { limit: 2 }, expect.any(AbortSignal))
      expect(appStore.getState().contextUsage).toEqual(switched.contextUsage)
      expect(appStore.getState().performance).toEqual(previous.performance)

      // 以新模型继续原 Run，调用结束仍不为每一条模型请求拉取快照。
      getConversationMock.mockResolvedValueOnce({ ...switched, latestRecordId: '43', activeRunId: run.run.id,
        runs: [{ ...run, lastEventSeq: 2 }], inputQueue: { ...active.inputQueue, revision: 2 } })
      await model.refresh({ incremental: true })
      capturedStream!.options.onEvent({
        recordId: '44', runId: run.run.id, seq: 3, type: 'model.request_finished', timestamp: createdAt,
        data: { modelAttemptId: 'attempt-1', turn: 2, finishReason: 'stop', errorCode: null,
          requestDurationMs: 1_500, firstTokenMs: 1_000, generationDurationMs: 500, outputTokens: 150 },
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(getConversationMock).toHaveBeenCalledTimes(3)

      const finished: ConversationSnapshot = {
        ...switched, latestRecordId: '45', runs: [{ ...settled, lastEventSeq: 4 }],
        inputQueue: { ...switched.inputQueue, revision: 3 },
        contextUsage: { ...switched.contextUsage, contextTokens: 850, modelCalls: 2 },
        performance: { averageFirstTokenMs: 900, tokensPerSecond: 80 },
      }
      getConversationMock.mockResolvedValueOnce(finished)
      capturedStream!.options.onEvent({
        recordId: '45', runId: run.run.id, seq: 4, type: 'run.completed', timestamp: createdAt, data: { result: '完成' },
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(getConversationMock).toHaveBeenCalledTimes(4)
      expect(appStore.getState().contextUsage).toEqual(finished.contextUsage)
      expect(appStore.getState().performance).toEqual(finished.performance)
    } finally {
      model.close()
    }
  })

  it('首屏拉取遇到 503 GATEWAY_NOT_READY 或网络错误时自动退避重试，并在恢复后建立事件订阅', async () => {
    vi.useFakeTimers()
    const sess = makeSession('sess-retry', createdAt, '重启恢复测试')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession('sess-retry')

    const notReadyError = Object.assign(new Error('Gateway is starting'), {
      status: 503,
      code: 'GATEWAY_NOT_READY',
    })
    getConversationMock
      .mockRejectedValueOnce(notReadyError)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(makeSnapshot('sess-retry', '77'))

    const model = createConversationModel('sess-retry', vi.fn(), undefined, { retryBackoffMs: [50, 100] })
    await vi.waitFor(() => expect(getConversationMock).toHaveBeenCalledTimes(1))
    expect(model.getSnapshot().error).toBe('服务正在重启或恢复会话，正在自动重连…')
    expect(subscribeSessionEventsMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(50)
    await vi.waitFor(() => expect(getConversationMock).toHaveBeenCalledTimes(2))
    expect(model.getSnapshot().error).toBe('服务正在重启或恢复会话，正在自动重连…')

    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(subscribeSessionEventsMock).toHaveBeenCalledTimes(1))
    expect(model.getSnapshot().error).toBeNull()
    expect(capturedStream?.options.afterId).toBe('77')

    model.close()
  })

  it('首屏拉取遇到 401 认证失效时不进入瞬态重试循环，直接通知上层重新登录', async () => {
    vi.useFakeTimers()
    const sess = makeSession('sess-auth', createdAt, '鉴权失败测试')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession('sess-auth')

    const authError = Object.assign(new Error('Unauthorized'), { status: 401 })
    getConversationMock.mockRejectedValue(authError)
    const onAuthError = vi.fn()

    const model = createConversationModel('sess-auth', vi.fn(), onAuthError, { retryBackoffMs: [20, 40] })
    await vi.waitFor(() => expect(onAuthError).toHaveBeenCalledTimes(1))
    expect(model.getSnapshot().error).toBe('登录凭据已失效，请重新登录。')

    await vi.advanceTimersByTimeAsync(200)
    expect(getConversationMock).toHaveBeenCalledTimes(1)
    expect(subscribeSessionEventsMock).not.toHaveBeenCalled()

    model.close()
  })
})
