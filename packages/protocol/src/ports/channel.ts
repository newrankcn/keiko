import type {
  ChannelInboundMessage,
  ChannelInboundRecord,
  ChannelRoute,
  ChannelSentMessage,
  ChannelDeliveryRecord,
} from '../domain/channel.js'
import type { Session } from '../domain/session.js'
import type { Message, Run, RunExecutionSnapshot } from '../domain/session.js'

/** 原子接收时使用的宿主容量限制。 */
export interface ChannelIngressLimits {
  maxQueuedPerSession: number
  maxQueuedGlobal: number
  maxNoRunTerminalPerAccount: number
  maxNoRunTerminalGlobal: number
}

/**
 * 原子接收入站消息所需的全部确定性输入。
 * `newSession` 使用稳定路由 Key 的候选实体；Store 根据当前指针决定是否创建新的 Session 实体。
 */
export interface AcceptChannelInboundInput {
  message: ChannelInboundMessage
  route: ChannelRoute
  newSession: Session
  recordId: string
  receivedAt: string
  limits: ChannelIngressLimits
}

export type AcceptChannelInboundResult =
  | {
      kind: 'persisted'
      record: ChannelInboundRecord
      created: boolean
      /** stop 指令在接收事务内锁定的原目标 Run；重复回调沿用该 ID 续做取消。 */
      commandRunId?: string
    }
  | { kind: 'dropped'; reason: 'CHANNEL_INGRESS_RECORD_LIMIT' }

/** 统一门禁完成容量与 ID 检查后，在目标 Agent 事务中分配本地序号并提交接收事实。 */
export interface ApplyChannelInboundInput extends Omit<AcceptChannelInboundInput, 'limits'> {
  queueLimit: number
  admission: 'accepted' | 'queue_full'
  expectedCurrentSessionId: string | null
  targetSessionId: string | null
}

/** 排重恢复只读取首次接收事实；停止目标从固定取消事件推导。 */
export interface ChannelInboundAcceptance {
  record: ChannelInboundRecord
  commandRunId?: string
}

/** Run 创建成功后确认已在同一事务提交的入站绑定，不补做第二阶段绑定。 */
export interface BindChannelRunInput {
  messageId: string
  sessionId: string
  runId: string
  expectedInput: string
  updatedAt: string
}

/** 尚未创建 Run 的稳定失败结果；关闭统一输入载荷，渠道结果保留首次来源身份。 */
export interface FailChannelInboundInput {
  messageId: string
  outcomeCode: string
  updatedAt: string
  /** 来源不可验证时，原子关闭尚未完成的无 Run 投递。 */
  suppressDelivery?: boolean
}

/** Session 空闲时认领最早 queued 消息所需的当前账号范围。 */
export interface ClaimChannelQueuedInput {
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

/** 渠道生成/恢复的同库一致快照，以事件 ID/seq 标识本次临时正文的生成水位。 */
export interface ChannelRunSnapshot {
  run: Run
  session: Session
  throughEventSeq: number
  /** 与 seq 在同一读事务捕获的公开事件记录 ID，用作出站投影版本。 */
  throughEventId: string
  /** 与调用方已知水位相同时省略正文重读，调用方复用当前内存投影。 */
  messages: readonly Message[]
}

/** 稳定输出身份与生成事件；重复投影只能推进仍未终结消息的事件水位。 */
export interface SaveChannelOutputInput {
  sourceId: string
  kind: ChannelSentMessage['kind']
  key: string
  eventId: string | null
  updatedAt: string
}

/** 回执核对本次发送的事件版本；迟到结果不能覆盖终态或更晚的投影。 */
export interface CompleteChannelDeliveryInput {
  sourceId: string
  messageId: string
  expectedEventId: string | null
  status: 'sending' | 'sent' | 'failed' | 'skipped' | 'cancelled'
  resultCode?: string
  updatedAt: string
}

/** 渠道入站排重、Session FIFO 与 Run 绑定的持久化端口。 */
export interface ChannelMessageStore {
  /** 从现存入站记录枚举账号；已删除会话的有限期排重来源仍参与发现。 */
  listRecordedAccounts(): Promise<readonly ChannelDeliveryAccountKey[]>
  acceptInboundAtomic(input: AcceptChannelInboundInput): Promise<AcceptChannelInboundResult>
  getInboundMessage(
    channelType: string,
    accountId: string,
    externalMessageId: string,
  ): Promise<ChannelInboundRecord | null>
  /** 沿已送达的普通输入事件读取 Run 创建来源；引导及控制事件不参与，卡片回调不得自报来源。 */
  getInboundByRunId(runId: string): Promise<ChannelInboundRecord | null>
  /** 核对持久入站来源；starting 返回 null，已同事务绑定的 processed 返回原 Run ID。 */
  validateRunStartSource(input: {
    session: Session
    runInput: string
    execution: RunExecutionSnapshot
  }): Promise<string | null>
  peekNextQueued(sessionId: string): Promise<ChannelInboundRecord | null>
  listQueuedSessionIds(): Promise<readonly string[]>
  listQueuedSessionIdsForAccount(
    channelType: string,
    accountId: string,
  ): Promise<readonly string[]>
  claimNextQueued(input: ClaimChannelQueuedInput): Promise<ChannelInboundRecord | null>
  /** 确认与 Run 创建同事务提交的入站关联；来源不匹配时拒绝，原消息不存在时返回 null。 */
  bindRunAtomic(input: BindChannelRunInput): Promise<ChannelInboundRecord | null>
  requeueStarting(messageId: string, updatedAt: string): Promise<boolean>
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
  /** 仅读取活动 Run 的创建输入及仍有待发输出的输入，供当前状态投影。 */
  listDeliverySources(): Promise<readonly ChannelInboundRecord[]>
  getRunSnapshot(sourceId: string, knownEventSeq?: number): Promise<ChannelRunSnapshot | null>
  getMainReply(sourceId: string): Promise<ChannelSentMessage | null>
  saveOutput(input: SaveChannelOutputInput): Promise<ChannelSentMessage | null>
  listPendingOutputs(sourceId: string): Promise<readonly ChannelDeliveryRecord[]>
  /** 校验原 Session 和事件版本后持久化 sending，再允许网络操作。 */
  beginSending(sourceId: string, messageId: string, expectedEventId: string | null, updatedAt: string): Promise<boolean>
  completeDeliveryAttempt(input: CompleteChannelDeliveryInput): Promise<boolean>
}
