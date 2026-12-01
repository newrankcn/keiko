import type { DirectoryAccessContext, GitStatus } from './index.js'

/** Git 改动类别；未跟踪文件按 added 展示，冲突优先于其他类别。 */
export type GitChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'conflicted'

/** 单个未提交文件；路径相对仓库根目录，使用 Git 输出的正斜杠形式。 */
export interface GitChangeFile {
  path: string
  /** 重命名或复制的原路径；其他类别为 null。 */
  previousPath: string | null
  kind: GitChangeKind
  /** 相对 HEAD 的行数；二进制、超限或未计算时为 null，不以 0 代替未知。 */
  additions: number | null
  deletions: number | null
  /** 暂存区与 HEAD 存在差异。 */
  staged: boolean
  /** 工作区与暂存区存在差异，未跟踪文件也为 true。 */
  unstaged: boolean
  untracked: boolean
}

/**
 * 目录相对 Git 仓库的位置。
 * 只有 root 支持写操作；subdirectory 表示位于仓库内部但不是仓库根目录，none 表示不在仓库中。
 */
export type GitRepositoryPlacement = 'root' | 'subdirectory' | 'none'

/** 已授权目录的未提交改动摘要；只读查询，不修改暂存区或仓库。 */
export interface GitChanges {
  repository: GitRepositoryPlacement
  /** 仓库已有提交；新仓库首次提交前为 false。 */
  hasHead: boolean
  /** 当前分支；分离 HEAD 或非仓库根目录时为 null。 */
  branch: string | null
  remotes: string[]
  /** 上游跟踪引用，例如 `origin/main`；未配置时为 null。 */
  upstream: string | null
  upstreamRemote: string | null
  /** 相对上游领先、落后的提交数；无法读取或未配置上游时为 null。 */
  ahead: number | null
  behind: number | null
  /** 以下标志按全部改动计算，不受 files 截断影响。 */
  hasStagedChanges: boolean
  hasUnstagedChanges: boolean
  hasConflicts: boolean
  /** 改动文件总数；files 最多返回前 500 个。 */
  totalFiles: number
  truncated: boolean
  /** 仅统计 files 中已知的行数。 */
  additions: number
  deletions: number
  files: GitChangeFile[]
}

/**
 * Git 读写共用的目录定位。
 * path 是宿主绝对目录；sessionId 存在时按会话权限偏好解析，草稿可传 permissionMode。
 */
export interface GitDirectoryInput extends DirectoryAccessContext {
  agentId: string
  path: string
}

/** 创建一次本地提交；includeUnstaged 为 true 时包含全部工作区改动及未跟踪文件。 */
export interface CreateGitCommitInput extends GitDirectoryInput {
  /** 非空提交信息，最多 10000 字符，不允许 NUL。 */
  message: string
  includeUnstaged: boolean
}

/** 本地提交结果；状态刷新由调用方重新读取改动，避免读取失败掩盖已创建的提交。 */
export interface GitCommitResult {
  hash: string
  shortHash: string
  branch: string | null
  message: string
}

/** 读取单个未提交文件的差异；file 须为改动列表返回的仓库相对路径。 */
export interface GitFileDiffInput extends GitDirectoryInput {
  file: string
}

/**
 * 单文件相对 HEAD 的只读统一差异，包含已暂存与未暂存部分；未跟踪或尚无提交时按新增文件合成。
 * 二进制文件不返回正文；超过 512 KiB 时按整行截断。
 */
export interface GitFileDiff {
  path: string
  patch: string
  binary: boolean
  truncated: boolean
}

/**
 * 推送当前分支。
 * remote 为 null 时使用已配置上游；否则推送到该已有远端并设置上游。
 */
export interface PushGitBranchInput extends GitDirectoryInput {
  remote: string | null
}

/** 推送完成后的目标；upstream 为推送后的跟踪引用。 */
export interface GitPushResult {
  branch: string
  remote: string
  upstream: string
}

/**
 * 生成提交信息的输入。
 * 有 sessionId 时使用该会话模型（未设置则继承 Agent）；草稿可传 modelId，省略时使用 Agent 默认模型。
 */
export interface GenerateGitCommitMessageInput extends GitDirectoryInput {
  includeUnstaged: boolean
  modelId?: string
}

/** 经过格式校验的 Conventional Commit 提交信息；不会自动写入仓库。 */
export interface GitCommitMessageResult {
  message: string
}

/**
 * 多文件夹批量只读 Git 查询定位。
 * paths 为 1~32 个宿主绝对目录；共享同一 Agent 与会话/草稿权限上下文。
 */
export interface BatchGitDirectoriesInput extends DirectoryAccessContext {
  agentId: string
  paths: readonly string[]
}

/** 批量改动查询中单个目录的结果；单个目录读取失败不影响其余目录返回。 */
export interface GitChangesBatchItem {
  path: string
  changes: GitChanges | null
  error: {
    code: string
    message: string
  } | null
}

/** 多目录未提交改动摘要批量返回结果；条目顺序与请求去重后的路径顺序一致。 */
export interface GitChangesBatchResult {
  items: GitChangesBatchItem[]
}

/** 批量分支状态查询中单个目录的结果；目录不可访问或命令失败时 status 为 unavailable。 */
export interface GitStatusBatchItem {
  path: string
  status: GitStatus
}

/** 多目录只读 Git 分支状态批量返回结果；条目顺序与请求去重后的路径顺序一致。 */
export interface GitStatusBatchResult {
  items: GitStatusBatchItem[]
}
