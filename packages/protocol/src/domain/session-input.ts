import { parseChatAttachmentIds, parseImageAttachmentIds, type ChatAttachment } from './attachment.js'
import type { ChannelOutboxStatus, ChannelPeer } from './channel.js'
import { classifyInput, parseCommandSpans, type CommandSpan } from './command.js'
import { assertContentReferenceCommand, assertReferencePositionsPreserved, parseContentReferences, type ContentReference } from './content-reference.js'

/** 外部会话中由 Web 发起的一轮。操作者由宿主认证，目标只引用本会话的真实收件。 */
export interface WebInputOrigin {
  kind: 'web'
  operatorId: string
  targetInboxId?: string
}

/** Web 可以选择的单个同步目标；发送时须按收件引用重新核验身份与路由。 */
export interface WebReplyTarget {
  inboxId: string
  channelType: string
  accountId: string
  peer: ChannelPeer
}

/** Web 回复的独立投递结果，按实际生成回答的 Run 展示。 */
export interface WebReplyStatus extends WebReplyTarget {
  runId: string
  status: ChannelOutboxStatus
}

/** 独立控制指令不接收附件，也没有可同步到渠道的模型回答。 */
export function isStandaloneSessionControlInput(input: string, spans?: readonly CommandSpan[], attachmentCount = 0): boolean {
  return !!classifyInput(input, spans, attachmentCount).control
}

/** 宿主直接完成的命令只有控制回执。带需求的 /plan 仍由 Agent 正常回答。 */
export function canSyncWebReply(input: string, spans?: readonly CommandSpan[]): boolean {
  return !isStandaloneSessionControlInput(input, spans)
}

/** 只校验已认证来源的持久格式，目标归属由存储事务验证。 */
export function isWebInputOrigin(value: unknown): value is WebInputOrigin {
  return object(value) && value.kind === 'web' && typeof value.operatorId === 'string' && !!value.operatorId.trim() &&
    (value.targetInboxId === undefined || typeof value.targetInboxId === 'string' && !!value.targetInboxId.trim()) &&
    Object.keys(value).every((key) => ['kind', 'operatorId', 'targetInboxId'].includes(key))
}

/** Web 与渠道共用的持久输入；未送达记录不进入模型上下文或正式消息历史。 */
export interface SessionInputRecord {
  version: 1
  revision: number
  state: 'queued' | 'dispatching' | 'delivered' | 'cancelled' | 'failed'
  delivery: 'queue' | 'steer'
  keyHash: string
  requestHash: string
  input: string | null
  attachmentIds: readonly string[]
  /** 渠道图片准备中：预分配 ID 已固定，媒体就绪前只能整批发布或取消。 */
  channelImagesPending?: true
  references: readonly ContentReference[]
  /** 用户确认的命令位置，按原文顺序保存。 */
  commandSpans?: readonly CommandSpan[]
  runId: string | null
  targetEventRef: string | null
  commitEventRef: string | null
  errorCode: string | null
  /** 完成合并后的静音截止时间；重领同一输入时沿用，避免重算批次。 */
  channelBatch?: { firstInputRef: string; readyAt: string }
  /** 入队后固定并在送达后保留，供 Run 恢复和主动回复核对。 */
  webOrigin?: WebInputOrigin
  finishedAt: string | null
  updatedAt: string
}

/** 队列暂停是会话控制事实，停止/失败后不自动发送下一条。 */
export interface SessionInputQueueState {
  version: 1
  revision: number
  pausedReason: 'USER_CANCELLED' | 'RUN_FAILED' | 'INPUT_FAILED' | null
  updatedAt: string
}

/** 客户端只读取待发送快照，不接触幂等摘要或内部 Entry。 */
export interface SessionInputView {
  id: string
  revision: number
  state: SessionInputRecord['state']
  delivery: SessionInputRecord['delivery']
  input: string
  references: readonly ContentReference[]
  /** 用户确认的命令位置，按原文顺序保存。 */
  commandSpans?: readonly CommandSpan[]
  attachments: readonly ChatAttachment[]
  errorCode: string | null
  webOrigin?: WebInputOrigin
  /** 排队期间只读展示提交时选定的目标。 */
  replyTarget?: WebReplyTarget
}

/** 队列更新流的完整有界快照；revision 不占用 Run SSE 序号。 */
export interface SessionInputSnapshot {
  sessionId: string
  revision: number
  pausedReason: SessionInputQueueState['pausedReason']
  inputs: readonly SessionInputView[]
  /** 渠道会话近期 Web 任务的实际投递状态，回执独立于执行终态。 */
  replies?: readonly WebReplyStatus[]
  /** 外部会话最近创建的任务；即使两次快照间任务已结束，客户端也可发现新增对话。 */
  latestRunId?: string | null
  activeRunId: string | null
}

/** 提交内容与投递方式；客户端不得指定 Run 来源身份。 */
export interface SubmitSessionInput {
  input: string
  attachmentIds?: readonly string[]
  references?: readonly ContentReference[]
  /** 用户确认的命令位置，按原文顺序保存。 */
  commandSpans?: readonly CommandSpan[]
}

/** 完整运行时校验队列内容；正文、附件、引用至少一项非空。 */
export function parseSessionInputPayload(value: unknown): Required<Omit<SubmitSessionInput, 'commandSpans'>> & Pick<SubmitSessionInput, 'commandSpans'> {
  if (!object(value) || typeof value.input !== 'string' ||
      Object.keys(value).some((key) => !['input', 'attachmentIds', 'references', 'commandSpans'].includes(key))) throw invalid('输入结构无效')
  const attachmentIds = parseChatAttachmentIds(value.attachmentIds)
  const commandSpans = parseCommandSpans(value.input, value.commandSpans)
  const references = parseContentReferences(value.references, value.input, commandSpans)
  if (!value.input.trim() && !attachmentIds.length && !references.length) throw invalid('请输入文字、添加附件或引用内容')
  assertContentReferenceCommand(value.input, references, commandSpans, attachmentIds.length)
  if (attachmentIds.length && isStandaloneSessionControlInput(value.input, commandSpans, attachmentIds.length)) throw invalid('独立指令不能附带附件')
  return { input: value.input, attachmentIds, references, ...(value.commandSpans !== undefined ? { commandSpans } : {}) }
}

/** 读取持久记录也必须验证；损坏记录不能被当成新输入重新发送。 */
export function parseSessionInputRecord(value: unknown): SessionInputRecord {
  if (!object(value) || value.version !== 1 || !positive(value.revision) ||
      !['queued', 'dispatching', 'delivered', 'cancelled', 'failed'].includes(String(value.state)) ||
      !['queue', 'steer'].includes(String(value.delivery)) ||
      !hash(value.keyHash) || !hash(value.requestHash) || !date(value.updatedAt) ||
      !nullableString(value.runId) || !reference(value.targetEventRef) || !reference(value.commitEventRef) ||
      !nullableString(value.errorCode) || !(value.finishedAt === null || date(value.finishedAt)) ||
      (value.webOrigin !== undefined && (!isWebInputOrigin(value.webOrigin) || value.delivery !== 'queue' || value.channelBatch !== undefined)) ||
      (value.channelImagesPending !== undefined && (value.commandSpans !== undefined || value.channelImagesPending !== true || value.state !== 'queued' ||
        value.delivery !== 'queue' || value.webOrigin !== undefined || value.channelBatch !== undefined ||
        !Array.isArray(value.attachmentIds) || !value.attachmentIds.length || !Array.isArray(value.references) || value.references.length !== 0)) ||
      (value.channelBatch !== undefined && (!object(value.channelBatch) ||
        !reference(value.channelBatch.firstInputRef) || value.channelBatch.firstInputRef === null || !date(value.channelBatch.readyAt)))) throw corrupt()
  const terminal = value.state === 'delivered' || value.state === 'cancelled'
  if (terminal) {
    if (value.commandSpans !== undefined || value.input !== null || !Array.isArray(value.attachmentIds) || value.attachmentIds.length ||
        !Array.isArray(value.references) || value.references.length) throw corrupt()
  } else {
    try {
      if (value.channelImagesPending || value.webOrigin || value.channelBatch) parseImageAttachmentIds(value.attachmentIds)
      parseSessionInputPayload({ input: value.input, attachmentIds: value.attachmentIds, references: value.references, commandSpans: value.commandSpans })
    }
    catch { throw corrupt() }
  }
  if ((value.state === 'delivered') !== (value.commitEventRef !== null) ||
      (terminal || value.state === 'failed') !== (value.finishedAt !== null) ||
      (value.state === 'failed' && value.errorCode === null || !['failed', 'cancelled'].includes(String(value.state)) && value.errorCode !== null) ||
      (value.state === 'delivered' || value.state === 'dispatching' && value.delivery === 'steer') !== (value.runId !== null) ||
      (value.delivery === 'steer' && ['dispatching', 'delivered'].includes(String(value.state))) !== (value.targetEventRef !== null) ||
      value.delivery === 'steer' && !['dispatching', 'delivered'].includes(String(value.state))) throw corrupt()
  return value as unknown as SessionInputRecord
}

/** 数据库当前值决定允许的转换，不能采用客户端声称的旧状态。 */
export function assertSessionInputTransition(previous: SessionInputRecord, next: SessionInputRecord): void {
  const allowed: Record<SessionInputRecord['state'], readonly SessionInputRecord['state'][]> = {
    queued: ['queued', 'dispatching', 'cancelled'], dispatching: ['queued', 'delivered', 'failed'],
    failed: ['queued', 'cancelled'], delivered: [], cancelled: [],
  }
  parseSessionInputRecord(next)
  if (previous.state === 'queued' && next.state === 'queued') assertReferencePositionsPreserved(previous.references, next.references)
  if (!allowed[previous.state].includes(next.state) || next.revision !== previous.revision + 1 ||
      previous.keyHash !== next.keyHash || previous.requestHash !== next.requestHash ||
      JSON.stringify(previous.webOrigin) !== JSON.stringify(next.webOrigin) || next.channelImagesPending ||
      (previous.channelImagesPending && next.state !== 'cancelled' && (next.state !== 'queued' ||
        JSON.stringify([previous.input, previous.attachmentIds, previous.commandSpans]) !== JSON.stringify([next.input, next.attachmentIds, next.commandSpans]) || next.references.length !== 0)) ||
      (!(previous.state === 'queued' && next.state === 'queued') && !['delivered', 'cancelled'].includes(next.state) &&
        JSON.stringify([previous.input, previous.attachmentIds, previous.commandSpans, previous.references]) !== JSON.stringify([next.input, next.attachmentIds, next.commandSpans, next.references]))) {
    throw Object.assign(new Error('消息已变化，请刷新后重试'), { code: 'IDEMPOTENCY_CONFLICT' })
  }
}

/** 队列快照版本及暂停原因的存储校验。 */
export function parseSessionInputQueueState(value: unknown): SessionInputQueueState {
  if (!object(value) || value.version !== 1 || !positive(value.revision) || !date(value.updatedAt) ||
      !(value.pausedReason === null || ['USER_CANCELLED', 'RUN_FAILED', 'INPUT_FAILED'].includes(String(value.pausedReason)))) throw corrupt()
  return value as unknown as SessionInputQueueState
}

function object(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }
function hash(value: unknown): boolean { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }
function date(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)) }
function nullableString(value: unknown): boolean { return value === null || typeof value === 'string' && value.length > 0 }
function reference(value: unknown): boolean { return value === null || typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n }
function invalid(message: string): Error { return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' }) }
function corrupt(): Error { return Object.assign(new Error('会话输入记录损坏或版本不支持'), { code: 'STORAGE_CONSISTENCY_ERROR' }) }
