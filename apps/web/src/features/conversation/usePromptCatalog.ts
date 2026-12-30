import { useEffect, useMemo, useState } from 'react'
import type { DirectoryAccessContext, McpServerView, SkillSummary } from '@keiko/protocol/gateway'
import { listAgentSkills, listMcpServers } from '../../models/gateway/api.js'

/** 按管理状态判断 MCP 是否可选；任务执行时仍由 Runtime 复核目录与授权。 */
export function getMcpUnavailableReason(server: McpServerView): string | null {
  if (!server.enabled) return '未启用'
  if (server.catalogStatus !== 'fresh' || !server.catalogHash) return '工具列表未就绪'
  return null
}

/**
 * 为输入区菜单按需读取技能与 MCP 目录；关闭或切换上下文时取消请求。
 * 结果只用于草稿选择，不建立连接、不执行工具，也不改变任务权限。
 */
export function usePromptCatalog({ open, agentId, directoryAccess, directory, contextKey, allowSkills = true, allowMcp = true, directMcpOnly = false }: {
  open: boolean
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  /** 沙盒不向宿主目录接口请求技能，只列出支持直接调用的 MCP。 */
  allowSkills?: boolean
  allowMcp?: boolean
  directMcpOnly?: boolean
}) {
  const accessSessionId = directoryAccess?.sessionId
  const accessPermissionMode = directoryAccess?.permissionMode
  const stableDirectoryAccess = useMemo<DirectoryAccessContext | undefined>(() => {
    if (accessSessionId === undefined && accessPermissionMode === undefined) return undefined
    return {
      ...(accessSessionId !== undefined ? { sessionId: accessSessionId } : {}),
      ...(accessPermissionMode !== undefined ? { permissionMode: accessPermissionMode } : {}),
    }
  }, [accessSessionId, accessPermissionMode])
  const [revision, setRevision] = useState(0)
  const hasCatalog = allowSkills || allowMcp
  const key = JSON.stringify([agentId, stableDirectoryAccess, directory, contextKey, allowSkills, allowMcp, directMcpOnly, revision])
  const [catalog, setCatalog] = useState<{
    key: string
    skills: readonly SkillSummary[]
    servers: McpServerView[]
    skillError: boolean
    mcpError: boolean
  } | null>(null)

  useEffect(() => {
    if (!open || !agentId || !hasCatalog) return
    const controller = new AbortController()
    setCatalog(null)
    void Promise.allSettled([
      allowSkills ? listAgentSkills(agentId, directory, controller.signal, stableDirectoryAccess) : undefined,
      allowMcp ? listMcpServers(controller.signal, directMcpOnly) : undefined,
    ]).then(([skills, servers]) => {
      if (controller.signal.aborted) return
      setCatalog({
        key,
        skills: skills.status === 'fulfilled' ? skills.value?.skills ?? [] : [],
        servers: servers.status === 'fulfilled' ? servers.value ?? [] : [],
        skillError: skills.status === 'rejected',
        mcpError: servers.status === 'rejected',
      })
    })
    return () => controller.abort()
  }, [open, key, agentId, directory, stableDirectoryAccess, hasCatalog, allowSkills, allowMcp, directMcpOnly])

  const current = catalog?.key === key ? catalog : null
  return { current, loading: Boolean(open && agentId && hasCatalog && !current), retry: () => setRevision((value) => value + 1) }
}
