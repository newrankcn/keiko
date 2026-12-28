import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import type { SessionInputSnapshot } from '@keiko/protocol/domain'
import type { SessionCapabilities } from '@keiko/protocol/gateway'
import { createConversationModel, IDLE_CONVERSATION, type ConversationRefreshOptions } from '../../models/conversation/conversation-model.js'
import { appStore } from '../../models/workspace/app-store.js'

const noopSubscribe = (_listener: () => void) => () => undefined
const getIdle = () => IDLE_CONVERSATION

/** 会话模型只随会话绑定与历史定位锚点变化，统一对外提供历史、Run 事件与待发送输入队列状态。 */
export function useConversation(
  sessionId: string | null,
  enabled: boolean,
  onCapabilities: (sessionId: string, capabilities: SessionCapabilities) => void,
  onAuthError?: () => void | Promise<unknown>,
  anchorRunId?: string | null,
) {
  const callbacks = useRef({ onCapabilities, onAuthError })
  callbacks.current = { onCapabilities, onAuthError }
  const [model, setModel] = useState<ReturnType<typeof createConversationModel> | null>(null)
  const snapshotSessionId = useStore(appStore, (state) => state.conversationSessionId)
  useEffect(() => {
    if (!sessionId || !enabled) { setModel(null); return }
    const next = createConversationModel(
      sessionId,
      (id, value) => callbacks.current.onCapabilities(id, value),
      () => callbacks.current.onAuthError?.(),
      anchorRunId ? { anchorRunId } : undefined,
    )
    setModel(next)
    return next.close
  }, [sessionId, enabled, anchorRunId])
  const current = enabled && model?.sessionId === sessionId ? model : null
  const status = useSyncExternalStore(current?.subscribe ?? noopSubscribe, current?.getSnapshot ?? getIdle)
  const refresh = useCallback(
    (options?: ConversationRefreshOptions) => current?.refresh(options) ?? Promise.resolve(),
    [current],
  )
  const loadOlder = useCallback(() => current?.loadOlder() ?? Promise.resolve(), [current])
  const loadNewer = useCallback(() => current?.loadNewer() ?? Promise.resolve(), [current])
  const jumpToLatest = useCallback(() => current?.jumpToLatest() ?? Promise.resolve(), [current])
  const acceptInputQueue = useCallback((next: SessionInputSnapshot) => { current?.acceptInputSnapshot(next) }, [current])
  return {
    ...status,
    refresh,
    loadOlder,
    loadNewer,
    jumpToLatest,
    acceptInputQueue,
    isLoading: status.isLoading || Boolean(sessionId && enabled && snapshotSessionId !== sessionId && !status.error),
  }
}
