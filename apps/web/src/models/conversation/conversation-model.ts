import type { ModelRequestFinishedEventData, RunEvent, SessionInputSnapshot } from '@keiko/protocol/domain'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type { ConversationSnapshotInput, SessionCapabilities } from '@keiko/protocol/gateway'
import { getConversation, isGatewayAuthenticationError, subscribeSessionEvents } from '../gateway/api.js'
import { appStore } from '../workspace/app-store.js'
import { createRunEventBatcher } from './run-event-batcher.js'
import { createSessionModelStatisticsRefresh } from './session-model-statistics.js'

export const IDLE_CONVERSATION = {
  isLoading: false,
  isRefreshing: false,
  isLoadingHistory: false,
  isLoadingNewer: false,
  error: null as string | null,
  inputQueue: null as SessionInputSnapshot | null,
  inputQueueError: null as string | null,
}

/** 需以快照校准的边界事件；已知 Run 的 run.status_changed 已由本地 reducer 实时投影，不重复拉页。 */
const STRUCTURAL_OR_TERMINAL_EVENTS = new Set<RunEvent['type']>([
  'context.compacted',
  'question.requested',
  'question.resolved',
  'approval.requested',
  'approval.resolved',
  'approval.superseded',
  'run.access_policy_changed',
  'run.reopened',
  'run.completed',
  'run.failed',
  'run.cancelled',
])

export interface ConversationRefreshOptions {
  /** 仅拉取最近 2 轮增量快照；无重叠时自动回退至默认 20 轮全页拉取，保证不产生历史空洞。 */
  incremental?: boolean
  /** 用户主动刷新时一并校准独立统计；业务快照刷新不重复查询。 */
  refreshStatistics?: boolean
}

const INCREMENTAL_SNAPSHOT_LIMIT = 2
const DEFAULT_RETRY_BACKOFF_MS = [1000, 2000, 3000, 5000] as const

export interface ConversationModelOptions {
  /** 仅用于确定性测试覆盖首屏瞬态断连重试退避序列。 */
  retryBackoffMs?: readonly number[]
  /** 按指定 runId 锚定历史分页窗口，供自动化日志「查看本次执行」直达原轮次。 */
  anchorRunId?: string | null
}

/** 判断拉取对话快照的失败是否属于服务重启、更新切换或短暂断网导致的可自动重试瞬态错误。 */
function isTransientGatewayError(cause: unknown): boolean {
  if (!cause || isGatewayAuthenticationError(cause)) return false
  if (cause instanceof Error && cause.name === 'AbortError') return false
  const record = cause as { code?: unknown; status?: unknown }
  if (record.code === GATEWAY_ERROR_CODES.GATEWAY_NOT_READY || record.code === 'KEIKO_UPDATE_BUSY') return true
  if (typeof record.status === 'number') {
    return record.status === 502 || record.status === 503 || record.status === 504
  }
  return true
}

/**
 * 统一会话流模型：管理首屏快照、历史分页、Run 实时事件、待发送输入队列与会话元数据同步。
 * 复用控制面单条 WebSocket（channel: "session"），Run 终态不断流；切换会话时取消订阅并清空待处理帧。
 */
export function createConversationModel(
  selectedId: string,
  onCapabilities: (sessionId: string, capabilities: SessionCapabilities) => void,
  /** 认证失败回调；返回恢复结果 Promise 时由模型据此决定清除错误或回退到失效提示。 */
  onAuthError?: () => void | Promise<unknown>,
  modelOptions?: ConversationModelOptions,
) {
  let status = {
    ...IDLE_CONVERSATION,
    isLoading: appStore.getState().conversationSessionId !== selectedId,
  }
  const listeners = new Set<() => void>()
  const set = (patch: Partial<typeof status>) => {
    status = { ...status, ...patch }
    for (const listener of listeners) listener()
  }
  const setIsRefreshing = (isRefreshing: boolean) => set({ isRefreshing })
  const setIsLoadingHistory = (isLoadingHistory: boolean) => set({ isLoadingHistory })
  const setIsLoadingNewer = (isLoadingNewer: boolean) => set({ isLoadingNewer })
  const setError = (error: string | null) => set({ error })
  const requests = new AbortController()
  let disposed = false
  let pendingRefresh: Promise<void> | null = null
  let queuedRefreshMode: 'full' | 'incremental' | null = null
  let buffer: RunEvent[] | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0
  let scheduledRefreshMode: 'full' | 'incremental' | null = null
  let historyLoading = false
  let newerLoading = false
  let activeAnchorRunId: string | null = modelOptions?.anchorRunId ?? null
  let initialSnapshotApplied = false
  let reconnecting = false
  let statisticsReplayThrough: bigint | null = null
  let unsubscribeStream: (() => void) | null = null
  let observedQueueActiveRunId: string | null | undefined
  let observedQueueLatestRunId: string | null | undefined
  const retryBackoff = modelOptions?.retryBackoffMs?.length ? modelOptions.retryBackoffMs : DEFAULT_RETRY_BACKOFF_MS

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleTransientRetry = () => {
    if (!isCurrent() || retryTimer !== null || unsubscribeStream) return
    const delayMs = retryBackoff[Math.min(retryAttempt, retryBackoff.length - 1)] ?? 1000
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!isCurrent() || unsubscribeStream) return
      void refreshSnapshot({ incremental: false }).catch(() => undefined)
    }, delayMs)
  }

  const isCurrent = () => !disposed && appStore.getState().currentSessionId === selectedId
  const statistics = createSessionModelStatisticsRefresh(selectedId, requests.signal, isCurrent, onAuthError)
  const statisticsOption = (): Pick<ConversationSnapshotInput, 'includeStatistics'> =>
    initialSnapshotApplied && !statistics.usesSnapshotFallback() ? { includeStatistics: false } : {}

  const observeStatisticsEvent = (event: RunEvent & { recordId: string }) => {
    const finishedRun = event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled'
    if (!finishedRun && event.type !== 'model.request_finished' && event.type !== 'context.compacted') return
    // 重连校准已覆盖首帧水位内的样本；再重放这些终态不重复查询。
    if (reconnecting || (statisticsReplayThrough !== null && /^\d{1,19}$/.test(event.recordId) &&
        BigInt(event.recordId) <= statisticsReplayThrough)) return
    if (finishedRun) statistics.calibrate()
    else if (event.type === 'context.compacted') statistics.markChanged(true)
    else {
      const result = event.data as ModelRequestFinishedEventData
      statistics.markChanged(result?.errorCode === null && result.finishReason !== 'error' && result.finishReason !== 'aborted')
    }
  }

  const acceptInputSnapshot = (snapshot: SessionInputSnapshot): boolean => {
    if (disposed || snapshot.sessionId !== selectedId) return false
    if ((status.inputQueue?.revision ?? -1) > snapshot.revision) return false
    set({ inputQueue: snapshot, inputQueueError: null })
    return true
  }

  const batcher = createRunEventBatcher((events) => {
    if (!isCurrent()) return
    if (buffer) buffer.push(...events)
    appStore.getState().applyRunEvents(events)
  })

  const scheduleRefresh = (incremental = false) => {
    if (!isCurrent()) return
    const nextMode = incremental ? 'incremental' : 'full'
    scheduledRefreshMode = scheduledRefreshMode === 'full' ? 'full' : nextMode
    if (refreshTimer !== null) return
    refreshTimer = setTimeout(() => {
      const mode = scheduledRefreshMode ?? 'full'
      refreshTimer = null
      scheduledRefreshMode = null
      void refreshSnapshot({ incremental: mode === 'incremental' }).catch(() => undefined)
    }, 80)
  }

  const ensureStream = (afterId: string) => {
    if (unsubscribeStream || !isCurrent()) return
    unsubscribeStream = subscribeSessionEvents(selectedId, {
      afterId,
      onSnapshot: (snapshot) => {
        if (!isCurrent()) return
        if (reconnecting) {
          reconnecting = false
          statisticsReplayThrough = /^\d{1,19}$/.test(snapshot.latestRecordId) ? BigInt(snapshot.latestRecordId) : null
          statistics.calibrate(true)
        }
        set({ error: null, inputQueueError: null })
        onCapabilities(selectedId, snapshot.capabilities)
        appStore.getState().applySessionState(selectedId, {
          mode: snapshot.mode,
          currentTaskGroup: snapshot.currentTaskGroup,
        })
        if (snapshot.inputQueue) {
          acceptInputSnapshot(snapshot.inputQueue)
          observedQueueActiveRunId = snapshot.inputQueue.activeRunId
          observedQueueLatestRunId = snapshot.inputQueue.latestRunId
        }
        const currentActiveRunId = appStore.getState().activeRun?.id ?? null
        if (appStore.getState().conversationIsLatestPage && snapshot.activeRunId !== currentActiveRunId) {
          scheduleRefresh(false)
        }
      },
      onEvent: (event) => {
        if (!isCurrent()) return
        if (status.error) setError(null)
        const state = appStore.getState()
        const knownRun = state.conversationSessionId === selectedId &&
          state.conversationRuns.some((view) => view.run.id === event.runId)
        // 查看历史定位窗口时屏蔽非窗口内新轮次的尾部追加与自动刷新，避免跳回最新页。
        if (!state.conversationIsLatestPage && !knownRun) return
        batcher.push(event)
        observeStatisticsEvent(event)
        if ((!knownRun && event.type !== 'model.request_finished') || (state.conversationIsLatestPage && STRUCTURAL_OR_TERMINAL_EVENTS.has(event.type)) || (knownRun && STRUCTURAL_OR_TERMINAL_EVENTS.has(event.type))) {
          if (state.conversationIsLatestPage) scheduleRefresh(true)
        }
      },
      onInputs: (queue) => {
        if (!isCurrent()) return
        if (!acceptInputSnapshot(queue)) return
        const activeChanged = observedQueueActiveRunId !== queue.activeRunId &&
          (observedQueueActiveRunId !== undefined || queue.activeRunId !== null)
        const latestChanged = observedQueueLatestRunId !== undefined &&
          observedQueueLatestRunId !== queue.latestRunId
        observedQueueActiveRunId = queue.activeRunId
        observedQueueLatestRunId = queue.latestRunId
        const state = appStore.getState()
        const storeActiveId = state.conversationSessionId === selectedId ? (state.activeRun?.id ?? null) : null
        const missingLatest = Boolean(
          queue.latestRunId &&
          (state.conversationSessionId !== selectedId ||
            !state.conversationRuns.some((view) => view.run.id === queue.latestRunId)),
        )
        const activeMismatch = activeChanged && queue.activeRunId !== storeActiveId
        if (activeMismatch || (latestChanged && missingLatest)) {
          scheduleRefresh(true)
        }
      },
      onState: (patch) => {
        if (!isCurrent()) return
        onCapabilities(selectedId, patch.capabilities)
        appStore.getState().applySessionState(selectedId, {
          mode: patch.mode,
          currentTaskGroup: patch.currentTaskGroup,
        })
      },
      onDeleted: () => {
        if (disposed) return
        unsubscribeStream = null
        close()
        appStore.getState().removeSession(selectedId)
      },
      onDisconnected: (cause) => {
        if (!isCurrent()) return
        setError(`对话连接中断，正在重连：${cause?.message ?? '网络断开'}`)
      },
      onReconnected: () => {
        if (!isCurrent()) return
        reconnecting = true
        set({ error: null, inputQueueError: null })
        scheduleRefresh(false)
      },
      onAuthError: () => {
        if (!disposed) onAuthError?.()
      },
      onError: (cause) => {
        if (!isCurrent()) return
        setError(`会话事件流异常：${cause.message}`)
      },
    })
  }

  const refreshSnapshot = (options?: ConversationRefreshOptions): Promise<void> => {
    if (!isCurrent()) return Promise.resolve()
    const requestedMode: 'full' | 'incremental' = options?.incremental ? 'incremental' : 'full'
    if (pendingRefresh) {
      queuedRefreshMode = queuedRefreshMode === 'full' ? 'full' : requestedMode
      return pendingRefresh
    }
    let nextMode: 'full' | 'incremental' = requestedMode
    if (refreshTimer !== null) {
      if (scheduledRefreshMode === 'full') nextMode = 'full'
      clearTimeout(refreshTimer)
      refreshTimer = null
      scheduledRefreshMode = null
    }
    batcher.flush()
    buffer = []
    setIsRefreshing(true)
    pendingRefresh = (async () => {
      try {
        let mode: 'full' | 'incremental' | null = nextMode
        while (mode !== null && isCurrent()) {
          queuedRefreshMode = null
          buffer ??= []
          const stateBefore = appStore.getState()
          const hasExistingRuns = stateBefore.conversationSessionId === selectedId && stateBefore.conversationRuns.length > 0
          const anchorId = activeAnchorRunId
          const useIncremental = !anchorId && mode === 'incremental' && hasExistingRuns && stateBefore.conversationIsLatestPage
          const startedAt = performance.now()
          let snapshot = await getConversation(selectedId, {
            ...statisticsOption(),
            ...(anchorId ? { anchorRunId: anchorId } : {}),
            ...(useIncremental ? { limit: INCREMENTAL_SNAPSHOT_LIMIT } : {}),
          }, requests.signal)
          if (!isCurrent()) return
          // 增量页与当前已知 Run 无任何交集时（例如离线期间新增多轮），自动补拉完整一页避免历史空洞。
          if (useIncremental && snapshot.runs.length > 0) {
            const currentRuns = appStore.getState().conversationSessionId === selectedId
              ? appStore.getState().conversationRuns
              : []
            const knownIds = new Set(currentRuns.map((view) => view.run.id))
            const overlaps = snapshot.runs.some((view) => knownIds.has(view.run.id))
            if (!overlaps) {
              snapshot = await getConversation(selectedId, statisticsOption(), requests.signal)
              if (!isCurrent()) return
            }
          }
          batcher.flush()
          appStore.getState().applyConversationSnapshot(
            snapshot,
            buffer ?? [],
            anchorId ? 'replace' : false,
          )
          if (anchorId) activeAnchorRunId = null
          if (!initialSnapshotApplied) {
            initialSnapshotApplied = true
            statistics.seed(startedAt)
          }
          buffer = null
          onCapabilities(selectedId, snapshot.capabilities)
          if (snapshot.inputQueue) {
            acceptInputSnapshot(snapshot.inputQueue)
            observedQueueActiveRunId = snapshot.inputQueue.activeRunId
            observedQueueLatestRunId = snapshot.inputQueue.latestRunId
          }
          setError(null)
          retryAttempt = 0
          clearRetryTimer()
          ensureStream(snapshot.latestRecordId ?? '0')
          mode = queuedRefreshMode
        }
      } catch (cause) {
        if (!isCurrent()) return
        batcher.flush()
        if (buffer) appStore.getState().applyRunEvents(buffer)
        buffer = null
        if (isGatewayAuthenticationError(cause)) {
          clearRetryTimer()
          const recovery = onAuthError?.()
          if (recovery && typeof (recovery as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(recovery).then((outcome) => {
              if (!isCurrent()) return
              const status = outcome && typeof outcome === 'object' ? (outcome as { status?: unknown }).status : undefined
              if (status === 'recovered' || status === 'ignored') {
                setError(null)
                scheduleRefresh(false)
              } else {
                setError('登录凭据已失效，请重新登录。')
              }
            }, () => {
              if (isCurrent()) setError('登录凭据已失效，请重新登录。')
            })
          } else {
            setError('登录凭据已失效，请重新登录。')
          }
        } else if (!unsubscribeStream && isTransientGatewayError(cause)) {
          setError('服务正在重启或恢复会话，正在自动重连…')
          scheduleTransientRetry()
        } else {
          setError(`加载对话失败：${(cause as Error).message}`)
        }
        throw cause
      } finally {
        pendingRefresh = null
        queuedRefreshMode = null
        if (isCurrent()) set({ isRefreshing: false, isLoading: false })
      }
    })()
    return pendingRefresh
  }

  const loadOlder = async () => {
    const cursor = appStore.getState().conversationCursor
    if (!isCurrent() || historyLoading || !cursor) return
    historyLoading = true
    setIsLoadingHistory(true)
    try {
      const snapshot = await getConversation(selectedId, { ...statisticsOption(), before: cursor }, requests.signal)
      if (!isCurrent() || appStore.getState().conversationCursor !== cursor) return
      appStore.getState().applyConversationSnapshot(snapshot, [], 'prepend')
      setError(null)
    } catch (cause) {
      if (isCurrent()) setError(`加载历史失败：${(cause as Error).message}`)
      throw cause
    } finally {
      historyLoading = false
      if (isCurrent()) setIsLoadingHistory(false)
    }
  }

  const loadNewer = async () => {
    const prevCursor = appStore.getState().conversationPrevCursor
    if (!isCurrent() || newerLoading || !prevCursor) return
    newerLoading = true
    setIsLoadingNewer(true)
    try {
      const snapshot = await getConversation(selectedId, { ...statisticsOption(), after: prevCursor }, requests.signal)
      if (!isCurrent() || appStore.getState().conversationPrevCursor !== prevCursor) return
      appStore.getState().applyConversationSnapshot(snapshot, [], 'append')
      setError(null)
    } catch (cause) {
      if (isCurrent()) setError(`加载更新记录失败：${(cause as Error).message}`)
      throw cause
    } finally {
      newerLoading = false
      if (isCurrent()) setIsLoadingNewer(false)
    }
  }

  const jumpToLatest = async () => {
    activeAnchorRunId = null
    if (!isCurrent()) return
    const snapshot = await getConversation(selectedId, statisticsOption(), requests.signal)
    if (!isCurrent()) return
    appStore.getState().applyConversationSnapshot(snapshot, [], 'replace')
    setError(null)
  }

  function close() {
    if (disposed) return
    disposed = true
    requests.abort()
    statistics.close()
    unsubscribeStream?.()
    unsubscribeStream = null
    batcher.cancel()
    if (refreshTimer !== null) clearTimeout(refreshTimer)
    clearRetryTimer()
    listeners.clear()
  }

  void refreshSnapshot().catch(() => undefined)

  return {
    sessionId: selectedId,
    refresh: (options?: ConversationRefreshOptions) => {
      if (initialSnapshotApplied && options?.refreshStatistics) statistics.calibrate()
      return refreshSnapshot(options)
    },
    loadOlder,
    loadNewer,
    jumpToLatest,
    acceptInputSnapshot,
    getSnapshot: () => status,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    close,
  }
}
