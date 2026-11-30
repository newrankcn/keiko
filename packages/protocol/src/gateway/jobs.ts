/** 共享业务操作仅持久化整体状态，业务恢复依据不可变参数与实际事实。 */
export type JobStatus = 'queued' | 'running' | 'retry_wait' | 'blocked' | 'succeeded' | 'failed' | 'cancelled'
export type JobJson = null | boolean | number | string | JobJson[] | { [key: string]: JobJson }

/** 查询投影不包含内部参数；result 必须经过受信处理器脱敏。 */
export interface JobSummary {
  id: string
  type: string
  status: JobStatus
  result: JobJson
  executeAt: string
  createdAt: string
  updatedAt: string
}

/** 存储内部记录；args 创建后不可改写，不承担动态检查点职责。 */
export interface BusinessJob extends JobSummary { args: JobJson }
export interface JobListInput { type?: string; status?: JobStatus; before?: string; limit?: number }

/** 同 Job 条件更新；调用方持有单实例锁，失败条件更新不得覆盖新一轮结果。 */
export interface JobStore {
  create(job: BusinessJob): void
  get(id: string): BusinessJob | null
  list(input?: JobListInput): readonly BusinessJob[]
  byType(type: string): readonly BusinessJob[]
  due(now: string, limit: number, after?: Pick<JobSummary, 'executeAt' | 'createdAt' | 'id'>): readonly BusinessJob[]
  transition(id: string, expected: JobStatus, status: JobStatus, result: JobJson, executeAt?: string): boolean
  prune(before: string): void
}

/** 处理器自行定义结果结构、执行准入、恢复与安全取消；共享层不解读业务输出。 */
export interface BusinessJobHandler {
  /** 只有明确允许的业务进入后台扫描，同步删除不会被队列接管。 */
  background?: boolean
  execute(job: BusinessJob): Promise<JobJson>
  settled?(job: BusinessJob): void
  failure(error: unknown): { status: 'failed' | 'blocked' | 'retry_wait'; result: JobJson; executeAt?: string }
  project(job: BusinessJob): JobJson
  available?(job: BusinessJob): boolean
  retry?(job: BusinessJob): Promise<void>
  cancel?(job: BusinessJob): Promise<void>
  recover?(job: BusinessJob): Promise<void>
}

/** 固定目录身份只确认 inode/device，路径必须由宿主从规范 ID 派生。 */
export interface JobDirectoryIdentity { dev: string; ino: string }

/** 预览列出固定清理范围，不冻结运行状态；执行时在准入内重新核验。 */
export interface AgentDeletionPreview {
  agentId: string
  canDelete: boolean
  blockers: string[]
  remove: string[]
  preserve: string[]
  accounts: string[]
  projectIds: string[]
  impactRevision: string
}
export interface DeleteAgentInput { impactRevision: string; idempotencyKey: string }
export interface DeleteAgentResponse { job: JobSummary }

/** 删除前已知的确认范围与事实摘要；不写入提示词、凭据或逐步进度。 */
export interface AgentDeleteArgs {
  version: 1
  agentId: string
  requestKey: string
  impactRevision: string
  definitionDigest: string
  accounts: string[]
  routingDigest: string
  routingAfterDigest: string
  projects: { id: string; digest: string }[]
  agentDirectory: JobDirectoryIdentity
  workspace: JobDirectoryIdentity | null
}

/** 会话删除的固定授权范围；恢复只核对原实体、目录及实际事实，不持久化阶段。 */
export interface SessionDeleteArgs {
  version: 1
  operationId: string
  agentId: string
  sessionId: string
  deletedAt: string
  source: 'manual' | 'history' | 'project'
  /** 删除前固定原实体身份，恢复时不能匹配后续同 ID 的其他实体。 */
  session: { sessionKey: string; createdAt: string }
  /** 实体删除后继续占用创建键，文件清理成功后释放；不保存原始请求键。 */
  creationKeyHashes: string[]
  directory: JobDirectoryIdentity | null
}

/** 渠道消息组清理：会话删除有固定期限，无执行输入按终结时间周期回收。 */
export type ChannelMessagesCleanupArgs =
  | { version: 1; scope: 'session'; agentId: string; sessionId: string; operationId: string; deletedAt: string }
  | { version: 1; scope: 'terminal'; agentId: string }
