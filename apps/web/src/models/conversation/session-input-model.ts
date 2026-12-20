import type { SessionInputSnapshot } from '@keiko/protocol/domain'
import { gatewayClient } from '../gateway/api.js'

/** 没有活动会话时共用稳定快照。 */
export const IDLE_SESSION_INPUT = { snapshot: null as SessionInputSnapshot | null, error: null as string | null }

/** 保持队列修订单调。切换会话时取消订阅，重连只读状态。 */
export function createSessionInputModel(sessionId: string, onRunChanged: () => Promise<void>) {
  const controller = new AbortController()
  const listeners = new Set<() => void>()
  let state = IDLE_SESSION_INPUT
  let observedRunId: string | null | undefined
  let latestRunId: string | null | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const update = (next: typeof state) => {
    if (next.snapshot === state.snapshot && next.error === state.error) return
    state = next
    for (const listener of listeners) listener()
  }
  const accept = (snapshot: SessionInputSnapshot): boolean => {
    if (controller.signal.aborted || snapshot.sessionId !== sessionId ||
        (state.snapshot?.revision ?? -1) > snapshot.revision) return false
    update({ snapshot, error: null })
    return true
  }
  const connect = async () => {
    try {
      await gatewayClient.consumeSessionInputs(sessionId, (next) => {
        if (!accept(next)) return
        const activeChanged = observedRunId !== next.activeRunId && (observedRunId !== undefined || next.activeRunId !== null)
        if (activeChanged || latestRunId !== undefined && latestRunId !== next.latestRunId) {
          void onRunChanged().catch(() => undefined)
        }
        observedRunId = next.activeRunId
        latestRunId = next.latestRunId
      }, controller.signal)
    } catch (cause) {
      if (!controller.signal.aborted) update({ ...state, error: `待发送消息同步中断：${(cause as Error).message}` })
    }
    if (!controller.signal.aborted) retry = setTimeout(() => { void connect() }, 1_000)
  }
  void connect()
  return {
    sessionId, accept,
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    close: () => {
      controller.abort()
      if (retry !== undefined) clearTimeout(retry)
      listeners.clear()
    },
  }
}
