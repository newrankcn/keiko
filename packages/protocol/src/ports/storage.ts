import type { SessionStore } from './store.js'
import type { HistoryBaseline, HistoryBatchInput, HistoryMessage, HistoryNewInput, HistoryPageInput } from '../domain/history.js'
import type { Session, UpdateSessionInput } from '../domain/session.js'
import type { SessionDeleteArgs } from '../gateway/jobs.js'
import type { SessionRunAccessPolicyUpdate } from './access-policy.js'

/** 有限扫描到期归档；按 Agent、时间、ID 组成稳定游标，删除重试交给共享 Job。 */
export interface SessionHistoryScan {
  kind: 'due'
  now: string
  limit: number
  after?: { agentId: string; timestamp: string; sessionId: string }
}

/** 冻结结果中的 Run 仅供取消使用，不授予恢复执行权限。 */
export interface ExpiredSession {
  session: Session
  runIds: readonly string[]
}

/** 数据库角色由打开入口指定，决定其当前 Schema。 */
export type StorageRole = 'global' | 'agent'

/** 全局库只管理共享资源；Session、Run 和 Approval 由各 Agent 库保存并定位。 */
export interface GlobalStoragePort extends Pick<SessionStore,
  | 'createProject' | 'getProject' | 'listProjects' | 'updateProject' | 'deleteProject'
> {}

/** 宿主在统一准入内提供共享删除事实；prepare 必须先持久化 Job，不能在 Agent 事务中调用。 */
export interface SessionDeletionPort {
  find(sessionId: string): SessionDeleteArgs | null
  list(agentId?: string): readonly SessionDeleteArgs[]
  prepare(session: Session, source: SessionDeleteArgs['source'], deletedAt: string): SessionDeleteArgs
  assertCreationKeyUnused(keyHash: string): void
}

/** Agent 库执行实体生命周期的本地事务；文件清理由 Gateway 协调。 */
export interface AgentStoragePort extends Omit<SessionStore,
  | 'createProject' | 'getProject' | 'listProjects' | 'updateProject' | 'deleteProject'
  | 'deleteSession' | 'createRunAtomic' | 'updateSession'
> {
  /** 当前执行权限和会话偏好同事务更新；调用方必须先取得会话权限门禁。 */
  updateSession(id: string, input: UpdateSessionInput, execution?: SessionRunAccessPolicyUpdate): Promise<Session | null>
  /** 原始历史的有限本地投影；Agent 归属和到期由 facade 校验。 */
  historySessions(input: HistoryPageInput): Promise<readonly Session[]>
  historyMessages(input: HistoryBatchInput): Promise<readonly HistoryMessage[]>
  historyNewUsers(input: HistoryNewInput): Promise<readonly HistoryMessage[]>
  historyMessage(sessionId: string, messageId: string): Promise<HistoryMessage | null>
  captureHistoryBaseline(): Promise<HistoryBaseline>
  readonly agentId: string
  /** 仅提交本地 Run、消息身份和事件；调用方须先在统一门禁内完成实体归属和 MCP 准入。 */
  createRunAtomic(
    params: Parameters<SessionStore['createRunAtomic']>[0],
  ): ReturnType<SessionStore['createRunAtomic']>
  /** 已持久化共享 Job 后核验原身份，原子删除实体及创建键绑定；不执行文件操作。 */
  commitSessionDeletion(operation: SessionDeleteArgs): Promise<boolean>
  /** 返回有界候选，不加载消息历史；登记意图前仍在统一准入内核对到期与路由。 */
  scanSessionHistory(input: SessionHistoryScan): Promise<readonly Session[]>
  /** 先持久化共享删除意图，再以本地事务写取消并关闭队列及投递；当前会话不参与。 */
  expireSessionAtomic(sessionId: string, now: string): Promise<ExpiredSession | null>
}

/** Pi 只消费宿主确认的路径；共享设置目录不随 Agent 或 Session 改变。 */
export interface SessionStoragePathResolver {
  agentDirectory(agentId: string): string
  sessionDirectory(agentId: string, sessionId: string): string
  piSettingsDirectory(): string
}
