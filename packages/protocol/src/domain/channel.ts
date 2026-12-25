import type { ApprovalDecision, ApprovalStatus } from './approval.js'
import type { ImageInputModelError } from './attachment.js'

/** 外部消息渠道支持的稳定对端形态。 */
export type PeerKind = 'direct' | 'group' | 'channel'

/** 对话目标身份：私聊为用户、群聊为群；与本条消息的发送者独立，展示名称不得用于寻址。 */
export interface ChannelPeer {
  kind: PeerKind
  id: string
}

/**
 * 外部私聊历史的归并范围，始终按 Agent 隔离，仅控制私聊会话（群组和频道固定按对端独立会话）。
 * - main：默认不隔离，路由到同一 Agent 的所有渠道、机器人账号和用户的私信汇入同一共享私聊会话。
 * - per-channel-peer：按渠道和用户隔离，同渠道内不同机器人账号之间延续该用户历史。
 * - per-account-channel-peer：按机器人和用户严格隔离，包含渠道类型和机器人账号维度。
 */
export type DmScope =
  | 'main'
  | 'per-channel-peer'
  | 'per-account-channel-peer'

/** 根会话配置；缺失字段由宿主分别解析为内置默认值。 */
export interface SessionRoutingSettings {
  dmScope?: DmScope
  /** 历史代际的自动清退策略；关闭后仍继续已标记过期的清理。 */
  historyCleanup?: Partial<SessionHistoryCleanupSettings>
}

/** 仅归档历史参与清退；保留期从实体创建时间起算，不因任务或投递活动延长。 */
export interface SessionHistoryCleanupSettings {
  enabled: boolean
  retentionDays: number
}

/** 已解析的会话配置，供 Router 使用稳定启动快照。 */
export interface ResolvedSessionRoutingSettings {
  dmScope: DmScope
  historyCleanup: SessionHistoryCleanupSettings
}

/** 未声明会话配置时使用的内置值；宿主不得据此回写配置文件。 */
export const DEFAULT_SESSION_ROUTING_SETTINGS: Readonly<ResolvedSessionRoutingSettings> = {
  dmScope: 'main',
  historyCleanup: { enabled: true, retentionDays: 30 },
}

/** 已通过结构校验的消息身份；所有分支仍须经过宿主访问控制。 */
export interface ChannelInboundBase {
  channelType: string
  accountId: string
  externalMessageId: string
  peer: ChannelPeer
  senderId: string
  occurredAt?: string
}

/**
 * 渠道支持的宿主指令，不交给模型生成回答。
 * 授权用户可在共享会话重置或压缩上下文；stop 仍须匹配活动 Run 的原来源。
 */
export type ChannelCommand = 'new' | 'clear' | 'stop'

/** 入站无需创建任务即能确认的拒绝原因；文案由渠道投递端按码渲染。 */
export type ChannelInboundRejectionReason = 'CHANNEL_INPUT_TOO_LARGE' | 'CHANNEL_IMAGE_CONTROL_UNSUPPORTED' |
  'CHANNEL_IMAGE_BUSY' | 'ATTACHMENT_INVALID' | 'ATTACHMENT_LIMIT_EXCEEDED' | ImageInputModelError

/** 普通输入仅携带图片数量；供应商媒体地址和密钥不进入领域记录。 */
export type ChannelInboundMessage = ChannelInboundBase & (
  | { kind: 'input'; input: string; imageCount?: number }
  | { kind: 'command'; command: ChannelCommand }
  | { kind: 'ignored'; reason: 'CHANNEL_INPUT_EMPTY' | 'CHANNEL_MESSAGE_UNSUPPORTED' }
  | { kind: 'rejected'; reason: ChannelInboundRejectionReason }
)

/** 按原消息内的顺序读取单张图片，仅供已授权且首次受理的回调使用；失败必须明确抛出。 */
export type ChannelInboundImageReader = (index: number, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>

/** 宿主持久化入站结果后的回执；不表示已经向供应商发送回复。 */
export interface ChannelInboundReceipt {
  readonly retainReplyContext: boolean
  /** 尽力通过原入站临时上下文发送的被动提示；finish=true 后不再保留该上下文。 */
  readonly passiveNotice?: string
}

export type ChannelInboundConsumer = (
  message: ChannelInboundMessage,
  /** 连接中断、关闭或换代后失效；存储提交前须复核。 */
  isCurrent?: () => boolean,
  /** 仅在当前回调内有效，不能持久化或从消息正文构造。 */
  readImage?: ChannelInboundImageReader,
) => Promise<ChannelInboundReceipt>

/** 卡片回调的审批请求；身份必须来自已认证渠道，宿主另行核验原始任务发起人。 */
export interface ChannelApprovalRequest {
  channelType: string
  accountId: string
  peer: ChannelPeer
  senderId: string
  approvalId: string
  decision: ApprovalDecision
}

/** 渠道审批处理结果；forbidden 不暴露记录，unavailable 表示本次无法在渠道决策，秘密批准须转控制台。 */
export interface ChannelApprovalResult {
  status: Exclude<ApprovalStatus, 'pending'> | 'forbidden' | 'unavailable'
  /** 身份核验通过后可返回持久化摘要；unavailable 也可携带待控制台审批的上下文。 */
  approval?: ChannelApprovalPrompt
  resolvedAt?: string | null
}

/** 持久化审批前须复核 isCurrent，拒绝断线、关闭或超时后的迟到回调。 */
export type ChannelApprovalConsumer = (
  request: ChannelApprovalRequest,
  isCurrent: () => boolean,
) => Promise<ChannelApprovalResult>

/** 卡片展示所需的审批信息；适配器负责展示限长，秘密审批须引导到控制台查看完整参数。 */
export interface ChannelApprovalPrompt {
  id: string
  toolName: string
  /** 持久化参数摘要；秘密绑定可能是完整快照，不得依据卡片截断内容批准。 */
  argumentsSummary: string
  expiresAt: string
}

/** 已认证连接对应的非敏感供应商身份；传输地址不参与身份比较。 */
export interface ChannelAccountIdentity {
  channelType: string
  accountId: string
  providerAccountId: string
}

/** 本次认证身份须与当前 JSON 配置一致；认证状态仅保留在宿主内存中。 */
export type ChannelIdentityVerifier = (
  identity: ChannelAccountIdentity,
) => Promise<void>

export type ChannelDeliveryMode = 'passive' | 'active' | 'skipped'

/** 单次渠道发送结果；实际失败后宿主将该消息终结，不自动重试。 */
export interface ChannelDeliveryReceipt {
  readonly success: boolean
  readonly mode: ChannelDeliveryMode
  readonly externalReceiptId?: string
  readonly errorCode?: string
}

export type ChannelAccountStatus =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'degraded'
  | 'misconfigured'
  | 'stopped'

/** 适配器公开的非敏感连接状态快照。 */
export interface ChannelAdapterStatus {
  readonly status: ChannelAccountStatus
  readonly lastConnectedAt?: string
  readonly lastErrorCode?: string
  /** 脱敏后的最近连接或认证错误摘要，不含凭据或消息原文。 */
  readonly lastErrorMessage?: string
  readonly lastErrorAt?: string
}

/** 单个渠道账号的连接、接收与投递边界。 */
export interface ChannelAdapter {
  readonly channelType: string
  readonly accountId: string
  start(
    consumer: ChannelInboundConsumer,
    verifyIdentity: ChannelIdentityVerifier,
  ): Promise<void>
  /** 可选候选连接：认证成功后仍关闭所有业务入口，直到宿主提交切换。 */
  prepare?(verifyIdentity: ChannelIdentityVerifier): Promise<void>
  activate?(consumer: ChannelInboundConsumer): void
  beginDrain(): Promise<void>
  deliver(message: ChannelOutboundMessage): Promise<ChannelDeliveryReceipt>
  stop(): Promise<void>
  getStatus(): ChannelAdapterStatus
}

export type ChannelDeliveryPolicy = 'passive_only' | 'active_allowed'

/** 渠道投递共享的稳定寻址与流标识。 */
export interface ChannelOutboundBase {
  channelType: string
  accountId: string
  externalMessageId: string
  peer: ChannelPeer
  messageId: string
  /** 文本主回复和支持被动回复的入站提示可使用原回调；审批等独立主动发送。 */
  replyContext: boolean
  /** 截至当前事件的完整可见文本，而不是单个增量。 */
  content: string
  /** 模型供应商返回的可见推理内容；适配器应在字节预算内优先保留正式正文。 */
  reasoning?: string
}

/** 判别联合从类型层禁止流更新主动推送或未结束的终态回复。 */
export type ChannelOutboundMessage =
  | (ChannelOutboundBase & {
      kind: 'stream_update'
      deliveryPolicy: 'passive_only'
      finish: false
    })
  | (ChannelOutboundBase & {
      kind: 'status'
      deliveryPolicy: ChannelDeliveryPolicy
      finish: boolean
      /** 支持交互审批的适配器可显示卡片，其他适配器沿用 content 提示。 */
      approval?: ChannelApprovalPrompt
    })
  | (ChannelOutboundBase & {
      kind: 'terminal'
      deliveryPolicy: 'active_allowed'
      finish: true
    })

/** 启动配置中的精确 Agent 选择规则；peer 缺省表示账号默认路由。 */
export interface ChannelBinding {
  agentId: string
  match: {
    channel: string
    accountId: string
    peer?: ChannelPeer
  }
  /** 显式覆盖仅作用于该 binding 命中的私信。 */
  session?: {
    dmScope: DmScope
  }
}

/** 入站接收时固化的路由事实；后续不得重新解析 bindings。 */
export interface ChannelRoute {
  channelType: string
  accountId: string
  agentId: string
  peer: ChannelPeer
  baseSessionKey: string
  runtimeKey: string
  /** 私信必填；群组和频道不使用私信归并范围。 */
  dmScope?: DmScope
}

/** 基于已校验配置选路；无法确定唯一 Agent 时抛出稳定路由错误。 */
export interface ChannelRouter {
  resolve(
    channelType: string,
    accountId: string,
    peer: ChannelPeer,
  ): ChannelRoute
}

/** 入站处理与出站发送分居独立消息行，Run 状态由原运行事实提供。 */
export type ChannelIngestStatus = 'queued' | 'starting' | 'processed' | 'ignored' | 'rejected' | 'failed'

/** 渠道账号的持久生命周期；账号 ID 在创建后不可变，退役对象保留供历史来源解析。 */
export interface ChannelAccount {
  channelType: string
  accountId: string
  status: 'active' | 'disabled' | 'retired'
  createdAt: string
  retiredAt: string | null
}

/** 持久化后的渠道入站类型；`text` 承载普通文字和图片输入，控制消息使用独立语义。 */
export type ChannelInboxMessageKind = 'text' | 'session_reset' | 'run_stop'

/** 正式发件箱的业务内容类别；实际正文从引用事实投影，固定提示使用 contentCode。 */
export type ChannelOutboxContentKind = 'final_text' | 'web_final_text' | 'control_notice' | 'approval_prompt' | 'input_failure' | 'interruption_notice'

/** 正式发件状态；unknown 表示网络结果无法确认，必须由人工核对而非自动重发。 */
export type ChannelOutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'cancelled'

/** 新渠道模型的收件事实；排队进度由 session.input 事件维护，原来源字段不可变。 */
export interface ChannelInboxMessage {
  id: string
  seq: number
  channelType: string
  accountId: string
  messageId: string
  messageKind: ChannelInboxMessageKind
  peer: ChannelPeer
  senderId: string | null
  sessionId: string | null
  eventId: string | null
  resultCode: string | null
  receivedAt: string
}

/** 新渠道模型的发件事实；内容版本与尝试身份共同约束迟到回执。 */
export interface ChannelOutboxMessage {
  id: string
  seq: number
  deliveryKey: string
  inboxId: string
  contentKind: ChannelOutboxContentKind
  contentRef: string | null
  contentCode: string | null
  contentVersion: number
  status: ChannelOutboxStatus
  attemptId: string | null
  attemptStartedAt: string | null
  platformReceipt: string | null
  resultCode: string | null
  createdAt: string
  updatedAt: string
}

/** 入站事实的执行视图；路由键从原 Session 读取，Session 删除后不再恢复执行。 */
export interface ChannelInboundRecord extends Omit<ChannelInboxMessage, 'senderId'> {
  senderId: string
  /** 从统一输入或首次受理事实推导，不另存收件状态。 */
  status: ChannelIngestStatus
  /** 仅从已送达的普通队列输入推导创建结果；引导和控制消息不作为 Run 创建来源。 */
  runId: string | null
  /** 统一输入当前版本，供自动引导原子认领；控制操作和已删除会话为 null。 */
  inputRevision: number | null
  agentId: string
  baseSessionKey: string
  runtimeKey: string
  dmScope: DmScope | null
  sessionKey: string
  /** 从统一输入记录或其正式提交正文读取，不在渠道表保存副本。 */
  input: string | null
  /** 待发送的有序附件 ID，仅从统一输入记录投影。 */
  attachmentIds?: readonly string[]
  /** 仅已占队列位置、尚未发布这批图片的普通输入为 true。 */
  channelImagesPending?: true
}

/** Web 主动回复的 source 仅用于寻址，正文由独立的 Web Run 终态提供。 */
export interface ChannelDeliveryRecord {
  message: ChannelOutboxMessage
  source: ChannelInboundRecord
  webReply?: { runId: string; operatorId: string; result: string }
}
