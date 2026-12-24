import type {
  ChannelAccount,
  ChannelInboundImageReader,
  ChannelInboundMessage,
  ChannelInboundRecord,
  ChannelRoute,
  ChannelDeliveryRecord,
  ChannelOutboxMessage,
} from '../domain/channel.js'
import type { Session } from '../domain/session.js'
import type { WebReplyTarget } from '../domain/session-input.js'
import type { Run, RunExecutionSnapshot } from '../domain/session.js'
import type { RunEvent } from '../domain/event.js'

/** 原子接收时使用的宿主容量限制。 */
export interface ChannelIngressLimits {
  maxQueuedPerSession: number
  maxQueuedGlobal: number
  maxNoRunTerminalPerAccount: number
  maxNoRunTerminalGlobal: number
}

/**
 * 原子接收所需的输入；只有排重未命中才解析新路由，已有收件沿原 Session 返回。
 */
export interface AcceptChannelInboundInput {
  message: ChannelInboundMessage
  resolveRoute: () => ChannelRoute | null
  newSessionId: string
  recordId: string
  receivedAt: string
  limits: ChannelIngressLimits
  /** 由驱动为本次回调提供，不持久化至收件。 */
  isCurrent?: () => boolean
  /** 只为首次受理且通过能力、路由和容量校验的图片输入读取媒体。 */
  readImage?: ChannelInboundImageReader
}

export type AcceptChannelInboundResult =
  | {
      kind: 'persisted'
      record: ChannelInboundRecord
      created: boolean
      /** stop 指令在接收事务内锁定的原目标 Run；重复回调沿用该 ID 续做取消。 */
      commandRunId?: string
    }
  | { kind: 'dropped'; reason: 'CHANNEL_INGRESS_RECORD_LIMIT' | 'CHANNEL_ROUTE_INVALID' }

/** 统一门禁完成容量与 ID 检查后，在目标 Agent 事务中分配本地序号并提交接收事实。 */
export interface ApplyChannelInboundInput extends Omit<AcceptChannelInboundInput, 'limits' | 'resolveRoute' | 'newSessionId' | 'isCurrent' | 'readImage'> {
  route: ChannelRoute
  newSession: Session
  queueLimit: number
  admission: 'accepted' | 'queue_full'
  expectedCurrentSessionId: string | null
  targetSessionId: string | null
  /** 首次受理图片时预分配，整批发布前不能认领该输入。 */
  pendingImageIds?: readonly string[]
}

/** 核对已认领的渠道输入和有序附件；已原子绑定时返回原 Run 供幂等校验。 */
export interface ValidateChannelRunStartInput {
  session: Session
  runInput: string
  execution: RunExecutionSnapshot
  inputRef?: string
  inputRevision?: number
  attachmentIds: readonly string[]
}

/** 排重恢复只读取首次接收事实；停止目标从固定取消事件推导。 */
export interface ChannelInboundAcceptance {
  record: ChannelInboundRecord
  commandRunId?: string
}

/** Run 创建成功后确认已在同一事务提交的入站绑定，不补做第二阶段绑定。 */
export interface BindChannelRunInput {
  agentId: string
  messageId: string
  sessionId: string
  runId: string
  expectedInput: string
  updatedAt: string
}

/** 尚未创建 Run 的稳定失败结果；关闭统一输入载荷，渠道结果保留首次来源身份。 */
export interface FailChannelInboundInput {
  agentId: string
  messageId: string
  outcomeCode: string
  updatedAt: string
  /** 来源不可验证时，原子关闭尚未完成的无 Run 投递。 */
  suppressDelivery?: boolean
}

/** Session 空闲时认领最早 queued 消息所需的当前账号范围。 */
export interface ClaimChannelQueuedInput {
  agentId: string
  channelType: string
  accountId: string
  sessionId: string
  updatedAt: string
}

/** 调用方暂停账号入站、认领与投递后，关闭该账号全部待处理记录；已有 Run 保留。 */
export interface AbandonChannelPendingStoreInput {
  channelType: string
  accountId: string
  reason:
    | 'CHANNEL_ACCOUNT_DISABLED'
    | 'CHANNEL_ACCOUNT_REMOVED'
    | 'CHANNEL_ACCOUNT_RECONFIGURED'
  updatedAt: string
}

/** 当前访问规则已撤销的消息集合；Store 必须保持已有 Run 不变。 */
export interface RevokeChannelAccessInput {
  channelType: string
  accountId: string
  messageIds: readonly string[]
  updatedAt: string
}

/** 固化路由的 Agent 已不存在时，结束尚未开始且仍为 queued 的消息。 */
export interface FailChannelQueuedInput {
  channelType: string
  accountId: string
  messageIds: readonly string[]
  outcomeCode: 'AGENT_NOT_FOUND'
  updatedAt: string
}

/** 状态接口所需的账号级非敏感聚合；不得包含 Peer、发送者或正文。 */
export interface ChannelAccountStatistics {
  queuedCount: number
  startingCount: number
  activeRunCount: number
  noRunTerminalCount: number
  pendingDeliveryCount: number
  failedDeliveryCount: number
  abandonedDeliveryCount: number
  interruptedRunCount: number
  waitingApprovalRunCount: number
}

export interface ChannelDeliveryAccountKey {
  channelType: string
  accountId: string
}

/** 当前配置映射到不可变渠道账号注册项；退役账号不得再次复用相同 ID。 */
export interface ConfiguredChannelAccount {
  channelType: string
  accountId: string
  status: Extract<ChannelAccount['status'], 'active' | 'disabled'>
}

/** 启动与在线配置变更时对齐账号注册表，historical 包含旧收件保留期内的身份。 */
export interface SyncChannelAccountRegistryInput {
  configured: readonly ConfiguredChannelAccount[]
  historical: readonly ChannelDeliveryAccountKey[]
  updatedAt: string
}

/** 跨 Agent 消息存储与全局库之间的账号生命周期端口。 */
export interface ChannelAccountRegistryStore {
  listChannelAccounts(): Promise<readonly ChannelAccount[]>
  syncChannelAccountRegistry(input: SyncChannelAccountRegistryInput): Promise<void>
  assertChannelAccountAvailable(channelType: string, accountId: string): void
}

/** 同库读取的执行来源及事件水位；预览从水位之前的增量事件获取正文。 */
export interface ChannelRunSnapshot {
  run: Pick<Run, 'id' | 'sessionId' | 'status' | 'execution'>
  session: Session
  throughEventSeq: number
}

/** 业务事务登记正式内容；调用方从已提交的业务事实导出唯一交付键。 */
export interface SaveChannelOutboxInput {
  inboxId: string
  deliveryKey: string
  contentKind: ChannelOutboxMessage['contentKind']
  contentRef?: string
  contentCode?: string
  updatedAt: string
}

/** 认领的发件及其当前版本；agentId 来自原始收件归属。 */
export interface ChannelDeliveryVersion {
  agentId: string
  inboxId: string
  messageId: string
  contentVersion: number
}

/** 回执必须匹配发送的版本和尝试；未尝试记录只可直接取消或关闭为失败。 */
export interface CompleteChannelDeliveryInput extends ChannelDeliveryVersion {
  attemptId: string | null
  status: Extract<ChannelOutboxMessage['status'], 'sent' | 'failed' | 'unknown' | 'cancelled'>
  platformReceipt?: string
  resultCode?: string
  updatedAt: string
}

/** 渠道入站排重、Session FIFO 与 Run 绑定的持久化端口。 */
export interface ChannelMessageStore extends ChannelAccountRegistryStore {
  /** 从现存入站记录枚举账号；已删除会话的有限期排重来源仍参与发现。 */
  listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]>
  acceptInboundAtomic(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult>
  /** 沿已送达的普通输入事件读取 Run 创建来源；引导及控制事件不参与，卡片回调不得自报来源。 */
  getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null>
  /** 接收后沿已知归属查询，避免重新扫描其他 Agent。 */
  getInboundById(agentId: string, id: string): Promise<ChannelInboundRecord | null>
  /** 核对持久入站来源；starting 返回 null，已同事务绑定的 processed 返回原 Run ID。 */
  validateRunStartSource(input: ValidateChannelRunStartInput): Promise<string | null>
  /** 按已知 Agent 读取统一输入队首；本地输入不是渠道来源。 */
  peekNextQueued(agentId: string, sessionId: string): Promise<ChannelInboundRecord | null>
  claimNextQueued(input: ClaimChannelQueuedInput): Promise<ChannelInboundRecord | null>
  /** 确认与 Run 创建同事务提交的入站关联；来源不匹配时拒绝，原消息不存在时返回 null。 */
  bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null>
  requeueStarting(agentId: string, messageId: string, updatedAt: string): Promise<boolean>
  failBeforeRun(input: FailChannelInboundInput): Promise<ChannelInboundRecord | null>
  listStarting(): Promise<readonly ChannelInboundRecord[]>
  /** 调用方须先暂停账号并检查遗留 starting；各 Agent 库分别事务提交。 */
  abandonPendingAtomic(input: AbandonChannelPendingStoreInput): Promise<void>
  listPendingAccountMessages(
    channelType: string,
    accountId: string,
  ): Promise<readonly ChannelInboundRecord[]>
  revokeAccessAtomic(input: RevokeChannelAccessInput): Promise<void>
  failQueuedAtomic(input: FailChannelQueuedInput): Promise<void>
  getAccountStatistics(
    channelType: string,
    accountId: string,
  ): Promise<ChannelAccountStatistics>
  getGlobalNoRunTerminalCount(): Promise<number>
  /** 各 Agent 库按最早待发序号列出来源，只有预览的活动 Run 排在正式发件之后。 */
  listDeliverySources(): Promise<readonly ChannelInboundRecord[]>
  /** 在当前准入内查询或复核 Web 同步地址；仅使用同一实体会话已创建任务的收件。 */
  webReplyTargets(agentId: string, sessionId: string, operatorId: string, inboxId?: string): readonly WebReplyTarget[]
  getRunSnapshot(agentId: string, runId: string): Promise<ChannelRunSnapshot | null>
  /** 按发件序号升序读取指定收件的待办，省略 limit 时返回全部。 */
  listPendingOutputs(agentId: string, inboxId: string, limit?: number): Promise<readonly ChannelDeliveryRecord[]>
  /** 按所属 Agent、Session、Run 读取正式发件引用；已被后续中断替代的事件视为过期。 */
  getRunDeliveryEvent(agentId: string, sessionId: string, runId: string, eventRef: string): Promise<RunEvent | null>
  /** 校验原 Session、内容版本及同库同账号同 Peer 的发件顺序，成功登记尝试后才允许网络发送。 */
  beginSending(input: ChannelDeliveryVersion, updatedAt: string, isCurrent?: () => boolean): Promise<string | null>
  completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean>
  /** 仅启动时调用；进程内已开始的发送由原尝试自行收口。 */
  recoverDeliveryAttempts(updatedAt: string): Promise<void>
}
