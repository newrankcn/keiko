import { useEffect, useRef } from 'react'
import type { SessionListItem } from '@keiko/protocol/gateway'
import { subscribeSessionOverview } from '../../models/gateway/api.js'

export interface UseSessionOverviewOptions {
  enabled: boolean
  onSnapshot: (sessions: readonly SessionListItem[]) => void
  onChanged: (session: SessionListItem) => void
  onRemoved: (sessionId: string) => void
  onAuthError?: () => void
}

/** 挂载在工作台顶层的全局会话概览订阅，复用控制面单条 WebSocket 实时同步侧边栏。 */
export function useSessionOverview({
  enabled,
  onSnapshot,
  onChanged,
  onRemoved,
  onAuthError,
}: UseSessionOverviewOptions): void {
  const callbacks = useRef({ onSnapshot, onChanged, onRemoved, onAuthError })
  callbacks.current = { onSnapshot, onChanged, onRemoved, onAuthError }

  useEffect(() => {
    if (!enabled) return
    return subscribeSessionOverview({
      onSnapshot: (sessions) => callbacks.current.onSnapshot(sessions),
      onChanged: (session) => callbacks.current.onChanged(session),
      onRemoved: (sessionId) => callbacks.current.onRemoved(sessionId),
      onAuthError: () => callbacks.current.onAuthError?.(),
    })
  }, [enabled])
}
