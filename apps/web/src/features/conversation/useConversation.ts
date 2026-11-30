import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import type { SessionCapabilities } from '@keiko/protocol/gateway'
import { createConversationModel, IDLE_CONVERSATION } from '../../models/conversation/conversation-model.js'
import { appStore } from '../../models/workspace/app-store.js'

const noopSubscribe = (_listener: () => void) => () => undefined
const getIdle = () => IDLE_CONVERSATION

/** 会话模型只随会话绑定变化，工作台插槽使用单独的订阅。 */
export function useConversation(sessionId: string | null, enabled: boolean,
  onCapabilities: (sessionId: string, capabilities: SessionCapabilities) => void) {
  const capabilities = useRef(onCapabilities)
  capabilities.current = onCapabilities
  const [model, setModel] = useState<ReturnType<typeof createConversationModel> | null>(null)
  const snapshotSessionId = useStore(appStore, (state) => state.conversationSessionId)
  useEffect(() => {
    if (!sessionId || !enabled) { setModel(null); return }
    const next = createConversationModel(sessionId, (id, value) => capabilities.current(id, value))
    setModel(next)
    return next.close
  }, [sessionId, enabled])
  const current = enabled && model?.sessionId === sessionId ? model : null
  const status = useSyncExternalStore(current?.subscribe ?? noopSubscribe, current?.getSnapshot ?? getIdle)
  const refresh = useCallback(() => current?.refresh() ?? Promise.resolve(), [current])
  const loadOlder = useCallback(() => current?.loadOlder() ?? Promise.resolve(), [current])
  return { ...status, refresh, loadOlder,
    isLoading: status.isLoading || Boolean(sessionId && enabled && snapshotSessionId !== sessionId && !status.error) }
}
