import { useEffect, useState } from 'react'
import type { DirectoryAccessContext, GitStatus } from '@keiko/protocol/gateway'
import { getGitStatus } from '../../models/gateway/api.js'

/** 目录、Agent、任务状态变化、窗口激活或 refreshKey 变化时刷新分支；旧请求不可跨目录回填。 */
export function useGitStatus(
  agentId: string | undefined,
  directory: string | null,
  enabled: boolean,
  isRunning: boolean,
  access?: DirectoryAccessContext,
  refreshKey = 0,
): GitStatus | null {
  const contextKey = JSON.stringify([agentId, directory, access])
  const [result, setResult] = useState<{
    contextKey: string
    value: GitStatus
  } | null>(null)

  useEffect(() => {
    if (!enabled || !agentId || !directory) return
    let controller: AbortController | undefined
    let disposed = false
    const refresh = () => {
      if (document.visibilityState === 'hidden') return
      controller?.abort()
      const request = new AbortController()
      controller = request
      void getGitStatus(agentId, directory, request.signal, access).then(
        (value) => {
          if (!disposed && !request.signal.aborted) setResult({ contextKey, value })
        },
        () => {
          if (!disposed && !request.signal.aborted) {
            setResult({ contextKey, value: { status: 'unavailable' } })
          }
        },
      )
    }

    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      controller?.abort()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [agentId, directory, enabled, isRunning, contextKey, refreshKey])

  return enabled && result !== null && result.contextKey === contextKey
    ? result.value
    : null
}
