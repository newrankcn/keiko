/** Skill 固定发现来源；workspace 指当前 Run 的实际工作目录，builtin 为安装包资源。 */
export type SkillSource = 'agent' | 'workspace' | 'user' | 'builtin'

/** 当前宿主发现、提示规则、显式展开和 Pi 适配规则版本。 */
export const SKILL_RULES_VERSION = 'keiko-skills-v2'

/** 技能目录与显式命令共用的名称规则。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Skill 目录扫描所需的宿主上下文；workingDirectory 不提供默认值。 */
export interface SkillDiscoveryContext {
  agentId: string
  workingDirectory: string | null
}

/** 目录发现、校验或固化过程中的脱敏诊断。 */
export interface SkillDiagnostic {
  code: string
  source?: SkillSource
  name?: string
  message: string
}

/** 本次执行在内存中引用的单个 Skill 依赖。 */
export interface SkillSnapshotEntry {
  name: string
  description: string
  source: SkillSource
  bundleId: string
  entry: 'SKILL.md'
  explicitOnly: boolean
}

/** 每次执行装配的 Skill 目录及其规则版本；恢复重新发现。 */
export interface SkillCatalogSnapshot {
  version: 1
  rulesVersion: string
  catalogDigest: string
  entries: readonly SkillSnapshotEntry[]
  diagnostics: readonly SkillDiagnostic[]
  /** 按用户首次选择顺序去重的显式技能，独立于目录排序。 */
  requestedSkills?: readonly string[]
}

/** Bundle manifest 中的单个文件；path 始终是包内相对 POSIX 路径。 */
export interface SkillBundleFile {
  path: string
  size: number
  sha256: string
  mode?: number
}

/** 宿主在运行期解析出的受信 Skill 资源描述。 */
export interface SkillResourceDescription {
  bundleId: string
  root: string
  manifestSha256: string
  files: readonly SkillBundleFile[]
}

/** Skill 查询接口的公开摘要，不包含正文或绝对路径。 */
export interface SkillSummary {
  name: string
  description: string
  source: SkillSource
  explicitOnly: boolean
}

/** Agent Skill 查询预览；current 表示显式指定本次工作目录（包括不使用目录）。 */
export interface SkillListResponse {
  agentId: string
  directorySelection: 'agent' | 'current'
  skills: readonly SkillSummary[]
  diagnostics: readonly SkillDiagnostic[]
}

/** 技能安装管理的固定容量与分片传输约束，前后端共用同一真相源。 */
export const SKILL_UPLOAD_LIMITS = {
  /** 单次直传阈值与分片大小（512 KiB），确保经默认 1 MiB Nginx 反代不触发 413。 */
  chunkBytes: 512 * 1024,
  /** 单个分片请求体硬上限（768 KiB）。 */
  maxChunkRequestBytes: 768 * 1024,
  /** 单次直传请求体硬上限（1 MiB）。 */
  maxDirectUploadBytes: 1024 * 1024,
  /** 上传归档或远程下载的单包最大体积（32 MiB）。 */
  maxUploadBytes: 32 * 1024 * 1024,
  /** 单次暂存解压后的总文件数上限。 */
  maxStageFiles: 4096,
  /** 单次暂存解压后的总字节数上限（64 MiB）。 */
  maxStageBytes: 64 * 1024 * 1024,
} as const

/** 本期支持的技能安装作用域：全局（~/.agents/skills）或单 Agent 专属目录。 */
export type SkillInstallScope = 'global' | 'agent'

/** 技能安装与卸载的明确目标。 */
export type SkillInstallTarget =
  | { scope: 'global' }
  | { scope: 'agent'; agentId: string }

/** 锁文件记录的来源类别，对齐 npx skills 语义。 */
export type SkillLockSourceType =
  | 'archive'
  | 'skill-md'
  | 'well-known'
  | 'github'
  | 'gitlab'
  | 'http'
  | 'manual'

/** skills-lock.json 中的单条技能安装记录，用于追踪来源、摘要与更新时间。 */
export interface SkillLockEntry {
  source: string
  sourceType: SkillLockSourceType
  sourceUrl?: string
  ref?: string
  skillPath?: string
  computedHash: string
  installedAt: string
}

/** 技能管理页展示的单条技能摘要（不含正文与宿主绝对路径）。 */
export interface ManagedSkillItem {
  name: string
  description: string
  source: Extract<SkillSource, 'agent' | 'user' | 'builtin'>
  scope: SkillInstallScope
  explicitOnly: boolean
  writable: boolean
  fileCount: number
  totalBytes: number
  computedHash: string
  /** 若同作用域或更高优先级存在覆盖，标出覆盖来源。 */
  overriddenBy?: SkillSource
  /** 对应的安装锁记录；手工放入或内置技能省略。 */
  lock?: SkillLockEntry
}

/** 全局技能管理列表（~/.agents/skills 可写项 + 只读 builtin）。 */
export interface GlobalSkillListResponse {
  skills: readonly ManagedSkillItem[]
  diagnostics: readonly SkillDiagnostic[]
}

/** 指定 Agent 的本地专属技能列表（<dataRoot>/agents/<agentId>/skills）。 */
export interface AgentLocalSkillListResponse {
  agentId: string
  skills: readonly ManagedSkillItem[]
  diagnostics: readonly SkillDiagnostic[]
}

/** 技能包内的单个文件清单条目（相对 POSIX 路径）。 */
export interface ManagedSkillFileEntry {
  path: string
  size: number
}

/** 单个技能的完整详情与 SKILL.md 原文。 */
export interface SkillDetailResponse {
  skill: ManagedSkillItem
  entryContent: string
  files: readonly ManagedSkillFileEntry[]
}

/** 预检阶段在暂存来源中发现的单个候选技能。 */
export interface SkillStageCandidate {
  name: string
  description: string
  explicitOnly: boolean
  /** 候选技能在来源归档/仓库中的相对目录（根目录为 "."）。 */
  skillPath: string
  fileCount: number
  totalBytes: number
  computedHash: string
  valid: boolean
  diagnostics: readonly SkillDiagnostic[]
}

/** 来源解析与预检结果，供向导第二步选择要安装的技能子集。 */
export interface SkillInstallStageResponse {
  stageId: string
  expiresAt: string
  sourceType: SkillLockSourceType
  sourceLabel: string
  sourceUrl?: string
  ref?: string
  skills: readonly SkillStageCandidate[]
  diagnostics: readonly SkillDiagnostic[]
}

/** 初始化大文件分片上传的响应。 */
export interface SkillUploadInitResponse {
  uploadId: string
  chunkSize: number
  maxFileBytes: number
  expiresAt: string
}

/** 提交确认安装的请求体；默认不静默覆盖同名技能。 */
export interface SkillInstallCommitInput {
  stageId: string
  skillNames: readonly string[]
  targets: readonly SkillInstallTarget[]
  overwrite?: boolean
}

/** 单个目标上单条技能的安装结果。 */
export interface SkillInstallCommitItemResult {
  skillName: string
  target: SkillInstallTarget
  status: 'installed' | 'overwritten' | 'conflict' | 'failed'
  code?: string
  message?: string
}

/** 提交安装的汇总结果。 */
export interface SkillInstallCommitResponse {
  results: readonly SkillInstallCommitItemResult[]
}
