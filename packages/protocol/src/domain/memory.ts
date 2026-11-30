import type { ResourceAccessSnapshot } from './workspace.js'

/** 文件记忆工具的稳定名称；不属于 Pi 原生文件工具集合。 */
export const MEMORY_TOOL_NAMES = ['memory_search', 'memory_get', 'memory_write', 'memory_delete', 'memory_explain'] as const

/** 文件正文与检索的宿主硬上限，均以 UTF-8 字节计算。 */
export const MEMORY_LIMITS = {
  summaryBytes: 8 * 1024,
  indexBytes: 4 * 1024,
  residentBytes: 16 * 1024,
  detailBytes: 64 * 1024,
  profileFileBytes: 64 * 1024,
  profileTotalBytes: 128 * 1024,
  searchFiles: 1_000,
  searchBytes: 16 * 1024 * 1024,
  searchHits: 10,
  searchOutputBytes: 8 * 1024,
  tokenTarget: 4_096,
  getLines: 200,
  getOutputBytes: 16 * 1024,
} as const

/** 固定加载的记忆文件；详情链接不会触发递归上下文发现。 */
export const RESIDENT_MEMORY_PATHS = [
  'MEMORY.md', 'memory/people/INDEX.md', 'memory/groups/INDEX.md',
] as const

/** 上下文职责与内容来源分别记录，排列顺序不代表授权优先级。 */
export type ContextDocumentKind =
  | 'identity' | 'soul' | 'user' | 'agent-instructions' | 'workspace-instructions'
  | 'memory' | 'people-index' | 'groups-index'

/** 本次执行装配的完整源正文；revision 是原始文件字节的 SHA-256。 */
export interface ContextDocument {
  kind: ContextDocumentKind
  source: 'agent' | 'workspace'
  path: string
  content: string
  revision: string
}

/** 本次执行的内存常驻档案；恢复重新读取当前源文件，不持久化到 Run。 */
export interface AgentContextSnapshot {
  version: 1
  /** 是否已装配记忆能力；普通执行按当前装配为 true；无宿主装配时不可用。 */
  memoryEnabled: boolean
  tokenEstimate?: number
  tokenMeasurement?: 'estimate'
  /** 与正文分别固化的时效解释，不修改文件内容或其 revision。 */
  memoryTimeNotes?: readonly string[]
  documents: readonly ContextDocument[]
  /** 未自动读取工作区规则的策略原因，不包含正文。 */
  diagnostics: readonly string[]
}

/** 仅供宿主装配档案；工作区文档仍受本轮文件读取策略约束。 */
export interface PrepareAgentContextInput {
  agentId: string
  workingDirectory: string | null
  resourceAccess: ResourceAccessSnapshot
  accessMode: 'auto' | 'full'
}

/** 记忆文件摘要；agentId 由宿主目录归属派生，不能通过正文或路径指定。 */
export interface MemoryDocumentSummary {
  agentId: string
  path: string
  revision: string
  bytes: number
  resident: boolean
}

/** 管理界面读取的完整 Markdown 源文件。 */
export interface MemoryDocument extends MemoryDocumentSummary {
  content: string
}

/** 内置常开记忆的只读信息，不提供开关或配置修订。 */
export interface MemoryInfo {
  agentId: string
  /** 有效日记时区，派生自应用 timeZone。 */
  timeZone: string
  limits: typeof MEMORY_LIMITS
}

/** 文件更新必须基于读取到的 revision；null 只允许新建。 */
export interface WriteMemoryDocumentInput {
  path: string
  expectedRevision: string | null
  content: string
}

/** 删除以文件为单位；删除段落通过完整正文更新完成。 */
export interface DeleteMemoryDocumentInput {
  path: string
  expectedRevision: string
}

/** 文件成功提交后的最小结果；不维护记忆条目或历史正文回执。 */
export interface MemoryMutationResult {
  agentId: string
  path: string
  revision: string | null
  result: 'created' | 'updated' | 'unchanged' | 'deleted'
}

/** 可选范围是记忆目录中的文件或固定子目录，不接受绝对路径。 */
export interface SearchMemoryInput {
  query: string
  scope?: 'daily' | 'people' | 'groups' | 'archive'
  type?: 'fact' | 'preference' | 'decision' | 'commitment'
  entity?: string
  from?: string
  to?: string
}

/** 检索只返回定位片段；命中不等于模型已读完整文件。 */
export interface MemorySearchResult {
  matches: Array<{ path: string; line: number; excerpt: string; revision: string; evidence?: 'current' | 'historical' | 'expired' | 'uncertain'; type?: string | null; eventTime?: string | null; confirmedAt?: string | null }>
  scanned: { files: number; bytes: number; scope: string; lastPath: string | null }
  incomplete: boolean
  truncated: boolean
}

/** 按行定位或通过绑定 revision 的游标续读，支持单行超过响应预算的文件。 */
export interface GetMemoryInput {
  path: string
  startLine?: number
  lines?: number
  cursor?: string
  expectedRevision?: string
}

/** 工具读取片段；游标不能跨文件或跨 revision 使用。 */
export interface MemoryFragment {
  path: string
  revision: string
  content: string
  startLine: number
  complete: boolean
  nextCursor: string | null
}
