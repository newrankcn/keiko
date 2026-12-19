import type { RunEvent } from '@keiko/protocol/domain'
import { isRunTerminalStatus } from '@keiko/protocol/domain'
import type { ConversationSnapshot, SessionCapabilities } from '@keiko/protocol/gateway'
import { consumeRunEvents, getConversation } from '../gateway/api.js'
import { appStore } from '../workspace/app-store.js'
import { createRunEventBatcher } from './run-event-batcher.js'

export const IDLE_CONVERSATION = { isLoading: false, isRefreshing: false, isLoadingHistory: false, error: null as string | null }

/** 管理会话快照、续读、分页与重连。切换会话时取消全部请求和事件批处理。 */
export function createConversationModel(selectedId: string, onCapabilities: (sessionId: string, capabilities: SessionCapabilities) => void) {
  let status = { ...IDLE_CONVERSATION, isLoading: appStore.getState().conversationSessionId !== selectedId }
  const listeners = new Set<() => void>()
  const set = (patch: Partial<typeof status>) => { status = { ...status, ...patch }; for (const listener of listeners) listener() }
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
  let stream: { runId: string; controller: AbortController; cursor: number } | null = null
  const isCurrent = () => !disposed && appStore.getState().currentSessionId === selectedId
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
  const syncStream = (snapshot: ConversationSnapshot) => {
    const view = appStore.getState().conversationRuns.find((item) => item.run.id === snapshot.activeRunId)
    const runId = view && !isRunTerminalStatus(view.run.status) ? view.run.id : null
    if (stream?.runId === runId && !stream.controller.signal.aborted) return
    stream?.controller.abort()
    stream = null
    if (!runId || !view) return
    const handle = { runId, controller: new AbortController(), cursor: view.lastEventSeq }
    stream = handle
    void (async () => {
      while (isCurrent() && stream === handle && !handle.controller.signal.aborted) {
        let terminal = false
        try {
          await consumeRunEvents(runId, {
            after: handle.cursor, signal: handle.controller.signal,
            onEvent: (event) => {
              if (!isCurrent() || stream !== handle || handle.controller.signal.aborted ||
                  event.runId !== runId || event.seq <= handle.cursor) return
              if (event.type === 'run.reopened') terminal = false
              handle.cursor = event.seq
              batcher.push(event)
              if (event.type === 'context.compacted' ||
                  event.type === 'question.requested' || event.type === 'question.resolved' ||
                  event.type === 'approval.resolved' || event.type === 'approval.superseded' ||
                  event.type === 'run.access_policy_changed' ||
                  event.type === 'run.status_changed' || event.type === 'run.reopened') scheduleRefresh()
              if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') {
                terminal = true
                scheduleRefresh()
              }
            },
          })
          if (terminal || handle.controller.signal.aborted) break
        } catch (cause) {
          if (handle.controller.signal.aborted || !isCurrent()) break
          setError(`对话连接中断，正在重连：${(cause as Error).message}`)
        }
        // 断流后读取快照，避免终态重复建立空连接。
        scheduleRefresh()
        await new Promise<void>((resolve) => {
          const signal = handle.controller.signal
          if (signal.aborted) { resolve(); return }
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
          const timer = setTimeout(done, 500)
          signal.addEventListener('abort', done, { once: true })
        })
      }
      if (stream === handle) stream = null
    })()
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
          const snapshot = await getConversation(selectedId, {}, requests.signal)
          if (!isCurrent()) return
          batcher.flush()
          appStore.getState().applyConversationSnapshot(snapshot, buffer ?? [])
          buffer = null
          onCapabilities(selectedId, snapshot.capabilities)
          setError(null)
          syncStream(snapshot)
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
  const refreshVisible = () => {
    if (document.visibilityState === 'visible' && !pendingRefresh) void refresh().catch(() => undefined)
  }
  window.addEventListener('focus', refreshVisible)
  document.addEventListener('visibilitychange', refreshVisible)
  void refresh().catch(() => undefined)
  return {
    sessionId: selectedId, refresh, loadOlder,
    getSnapshot: () => status,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    close: () => {
      disposed = true
      requests.abort()
      window.removeEventListener('focus', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
      stream?.controller.abort()
      batcher.cancel()
      if (refreshTimer !== null) clearTimeout(refreshTimer)
      listeners.clear()
    },
  }
}
