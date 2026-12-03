import type { FileRootDescriptor } from '../../features/file-manager/adapter.js'
import type { AgentSummary, Project, Session } from '../types.js'

function splitPathSegments(raw: string): string[] {
  return raw.replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean)
}

function normalizeComparePath(raw: string): string {
  const replaced = raw.replaceAll('\\', '/')
  if (/^[a-zA-Z]:\/?$/.test(replaced)) return `${replaced[0]!.toLowerCase()}:/`
  return replaced.length > 1 ? replaced.replace(/\/+$/, '') : replaced
}

function isSamePath(left: string, right: string): boolean {
  const a = normalizeComparePath(left)
  const b = normalizeComparePath(right)
  if (/^[a-zA-Z]:\//.test(a) && /^[a-zA-Z]:\//.test(b)) {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

/**
 * 将宿主机目录路径格式化为紧凑展示文案：
 * - 命中用户主目录返回 `~`；
 * - 位于主目录内返回 `~/...`；
 * - 其余路径原样返回。
 */
export function formatDisplayRootPath(fullPath: string, homeDirectory?: string | null): string {
  if (!fullPath) return ''
  if (fullPath === '~' || fullPath.startsWith('~/') || fullPath.startsWith('~\\')) {
    return fullPath.replaceAll('\\', '/')
  }
  if (!homeDirectory) return fullPath
  const normalizedTarget = normalizeComparePath(fullPath)
  const normalizedHome = normalizeComparePath(homeDirectory)
  if (isSamePath(normalizedTarget, normalizedHome)) return '~'
  const prefix = normalizedHome === '/' || normalizedHome.endsWith(':/') ? normalizedHome : `${normalizedHome}/`
  const isWindows = /^[a-zA-Z]:\//.test(normalizedHome)
  const matchesPrefix = isWindows
    ? normalizedTarget.toLowerCase().startsWith(prefix.toLowerCase())
    : normalizedTarget.startsWith(prefix)
  if (matchesPrefix) {
    const relative = normalizedTarget.slice(prefix.length)
    return relative ? `~/${relative}` : '~'
  }
  return fullPath
}

function buildRootDescriptors(
  ordered: readonly string[],
  homeDirectory?: string | null,
): readonly FileRootDescriptor[] {
  const labels = ordered.map((directory) => {
    if (directory === '~' || (homeDirectory && isSamePath(directory, homeDirectory))) {
      return '~'
    }
    return splitPathSegments(directory).at(-1) || directory
  })
  const labelCounts = new Map<string, number>()
  for (const label of labels) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }

  return ordered.map((directory, index) => {
    const label = labels[index]!
    const segments = splitPathSegments(directory)
    const qualifier = label !== '~' && (labelCounts.get(label) ?? 0) > 1 && segments.length > 1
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

/**
 * 将当前会话/项目/Agent 的工作目录上下文投影为工作区根目录列表（供 Git 变更与底栏分支状态使用）：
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

  return buildRootDescriptors(ordered)
}

/**
 * 将当前上下文投影为文件管理器浏览根目录列表：
 * 1. 用户在文件管理器内手动切换的 customRoot 优先（单根）；
 * 2. 项目会话/草稿：挂载项目全部文件夹（主目录/worktree + 附加目录）；
 * 3. 智能体非项目对话/草稿：显式选择自定义工作目录时优先以该目录为起点，否则默认直接从主目录 `~` 开始（不依赖 agent.workspace）。
 */
export function resolveFileManagerRoots(input: {
  session: Session | null
  effectiveProject?: Project | null
  effectiveWorkDirectory: string | null
  homeDirectory?: string | null
  customRoot?: string | null
}): readonly FileRootDescriptor[] {
  const { effectiveProject, effectiveWorkDirectory, homeDirectory, customRoot } = input
  const trimmedCustomRoot = customRoot?.trim() || null
  if (trimmedCustomRoot) {
    return buildRootDescriptors([trimmedCustomRoot], homeDirectory)
  }

  if (effectiveProject) {
    const ordered: string[] = []
    const seen = new Set<string>()
    const push = (directory: string | null | undefined) => {
      if (!directory) return
      const key = normalizeComparePath(directory)
      if (seen.has(key)) return
      seen.add(key)
      ordered.push(directory)
    }
    push(effectiveWorkDirectory ?? effectiveProject.directory)
    for (const extra of effectiveProject.additionalDirectories ?? []) {
      push(extra)
    }
    return buildRootDescriptors(ordered, homeDirectory)
  }

  const primary = effectiveWorkDirectory ?? homeDirectory ?? '~'
  return buildRootDescriptors([primary], homeDirectory)
}
