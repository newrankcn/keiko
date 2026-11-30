/** Git 登记的工作树；失效条目仍返回，供用户在 Git 中修复。 */
export interface GitWorktree {
  path: string
  branch: string | null
  head: string
  isMain: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
  available: boolean
}

/** 查询不创建目录；不支持 Git 的项目仍返回原因与建议路径。 */
export interface ProjectWorktrees {
  supported: boolean
  reason: string | null
  suggestedPath: string
  worktrees: GitWorktree[]
}

/** 显式创建新分支；省略目标目录时使用宿主管理的工作树目录。 */
export interface CreateProjectWorktreeInput {
  branch: string
  startPoint?: string
  targetPath?: string
  worktreePath?: string
}

/** 删除预览固化目录状态，提交时必须重新核对 revision。 */
export interface WorktreeRemovalPreview {
  worktree: GitWorktree
  blockers: string[]
  sessions: { sessionId: string; title: string | null }[]
  ignoredPaths: string[]
  ignoredCount: number
  revision: string
}

/** 只删除已预览且无引用的干净工作树，不删除分支或强制清理。 */
export interface RemoveProjectWorktreeInput {
  path: string
  revision: string
  confirmIgnoredFiles?: boolean
}

/** 生成可移植的目录段；仅用于路径，不改变 Git 分支名称。 */
export function worktreeDirectoryName(name: string, identifier: string): string {
  const label = Array.from(name.normalize('NFC').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/-+/g, '-'))
    .slice(0, 48).join('').replace(/^-+|-+$/g, '') || 'worktree'
  return `${label}-${identifier.replaceAll('-', '').slice(0, 8)}`
}
