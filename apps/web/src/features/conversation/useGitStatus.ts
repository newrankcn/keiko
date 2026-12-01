import { useEffect, useMemo, useState } from 'react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { DirectoryAccessContext, GitStatus } from '@keiko/protocol/gateway'
import { getGitStatus, getGitStatusBatch } from '../../models/gateway/api.js'

const FALLBACK_CONCURRENCY = 4

/** 目录、Agent、任务状态变化、窗口激活或 refreshKey 变化时刷新分支；旧请求不可跨目录回填。 */
export function useGitStatus(
  agentId: string | undefined,
  directory: string | null,
  enabled: boolean,
  isRunning: boolean,
  access?: DirectoryAccessContext,
  refreshKey = 0,
): GitStatus | null {
  const directories = useMemo(() => (directory ? [directory] : []), [directory])
  const map = useGitStatuses(agentId, directories, enabled, isRunning, access, refreshKey)
  return directory && map ? (map[directory] ?? null) : null
}

/**
 * 批量读取单个或多个目录的只读 Git 分支状态；旧请求不可跨上下文回填。
 * 多目录优先使用批量接口，连接尚未升级批量接口的旧版 Gateway 时平滑降级为受控并发单目录查询。
 */
export function useGitStatuses(
  agentId: string | undefined,
  directories: readonly string[],
  enabled: boolean,
  isRunning: boolean,
  access?: DirectoryAccessContext,
  refreshKey = 0,
): Readonly<Record<string, GitStatus>> | null {
  const sessionId = access?.sessionId
  const permissionMode = access?.permissionMode
  const pathsKey = JSON.stringify(directories)
  const uniqueDirectories = useMemo(
    () => [...new Set((JSON.parse(pathsKey) as string[]).filter(Boolean))],
    [pathsKey],
  )
  const stableAccess = useMemo<DirectoryAccessContext | undefined>(() => {
    if (sessionId === undefined && permissionMode === undefined) return undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
    }
  }, [sessionId, permissionMode])
  const contextKey = JSON.stringify([agentId, uniqueDirectories, stableAccess])
  const [result, setResult] = useState<{
    contextKey: string
    value: Readonly<Record<string, GitStatus>>
  } | null>(null)

  useEffect(() => {
    if (!enabled || !agentId || uniqueDirectories.length === 0) return
    let controller: AbortController | undefined
    let disposed = false

    const loadAll = async (signal: AbortSignal): Promise<Record<string, GitStatus>> => {
      if (uniqueDirectories.length === 1) {
        const only = uniqueDirectories[0]!
        try {
          return { [only]: await getGitStatus(agentId, only, signal, stableAccess) }
        } catch {
          return { [only]: { status: 'unavailable' } }
        }
      }
      try {
        const batch = await getGitStatusBatch({ agentId, paths: uniqueDirectories, ...stableAccess }, signal)
        const next: Record<string, GitStatus> = {}
        for (const item of batch.items) next[item.path] = item.status
        for (const path of uniqueDirectories) {
          if (!next[path]) next[path] = { status: 'unavailable' }
        }
        return next
      } catch (cause) {
        if (cause instanceof GatewayConnectionError && cause.status === 404) {
          const fallback: Record<string, GitStatus> = {}
          let nextIndex = 0
          await Promise.all(Array.from({ length: Math.min(FALLBACK_CONCURRENCY, uniqueDirectories.length) }, async () => {
            for (let index = nextIndex++; index < uniqueDirectories.length; index = nextIndex++) {
              const path = uniqueDirectories[index]!
              try {
                fallback[path] = await getGitStatus(agentId, path, signal, stableAccess)
              } catch {
                fallback[path] = { status: 'unavailable' }
              }
            }
          }))
          return fallback
        }
        const unavailable: Record<string, GitStatus> = {}
        for (const path of uniqueDirectories) unavailable[path] = { status: 'unavailable' }
        return unavailable
      }
    }

    const refresh = () => {
      if (document.visibilityState === 'hidden') return
      controller?.abort()
      const request = new AbortController()
      controller = request
      void loadAll(request.signal).then((value) => {
        if (!disposed && !request.signal.aborted) setResult({ contextKey, value })
      })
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
  }, [agentId, uniqueDirectories, enabled, isRunning, contextKey, stableAccess, refreshKey])

  return enabled && result !== null && result.contextKey === contextKey
    ? result.value
    : null
}
