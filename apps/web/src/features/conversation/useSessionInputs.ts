import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionInputSnapshot } from '@keiko/protocol/domain'
import { createSessionInputModel, IDLE_SESSION_INPUT } from '../../models/conversation/session-input-model.js'

const subscribeIdle = (_listener: () => void) => () => undefined
const getIdle = () => IDLE_SESSION_INPUT

/** 将当前会话的队列模型交给输入区。导航后不接收旧会话快照。 */
export function useSessionInputs(sessionId: string | null, enabled: boolean, onRunChanged: () => Promise<void>) {
  const callback = useRef(onRunChanged)
  callback.current = onRunChanged
  const [model, setModel] = useState<ReturnType<typeof createSessionInputModel> | null>(null)
  useEffect(() => {
    if (!sessionId || !enabled) { setModel(null); return }
    const current = createSessionInputModel(sessionId, () => callback.current())
    setModel(current)
    return current.close
  }, [sessionId, enabled])
  const current = enabled && model?.sessionId === sessionId ? model : null
  const state = useSyncExternalStore(current?.subscribe ?? subscribeIdle, current?.getSnapshot ?? getIdle)
  const accept = useCallback((next: SessionInputSnapshot) => { current?.accept(next) }, [current])
  return { ...state, accept }
}
