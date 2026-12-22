import type { RunEvent, SessionInputSnapshot } from '@keiko/protocol/domain'
import type { ConversationSnapshot, SessionCapabilities } from '@keiko/protocol/gateway'
import { getConversation, subscribeSessionEvents } from '../gateway/api.js'
import { appStore } from '../workspace/app-store.js'
import { createRunEventBatcher } from './run-event-batcher.js'

export const IDLE_CONVERSATION = {
  isLoading: false,
  isRefreshing: false,
  isLoadingHistory: false,
  error: null as string | null,
  inputQueue: null as SessionInputSnapshot | null,
  inputQueueError: null as string | null,
}

const STRUCTURAL_OR_TERMINAL_EVENTS = new Set<RunEvent['type']>([
  'context.compacted',
  'question.requested',
  'question.resolved',
  'approval.requested',
  'approval.resolved',
  'approval.superseded',
  'run.access_policy_changed',
  'run.status_changed',
  'run.reopened',
  'run.completed',
  'run.failed',
  'run.cancelled',
])

/**
 * 统一会话流模型：管理首屏快照、历史分页、Run 实时事件、待发送输入队列与会话元数据同步。
 * 复用控制面单条 WebSocket（channel: "session"），Run 终态不断流；切换会话时取消订阅并清空待处理帧。
 */
export function createConversationModel(
  selectedId: string,
  onCapabilities: (sessionId: string, capabilities: SessionCapabilities) => void,
  onAuthError?: () => void,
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
  const setError = (error: string | null) => set({ error })
  const requests = new AbortController()
  let disposed = false
  let pendingRefresh: Promise<void> | null = null
  let refreshAgain = false
  let buffer: RunEvent[] | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let historyLoading = false
  let unsubscribeStream: (() => void) | null = null
  let observedQueueActiveRunId: string | null | undefined
  let observedQueueLatestRunId: string | null | undefined

  const isCurrent = () => !disposed && appStore.getState().currentSessionId === selectedId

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

  const scheduleRefresh = () => {
    if (!isCurrent() || refreshTimer !== null) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refresh().catch(() => undefined)
    }, 80)
  }

  const ensureStream = (afterId: string) => {
    if (unsubscribeStream || !isCurrent()) return
    unsubscribeStream = subscribeSessionEvents(selectedId, {
      afterId,
      onSnapshot: (snapshot) => {
        if (!isCurrent()) return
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
        if (snapshot.activeRunId !== currentActiveRunId) {
          scheduleRefresh()
        }
      },
      onEvent: (event) => {
        if (!isCurrent()) return
        if (status.error) setError(null)
        const state = appStore.getState()
        const knownRun = state.conversationSessionId === selectedId &&
          state.conversationRuns.some((view) => view.run.id === event.runId)
        batcher.push(event)
        if (!knownRun || STRUCTURAL_OR_TERMINAL_EVENTS.has(event.type)) {
          scheduleRefresh()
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
        if (activeChanged || latestChanged) scheduleRefresh()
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
        appStore.getState().removeSession(selectedId)
      },
      onDisconnected: (cause) => {
        if (!isCurrent()) return
        setError(`对话连接中断，正在重连：${cause?.message ?? '网络断开'}`)
      },
      onReconnected: () => {
        if (!isCurrent()) return
        set({ error: null, inputQueueError: null })
        scheduleRefresh()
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

  const refresh = (): Promise<void> => {
    if (!isCurrent()) return Promise.resolve()
    if (pendingRefresh) { refreshAgain = true; return pendingRefresh }
    if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null }
    batcher.flush()
    buffer = []
    setIsRefreshing(true)
    pendingRefresh = (async () => {
      try {
        do {
          refreshAgain = false
          buffer ??= []
          const snapshot: ConversationSnapshot = await getConversation(selectedId, {}, requests.signal)
          if (!isCurrent()) return
          batcher.flush()
          appStore.getState().applyConversationSnapshot(snapshot, buffer ?? [])
          buffer = null
          onCapabilities(selectedId, snapshot.capabilities)
          if (snapshot.inputQueue) {
            acceptInputSnapshot(snapshot.inputQueue)
            observedQueueActiveRunId = snapshot.inputQueue.activeRunId
            observedQueueLatestRunId = snapshot.inputQueue.latestRunId
          }
          setError(null)
          ensureStream(snapshot.latestRecordId ?? '0')
        } while (refreshAgain && isCurrent())
      } catch (cause) {
        if (!isCurrent()) return
        batcher.flush()
        if (buffer) appStore.getState().applyRunEvents(buffer)
        buffer = null
        setError(`加载对话失败：${(cause as Error).message}`)
        throw cause
      } finally {
        pendingRefresh = null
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
      const snapshot = await getConversation(selectedId, { before: cursor }, requests.signal)
      if (!isCurrent() || appStore.getState().conversationCursor !== cursor) return
      appStore.getState().applyConversationSnapshot(snapshot, [], true)
      setError(null)
    } catch (cause) {
      if (isCurrent()) setError(`加载历史失败：${(cause as Error).message}`)
      throw cause
    } finally {
      historyLoading = false
      if (isCurrent()) setIsLoadingHistory(false)
    }
  }

  void refresh().catch(() => undefined)

  return {
    sessionId: selectedId,
    refresh,
    loadOlder,
    acceptInputSnapshot,
    getSnapshot: () => status,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    close: () => {
      disposed = true
      requests.abort()
      unsubscribeStream?.()
      unsubscribeStream = null
      batcher.cancel()
      if (refreshTimer !== null) clearTimeout(refreshTimer)
      listeners.clear()
    },
  }
}
