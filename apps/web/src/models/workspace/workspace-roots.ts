import type { FileRootDescriptor } from '../../features/file-manager/adapter.js'
import type { AgentSummary, Project, Session } from '../types.js'

function splitPathSegments(raw: string): string[] {
  return raw.replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean)
}

function normalizeComparePath(raw: string): string {
  const replaced = raw.replaceAll('\\', '/')
  return replaced.length > 1 ? replaced.replace(/\/+$/, '') : replaced
}

/**
 * 将当前会话/项目/Agent 的工作目录上下文投影为通用的文件管理器根目录列表：
 * - 项目会话/草稿：主目录（显式 workDirectory / worktree 优先，否则 project.directory）+ project.additionalDirectories（去重）；
 * - 未归组会话/草稿：显式 workDirectory 或 Agent 默认目录（单根）。
 */
export function resolveWorkspaceRoots(input: {
  session: Session | null
  effectiveProject?: Project | null
  effectiveWorkDirectory: string | null
  effectiveAgent?: AgentSummary | null
}): readonly FileRootDescriptor[] {
  const { effectiveProject, effectiveWorkDirectory, effectiveAgent } = input
  const primary = effectiveWorkDirectory ?? effectiveProject?.directory ?? effectiveAgent?.workspace ?? null
  const ordered: string[] = []
  const seen = new Set<string>()

  const push = (directory: string | null | undefined) => {
    if (!directory) return
    const key = normalizeComparePath(directory)
    if (seen.has(key)) return
    seen.add(key)
    ordered.push(directory)
  }

  push(primary)
  if (effectiveProject) {
    for (const extra of effectiveProject.additionalDirectories ?? []) {
      push(extra)
    }
  }

  const labels = ordered.map((directory) => splitPathSegments(directory).at(-1) || directory)
  const labelCounts = new Map<string, number>()
  for (const label of labels) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  return ordered.map((directory, index) => {
    const label = labels[index]!
    const segments = splitPathSegments(directory)
    const qualifier = (labelCounts.get(label) ?? 0) > 1 && segments.length > 1
      ? segments.slice(-2).join('/')
      : undefined
    return {
      path: directory,
      label,
      qualifier,
      badge: ordered.length > 1 && index === 0 ? '主要' : undefined,
    }
  })
}
