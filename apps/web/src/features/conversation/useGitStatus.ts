import { useEffect, useMemo, useState } from 'react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { DirectoryAccessContext, GitStatus } from '@keiko/protocol/gateway'
import { getGitStatus, getGitStatusBatch } from '../../models/gateway/api.js'

const FALLBACK_CONCURRENCY = 4
const ACTIVATION_REFRESH_DELAY_MS = 150

/** 目录、Agent、鉴权上下文、窗口激活或 refreshKey 变化时刷新分支；旧请求不可跨目录回填。 */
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
 * 任务运行状态（isRunning）不作为刷新触发器，仅保留参数以兼容现有调用方；Run 结束后的分支变化依赖窗口激活或 refreshKey 刷新。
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
    agentId: string | undefined
    pathsKey: string
    value: Readonly<Record<string, GitStatus>>
  } | null>(null)

  useEffect(() => {
    if (!enabled || !agentId || uniqueDirectories.length === 0) return
    let controller: AbortController | undefined
    let refreshTimer: number | undefined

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

    const scheduleRefresh = (delay: number) => {
      if (document.visibilityState === 'hidden' || refreshTimer !== undefined || controller) return
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined
        if (document.visibilityState === 'hidden') return
        const request = new AbortController()
        controller = request
        void loadAll(request.signal).then((value) => {
          controller = undefined
          if (!request.signal.aborted) setResult({ contextKey, agentId, pathsKey, value })
        })
      }, delay)
    }

    // 合并聚焦与恢复可见触发的刷新；若激活窗口后立即切换会话，清理时取消旧上下文的计划查询。
    const refreshOnActivation = () => scheduleRefresh(ACTIVATION_REFRESH_DELAY_MS)
    scheduleRefresh(0)
    window.addEventListener('focus', refreshOnActivation)
    document.addEventListener('visibilitychange', refreshOnActivation)
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      controller?.abort()
      window.removeEventListener('focus', refreshOnActivation)
      document.removeEventListener('visibilitychange', refreshOnActivation)
    }
  }, [agentId, uniqueDirectories, pathsKey, enabled, contextKey, stableAccess, refreshKey])

  // 同一智能体与目录在会话切换或草稿转正期间先沿用上一份结果，待新鉴权上下文查询返回后原地更新，避免底栏闪回“读取分支中…”。
  return enabled && result !== null && (result.contextKey === contextKey || (result.agentId === agentId && result.pathsKey === pathsKey))
    ? result.value
    : null
}
