import type {
  AgentContextSnapshot, DeleteMemoryDocumentInput, GetMemoryInput, MemoryDocument,
  MemoryDocumentSummary, MemoryFragment, MemoryMutationResult, MemorySearchResult,
  MemoryInfo, PrepareAgentContextInput, SearchMemoryInput,
  WriteMemoryDocumentInput,
} from '../domain/memory.js'

/** 受信工具操作门禁；在 Agent 临界区内重新校验 Run、来源和取消状态。 */
export interface MemoryOperationGuard {
  /** 在文件队列内执行，维护校验不得重入同 Agent 文件端口。 */
  validate(): Promise<void>
  signal: AbortSignal
  deadline: string
  maxOutputBytes: number
  /** 仅宿主审核应用携带，避免自身写入被误判为外部编辑。 */
  maintenanceJobId?: string
}

/** Agent 文件上下文与记忆宿主端口；Runtime 不直接扫描或写入数据目录。 */
export interface AgentMemoryPort {
  /** 读取固定档案和常驻记忆并捕获完整正文，不提供关闭开关。 */
  prepare(input: PrepareAgentContextInput): Promise<AgentContextSnapshot>
  /** 返回派生时区和硬上限；首次访问协调后台起点，不创建记忆正文。 */
  getInfo(agentId: string): Promise<MemoryInfo>
  /** 仅返回合法文件的容量与修订摘要，不预载全部详情。 */
  listDocuments(agentId: string): Promise<MemoryDocumentSummary[]>
  /** 显式管理读取全文；缺失文件抛出 MEMORY_NOT_FOUND。 */
  getDocument(agentId: string, path: string): Promise<MemoryDocument>
  /** 工具读取有界片段，游标或预期 revision 不匹配时拒绝拼接。 */
  get(agentId: string, input: GetMemoryInput, guard: MemoryOperationGuard): Promise<MemoryFragment>
  /** 工具检索详情和日记；扫描不完整和结果截断必须显式返回。 */
  search(agentId: string, input: SearchMemoryInput, guard: MemoryOperationGuard): Promise<MemorySearchResult>
  /** guard 缺省仅用于已鉴权的显式管理；工具必须传入门禁。 */
  write(agentId: string, input: WriteMemoryDocumentInput, guard?: MemoryOperationGuard): Promise<MemoryMutationResult>
  /** 按 revision 删除源文件，不建立回收站或隐式清理历史。 */
  delete(agentId: string, input: DeleteMemoryDocumentInput, guard?: MemoryOperationGuard): Promise<MemoryMutationResult>
}

/** 与文件队列共用的维护钩子；不得在钩子内再次进入同 Agent 文件端口。 */
export interface MemoryMutationObserver {
  before(agentId: string, documents: readonly MemoryDocumentSummary[], guard?: MemoryOperationGuard): Promise<void>
  after(agentId: string, documents: readonly MemoryDocumentSummary[], guard?: MemoryOperationGuard): Promise<void>
  /** 首次访问时建立现在的整理起点；已有或损坏的控制状态不能静默重建。 */
  initialize(agentId: string, documents: readonly MemoryDocumentSummary[]): Promise<void>
}
