import type { RunExecutionSnapshot, RunStatus, Session } from './session.js'
import type { GetMemoryInput, MemoryFragment, MemorySearchResult, SearchMemoryInput } from './memory.js'
import type { Project } from './workspace.js'

/** 召回预算集中定义；历史不会复制成另一份记忆数据库。 */
export const HISTORY_LIMITS = { sessions: 100, messages: 2_000, bytes: 2 * 1024 * 1024, messageBytes: 64 * 1024 } as const

/** 宿主根据 Run/管理身份派生；模型输入不能选择 Agent 或 runtimeKey。 */
export interface HistoryAccess {
  agentId: string
  runtimeKey: string | null
  workingDirectory: string | null
  /** 根据本次受信执行配置是否装配记忆派生；管理入口缺省允许，仍核对来源权限。 */
  historyAllowed?: boolean
}

/** 正式历史的最小投影，不包含系统提示、工具正文或 Pi 摘要。 */
export interface HistoryMessage {
  id: string
  sessionId: string
  runId: string
  recordId: string
  role: 'user' | 'assistant'
  content: string | null
  bytes: number
  /** 批次正文预算不足，仅返回扫描位置；续查须重读此消息。 */
  deferred?: boolean
  createdAt: string
  runStatus: RunStatus
  execution: RunExecutionSnapshot | null
}

/** 按 Session 创建顺序、内部 recordId 倒序继续扫描；不代表跨请求快照。 */
export interface HistoryPosition { createdAt: string; sessionId: string; beforeId?: string }
export interface HistoryPageInput { agentId: string; after?: HistoryPosition; limit: number; sessionId?: string }
export interface HistoryBatchInput { sessionId: string; beforeId?: string; limit: number; maxBytes?: number }
/** 自动来源按 recordId 起点查本地新增 user，避免老会话被 Session 新近度淹没。 */
export interface HistoryNewInput { agentId: string; after: Record<string, string>; excludedRunIds: string[]; limit: number; maxBytes?: number }
export interface HistoryBaseline { sessions: Record<string, string>; excludedRunIds: string[] }

/** 只读原始历史端口；门禁必须在实际正文交付前再次校验。 */
export interface HistoryStoragePort {
  /** 历史目录筛选读取当前项目资料，不从 Run 还原旧目录。 */
  getProject(id: string): Promise<Project | null>
  historySessions(input: HistoryPageInput): Promise<readonly Session[]>
  historyMessages(input: HistoryBatchInput): Promise<readonly HistoryMessage[]>
  historyMessage(agentId: string, sessionId: string, messageId: string): Promise<HistoryMessage | null>
  historyNewUsers(input: HistoryNewInput): Promise<readonly HistoryMessage[]>
  captureHistoryBaseline(agentId: string): Promise<HistoryBaseline>
}

export interface HistorySearchInput {
  query: string
  sessionId?: string
  from?: string
  to?: string
  currentWorkspaceOnly?: boolean
  type?: 'fact' | 'preference' | 'decision' | 'commitment'
  entity?: string
  cursor?: string
}
export interface HistoryGetInput {
  sourceRef: string
  cursor?: string
  startLine?: number
  lines?: number
  expectedRevision?: string
}
export interface HistoryMatch {
  source: 'history'
  sourceRef: string
  sessionId: string
  runId: string
  messageId: string
  recordId: string
  role: 'user' | 'assistant'
  createdAt: string
  runStatus: RunStatus
  revision: string
  excerpt: string
  evidence: 'historical'
}
export interface HistorySearchResult {
  matches: HistoryMatch[]
  scanned: { sessions: number; messages: number; bytes: number; excluded: number; oversized: number }
  incomplete: boolean
  truncated: boolean
  nextCursor: string | null
}
export interface HistoryFragment extends Omit<MemoryFragment, 'path'> {
  source: 'history'
  sourceRef: string
  sessionId: string
  runId: string
  messageId: string
  role: 'user' | 'assistant'
  createdAt: string
  runStatus: RunStatus
}
export type RecallGetInput = GetMemoryInput | HistoryGetInput
export interface RecallSearchInput extends SearchMemoryInput {
  sources?: ('files' | 'history')[]
  sessionId?: string
  from?: string
  to?: string
  currentWorkspaceOnly?: boolean
  cursor?: string
}
export interface RecallSearchResult extends Omit<MemorySearchResult, 'matches'> {
  matches: (MemorySearchResult['matches'][number] & { source: 'file' } | HistoryMatch)[]
  history?: HistorySearchResult['scanned']
  nextCursor: string | null
}
export interface MemoryExplainInput { path?: string; sourceRef?: string; expectedRevision?: string; startLine?: number; lines?: number }
export interface MemoryEvidence {
  startLine: number
  title: string
  content: string
  type: 'fact' | 'preference' | 'decision' | 'commitment' | null
  eventTime: string | null
  confirmedAt: string | null
  validUntil: string | null
  applicability: string | null
  status: 'current' | 'historical' | 'expired' | 'uncertain'
  references: string[]
}
export interface MemoryExplanation {
  path?: string
  sourceRef?: string
  revision: string
  retrievedAt: string
  evidence: MemoryEvidence[]
  sources: Array<{ reference: string; available: boolean; reason?: string; fragment?: HistoryFragment }>
  incomplete: boolean
}

/** 管理诊断仅投影现有执行事实；读取/回答引用不证明正确或因果贡献。 */
export interface MemoryRecallAudit {
  runId: string
  calls: Array<{ toolCallId: string; name: string; status: string; query?: string; range: string;
    hits: string[]; reads: string[]; coverage?: unknown; errorCode?: string }>
  answerReferences: Array<{ reference: string; read: boolean }>
  incomplete: boolean
}
