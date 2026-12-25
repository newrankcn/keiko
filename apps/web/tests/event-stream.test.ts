import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionEventsSubscriptionOptions } from '@keiko/gateway-client'
import type { ConversationSnapshot, ConversationSnapshotResponse, SessionListItem, SessionModelStatisticsResponse } from '@keiko/protocol/gateway'

const getConversationMock = vi.fn()
const getStatisticsMock = vi.fn()
let capturedStream: { sessionId: string; options: SessionEventsSubscriptionOptions; unsub: ReturnType<typeof vi.fn> } | null = null
const subscribeSessionEventsMock = vi.fn((sessionId: string, options: SessionEventsSubscriptionOptions) => {
  const unsub = vi.fn()
  capturedStream = { sessionId, options, unsub }
  return unsub
})

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  getConversation: (...args: unknown[]) => getConversationMock(...args),
  getSessionModelStatistics: (...args: unknown[]) => getStatisticsMock(...args),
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

function makeStatistics(sessionId: string, contextTokens: number | null = null, modelCalls = contextTokens == null ? 0 : 1): SessionModelStatisticsResponse {
  return {
    sessionId,
    contextUsage: { contextTokens, measurement: contextTokens == null ? null : 'usage', modelCalls,
      inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null },
    performance: { averageFirstTokenMs: contextTokens == null ? null : 600, tokensPerSecond: contextTokens == null ? null : 45 },
  }
}

function withoutStatistics(snapshot: ConversationSnapshot, contextWindow = snapshot.contextUsage.contextWindow): ConversationSnapshotResponse {
  const { contextUsage, performance } = makeStatistics(snapshot.sessionId)
  return { ...snapshot, contextUsage: { ...contextUsage, contextWindow }, performance, statisticsIncluded: false }
}

function makeSnapshot(sessionId: string, latestRecordId = '42'): ConversationSnapshot {
  const { contextUsage, performance } = makeStatistics(sessionId)
  return {
    sessionId,
    mode: 'normal',
    latestRecordId,
    activeRunId: 'run-1',
    nextCursor: null,
    capabilities: { canStartRun: true },
    contextUsage: { ...contextUsage, contextWindow: null },
    performance,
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

async function openStatisticsConversation(snapshot: ConversationSnapshot, onAuthError?: () => void) {
  vi.useFakeTimers()
  appStore.getState().setSessions([makeSession(snapshot.sessionId, createdAt)])
  appStore.getState().selectSession(snapshot.sessionId)
  getConversationMock.mockResolvedValueOnce(snapshot).mockResolvedValue(withoutStatistics(snapshot))
  const model = createConversationModel(snapshot.sessionId, vi.fn(), onAuthError)
  await vi.advanceTimersByTimeAsync(0)
  expect(capturedStream?.sessionId).toBe(snapshot.sessionId)
  return model
}

function finishModel(seq: number, errorCode: string | null = null, outputTokens: number | null = 150) {
  capturedStream!.options.onEvent({
    recordId: String(41 + seq), runId: 'run-1', seq, type: 'model.request_finished', timestamp: createdAt,
    data: { modelAttemptId: `attempt-${seq}`, turn: seq - 1, finishReason: errorCode ? 'error' : 'toolUse', errorCode,
      requestDurationMs: 1500, firstTokenMs: 1000, generationDurationMs: 500, outputTokens },
  })
}

function finishRun(seq: number) {
  capturedStream!.options.onEvent({
    recordId: String(41 + seq), runId: 'run-1', seq, type: 'run.completed', timestamp: createdAt, data: { result: '完成' },
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  getConversationMock.mockReset()
  getStatisticsMock.mockReset()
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
    expect(getConversationMock).toHaveBeenLastCalledWith('sess-inc', { limit: 2, includeStatistics: false }, expect.any(AbortSignal))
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
    expect(getConversationMock).toHaveBeenNthCalledWith(3, 'sess-inc', { limit: 2, includeStatistics: false }, expect.any(AbortSignal))
    expect(getConversationMock).toHaveBeenNthCalledWith(4, 'sess-inc', { includeStatistics: false }, expect.any(AbortSignal))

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
      const switched = withoutStatistics(previous, 2_000)
      getConversationMock.mockResolvedValueOnce(switched)
      await model.refresh({ incremental: true })
      expect(getConversationMock).toHaveBeenLastCalledWith(session.id, { limit: 2, includeStatistics: false }, expect.any(AbortSignal))
      expect(appStore.getState().contextUsage).toEqual({ ...previous.contextUsage, contextWindow: 2_000 })
      expect(appStore.getState().performance).toEqual(previous.performance)

      // 以新模型继续原 Run，已有统计时先合并；终态不等满 30 秒，且只聚合一次。
      getConversationMock.mockResolvedValueOnce({ ...switched, latestRecordId: '43', activeRunId: run.run.id,
        runs: [{ ...run, lastEventSeq: 2 }], inputQueue: { ...active.inputQueue, revision: 2 } })
      await model.refresh({ incremental: true })
      finishModel(3)
      await vi.advanceTimersByTimeAsync(100)
      expect(getConversationMock).toHaveBeenCalledTimes(3)
      expect(getStatisticsMock).not.toHaveBeenCalled()

      const finished = makeStatistics(session.id, 850, 2)
      getStatisticsMock.mockResolvedValueOnce(finished)
      getConversationMock.mockResolvedValueOnce({ ...switched, latestRecordId: '45', runs: [{ ...settled, lastEventSeq: 4 }],
        inputQueue: { ...switched.inputQueue, revision: 3 } })
      finishRun(4)
      await vi.advanceTimersByTimeAsync(100)
      expect(getConversationMock).toHaveBeenCalledTimes(4)
      expect(getConversationMock).toHaveBeenLastCalledWith(session.id, { limit: 2, includeStatistics: false }, expect.any(AbortSignal))
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(appStore.getState().contextUsage).toEqual({ ...finished.contextUsage, contextWindow: 2_000 })
      expect(appStore.getState().performance).toEqual(finished.performance)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
    } finally {
      model.close()
    }
  })

  it('首次成功模型请求立即出数，后续 5／10／20 秒的完成事件在 30 秒合并一次，不重读对话', async () => {
    const sessionId = 'sess-stats-first'
    const model = await openStatisticsConversation(makeSnapshot(sessionId))
    try {
      const first = makeStatistics(sessionId, 600)
      const merged = makeStatistics(sessionId, 2_400, 5)
      getStatisticsMock.mockResolvedValueOnce(first).mockResolvedValueOnce(merged)
      expect(getStatisticsMock).not.toHaveBeenCalled()
      finishModel(2, 'MODEL_ERROR')
      expect(getStatisticsMock).not.toHaveBeenCalled()
      finishModel(3)
      expect(getStatisticsMock).toHaveBeenCalledExactlyOnceWith(sessionId, expect.any(AbortSignal))
      await vi.advanceTimersByTimeAsync(0)
      expect(appStore.getState().performance).toEqual(first.performance)
      expect(appStore.getState().contextUsage?.contextTokens).toBe(600)
      expect(appStore.getState().activeRun?.status).toBe('running')

      for (const [delay, seq] of [[5_000, 4], [5_000, 5], [10_000, 6]] as const) {
        await vi.advanceTimersByTimeAsync(delay)
        finishModel(seq)
      }
      await vi.advanceTimersByTimeAsync(9_999)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(getStatisticsMock).toHaveBeenCalledTimes(2)
      expect(appStore.getState().contextUsage?.contextTokens).toBe(2_400)
      capturedStream!.options.onEvent({
        recordId: '48', runId: 'run-1', seq: 7, type: 'model.request_started', timestamp: createdAt,
        data: { modelAttemptId: 'attempt-7', turn: 7 },
      })
      capturedStream!.options.onEvent({
        recordId: '49', runId: 'run-1', seq: 8, type: 'tool.finished', timestamp: createdAt,
        data: { toolCallId: 'tool-1', status: 'succeeded' },
      })
      await vi.advanceTimersByTimeAsync(90_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(2)
      expect(getConversationMock).toHaveBeenCalledTimes(1)
    } finally { model.close() }
  })

  it('模拟约 18 分钟的长 Run：84 次模型请求只触发 37 次轻量查询（含终态）', async () => {
    const sessionId = 'sess-stats-long-run'
    const model = await openStatisticsConversation(makeSnapshot(sessionId))
    try {
      let completed = 0
      getStatisticsMock.mockImplementation(async () => makeStatistics(sessionId, completed * 100, completed))
      for (let i = 1; i <= 84; i += 1) {
        if (i > 1) await vi.advanceTimersByTimeAsync(13_000)
        completed = i
        finishModel(i + 1)
        if (i === 1) {
          await vi.advanceTimersByTimeAsync(0)
          expect(appStore.getState().contextUsage?.modelCalls).toBe(1)
          expect(appStore.getState().activeRun?.status).toBe('running')
        }
      }
      expect(getConversationMock).toHaveBeenCalledTimes(1)
      expect(getStatisticsMock).toHaveBeenCalledTimes(36)
      finishRun(86)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(getConversationMock).toHaveBeenCalledTimes(2)
      expect(getStatisticsMock).toHaveBeenCalledTimes(37)
      expect(appStore.getState().contextUsage?.modelCalls).toBe(84)
    } finally { model.close() }
  })

  it('成功压缩也能首次快读，保留已有的对话校准但不重复聚合', async () => {
    const sessionId = 'sess-stats-compaction'
    const model = await openStatisticsConversation(makeSnapshot(sessionId))
    try {
      const empty = makeStatistics(sessionId)
      getStatisticsMock.mockResolvedValueOnce({ ...empty,
        contextUsage: { ...empty.contextUsage, contextTokens: 400, measurement: 'estimate', modelCalls: 1 } })
      capturedStream!.options.onEvent({
        recordId: '43', runId: 'run-1', seq: 2, type: 'context.compacted', timestamp: createdAt,
        data: { modelAttemptId: 'compact-1', summary: '', throughRecordId: '1', estimatedTokensBefore: 900, estimatedTokensAfter: 400 },
      })
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(100)
      expect(getConversationMock).toHaveBeenLastCalledWith(sessionId, { limit: 2, includeStatistics: false }, expect.any(AbortSignal))
      expect(appStore.getState().contextUsage).toMatchObject({ contextTokens: 400, measurement: 'estimate' })
      expect(appStore.getState().performance).toEqual(empty.performance)
    } finally { model.close() }
  })

  it('首读失败有限退避，空响应不重开快读，缺用量时单独展示首段耗时', async () => {
    const sessionId = 'sess-stats-empty'
    const model = await openStatisticsConversation(makeSnapshot(sessionId))
    try {
      const busy = Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY', status: 503 })
      const empty = makeStatistics(sessionId)
      getStatisticsMock.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
        .mockResolvedValueOnce(empty)
        .mockResolvedValueOnce({ ...makeStatistics(sessionId, null, 1), performance: { averageFirstTokenMs: 600, tokensPerSecond: null } })
      finishModel(2)
      await vi.advanceTimersByTimeAsync(0)
      for (const [index, delay] of [1000, 2000, 4000].entries()) {
        finishModel(index + 3)
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(getStatisticsMock).toHaveBeenCalledTimes(index + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(getStatisticsMock).toHaveBeenCalledTimes(index + 2)
      }
      expect(appStore.getState().performance).toEqual(empty.performance)
      finishModel(6, null, null)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(getStatisticsMock).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(1)
      expect(getStatisticsMock).toHaveBeenCalledTimes(5)
      expect(appStore.getState().performance).toEqual({ averageFirstTokenMs: 600, tokensPerSecond: null })
      expect(appStore.getState().contextUsage?.contextTokens).toBeNull()
      expect(getConversationMock).toHaveBeenCalledTimes(1)
    } finally { model.close() }
  })

  it('请求在途时合并事件，补读不被后到的快照或历史翻页覆盖', async () => {
    const sessionId = 'sess-stats-in-flight'
    const snapshot = makeSnapshot(sessionId)
    const initial = { ...snapshot, nextCursor: 'older', contextUsage: { ...snapshot.contextUsage, contextWindow: 1000 } }
    const model = await openStatisticsConversation(initial)
    try {
      const first = Promise.withResolvers<SessionModelStatisticsResponse>()
      const latest = makeStatistics(sessionId, 800, 2)
      getStatisticsMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(latest)
      const lateSnapshot = Promise.withResolvers<ConversationSnapshotResponse>()
      getConversationMock.mockReturnValueOnce(lateSnapshot.promise)
      const refresh = model.refresh({ incremental: true })
      finishModel(2)
      await vi.advanceTimersByTimeAsync(5_000)
      finishModel(3)
      await vi.advanceTimersByTimeAsync(25_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      first.resolve(makeStatistics(sessionId, 600))
      await vi.advanceTimersByTimeAsync(0)
      expect(getStatisticsMock).toHaveBeenCalledTimes(2)
      expect(appStore.getState().contextUsage).toEqual({ ...latest.contextUsage, contextWindow: 1000 })

      lateSnapshot.resolve(withoutStatistics(initial, 2_000))
      await refresh
      expect(appStore.getState().contextUsage).toEqual({ ...latest.contextUsage, contextWindow: 2_000 })
      getConversationMock.mockResolvedValueOnce({ ...initial, nextCursor: null,
        contextUsage: { ...initial.contextUsage, contextTokens: 10 }, performance: { averageFirstTokenMs: 50, tokensPerSecond: 2 } })
      await model.loadOlder()
      expect(getConversationMock).toHaveBeenLastCalledWith(sessionId, { before: 'older', includeStatistics: false }, expect.any(AbortSignal))
      expect(appStore.getState().contextUsage).toEqual({ ...latest.contextUsage, contextWindow: 2_000 })
      expect(appStore.getState().performance).toEqual(latest.performance)
    } finally { model.close() }
  })

  it.each([false, true])('终态不并发统计；在途期间是否有新样本：%s', async (changed) => {
    const sessionId = 'sess-stats-terminal'
    const model = await openStatisticsConversation(makeSnapshot(sessionId))
    try {
      const first = Promise.withResolvers<SessionModelStatisticsResponse>()
      getStatisticsMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(makeStatistics(sessionId, 800, 2))
      finishModel(2)
      if (changed) finishModel(3)
      finishRun(changed ? 4 : 3)
      await vi.advanceTimersByTimeAsync(100)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      first.resolve(makeStatistics(sessionId, 600))
      await vi.advanceTimersByTimeAsync(0)
      expect(getStatisticsMock).toHaveBeenCalledTimes(changed ? 2 : 1)
      expect(appStore.getState().contextUsage?.contextTokens).toBe(changed ? 800 : 600)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(changed ? 2 : 1)
    } finally { model.close() }
  })

  it('有旧值时保留数据并按 30 秒最多补试一次，手动刷新可真实清空', async () => {
    const sessionId = 'sess-stats-busy'
    const snapshot = makeSnapshot(sessionId)
    const previous = makeStatistics(sessionId, 600)
    const model = await openStatisticsConversation({ ...snapshot, ...previous,
      contextUsage: { ...previous.contextUsage, contextWindow: 2000 } })
    try {
      const busy = Object.assign(new Error('TELEMETRY_BUSY'), { code: 'TELEMETRY_BUSY', status: 503 })
      getStatisticsMock.mockRejectedValue(busy)
      finishModel(2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      finishModel(3)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(getStatisticsMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(2)
      expect(appStore.getState().contextUsage?.contextTokens).toBe(600)
      expect(appStore.getState().performance).toEqual(previous.performance)
      expect(model.getSnapshot().error).toBeNull()

      const empty = makeStatistics(sessionId)
      getStatisticsMock.mockResolvedValueOnce(empty)
      await model.refresh({ refreshStatistics: true })
      await vi.advanceTimersByTimeAsync(100)
      expect(getStatisticsMock).toHaveBeenCalledTimes(3)
      expect(appStore.getState().contextUsage).toEqual({ ...empty.contextUsage, contextWindow: 2000 })
      expect(appStore.getState().performance).toEqual(empty.performance)
    } finally { model.close() }
  })

  it('旧网关仅探测一次，之后在原有对话快照中读取统计', async () => {
    const sessionId = 'sess-stats-legacy'
    const snapshot = makeSnapshot(sessionId)
    const model = await openStatisticsConversation(snapshot)
    try {
      getStatisticsMock.mockRejectedValueOnce(Object.assign(new Error('ROUTE_NOT_FOUND'), { code: 'ROUTE_NOT_FOUND', status: 404 }))
      finishModel(2)
      await vi.advanceTimersByTimeAsync(0)
      finishModel(3)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(getConversationMock).toHaveBeenCalledTimes(1)

      const previous = makeStatistics(sessionId, 750, 2)
      getConversationMock.mockResolvedValueOnce({ ...snapshot, ...previous,
        contextUsage: { ...previous.contextUsage, contextWindow: 2000 } })
      finishRun(4)
      await vi.advanceTimersByTimeAsync(100)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(getConversationMock).toHaveBeenLastCalledWith(sessionId, { limit: 2 }, expect.any(AbortSignal))
      expect(appStore.getState().contextUsage?.contextTokens).toBe(750)
      expect(appStore.getState().performance).toEqual(previous.performance)
    } finally { model.close() }
  })

  it('重连用会话首帧水位只校准一次，重放完成事件不重复读统计', async () => {
    const sessionId = 'sess-stats-reconnect'
    const snapshot = makeSnapshot(sessionId)
    const model = await openStatisticsConversation(snapshot)
    try {
      const statistics = makeStatistics(sessionId, 1200, 2)
      getStatisticsMock.mockResolvedValueOnce(statistics)
      capturedStream!.options.onReconnected?.()
      capturedStream!.options.onSnapshot?.({ sessionId, latestRecordId: '46', activeRunId: 'run-1', mode: 'normal',
        capabilities: snapshot.capabilities, currentTaskGroup: null })
      finishModel(2)
      finishModel(3)
      finishRun(4)
      finishRun(5)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(appStore.getState().contextUsage?.contextTokens).toBe(1200)
    } finally { model.close() }
  })

  it.each(['切换', '删除'])('%s会话中止在途请求，迟到结果不写入新会话', async (action) => {
    const model = await openStatisticsConversation(makeSnapshot('sess-stats-leaving'))
    try {
      const other = makeSession('sess-stats-other', createdAt)
      appStore.getState().upsertSessionInStore(other)
      const read = Promise.withResolvers<SessionModelStatisticsResponse>()
      getStatisticsMock.mockReturnValueOnce(read.promise)
      finishModel(2)
      finishModel(3)
      const signal = getStatisticsMock.mock.calls[0]![1] as AbortSignal
      if (action === '删除') capturedStream!.options.onDeleted?.(model.sessionId)
      else { appStore.getState().selectSession(other.id); model.close() }
      expect(signal.aborted).toBe(true)
      expect(appStore.getState().currentSessionId).toBe(other.id)
      read.resolve(makeStatistics(model.sessionId, 600))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(appStore.getState().contextUsage).toBeNull()
      expect(appStore.getState().performance).toBeNull()
    } finally { model.close() }
  })

  it('统计查询鉴权失败通知上层恢复，但不显示对话加载错误或进入退避', async () => {
    const onAuthError = vi.fn()
    const model = await openStatisticsConversation(makeSnapshot('sess-stats-auth'), onAuthError)
    try {
      getStatisticsMock.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }))
      finishModel(2)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(onAuthError).toHaveBeenCalledTimes(1)
      expect(getStatisticsMock).toHaveBeenCalledTimes(1)
      expect(model.getSnapshot().error).toBeNull()
    } finally { model.close() }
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
