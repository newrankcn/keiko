import { parseImageAttachmentIds, type ImageAttachment } from './attachment.js'
import { assertContentReferenceCommand, parseContentReferences, type ContentReference } from './content-reference.js'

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
  references: readonly ContentReference[]
  runId: string | null
  targetEventRef: string | null
  commitEventRef: string | null
  errorCode: string | null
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
  attachments: readonly ImageAttachment[]
  errorCode: string | null
}

/** 队列更新流的完整有界快照；revision 不占用 Run SSE 序号。 */
export interface SessionInputSnapshot {
  sessionId: string
  revision: number
  pausedReason: SessionInputQueueState['pausedReason']
  inputs: readonly SessionInputView[]
  activeRunId: string | null
}

/** 提交内容与投递方式；客户端不得指定 Run 来源身份。 */
export interface SubmitSessionInput {
  input: string
  attachmentIds?: readonly string[]
  references?: readonly ContentReference[]
}

/** 完整运行时校验队列内容；正文、图片、引用至少一项非空。 */
export function parseSessionInputPayload(value: unknown): Required<SubmitSessionInput> {
  if (!object(value) || typeof value.input !== 'string' ||
      Object.keys(value).some((key) => !['input', 'attachmentIds', 'references'].includes(key))) throw invalid('输入结构无效')
  const attachmentIds = parseImageAttachmentIds(value.attachmentIds)
  const references = parseContentReferences(value.references)
  if (!value.input.trim() && !attachmentIds.length && !references.length) throw invalid('请输入文字、添加图片或引用内容')
  assertContentReferenceCommand(value.input, references)
  return { input: value.input, attachmentIds, references }
}

/** 读取持久记录也必须验证；损坏记录不能被当成新输入重新发送。 */
export function parseSessionInputRecord(value: unknown): SessionInputRecord {
  if (!object(value) || value.version !== 1 || !positive(value.revision) ||
      !['queued', 'dispatching', 'delivered', 'cancelled', 'failed'].includes(String(value.state)) ||
      !['queue', 'steer'].includes(String(value.delivery)) ||
      !hash(value.keyHash) || !hash(value.requestHash) || !date(value.updatedAt) ||
      !nullableString(value.runId) || !reference(value.targetEventRef) || !reference(value.commitEventRef) ||
      !nullableString(value.errorCode) || !(value.finishedAt === null || date(value.finishedAt))) throw corrupt()
  const terminal = value.state === 'delivered' || value.state === 'cancelled'
  if (terminal) {
    if (value.input !== null || !Array.isArray(value.attachmentIds) || value.attachmentIds.length ||
        !Array.isArray(value.references) || value.references.length) throw corrupt()
  } else {
    try { parseSessionInputPayload({ input: value.input, attachmentIds: value.attachmentIds, references: value.references }) }
    catch { throw corrupt() }
  }
  if ((value.state === 'delivered') !== (value.commitEventRef !== null) ||
      (terminal || value.state === 'failed') !== (value.finishedAt !== null) ||
      (value.state === 'failed') !== (value.errorCode !== null) ||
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
  if (!allowed[previous.state].includes(next.state) || next.revision !== previous.revision + 1 ||
      previous.keyHash !== next.keyHash || previous.requestHash !== next.requestHash ||
      (!(previous.state === 'queued' && next.state === 'queued') && !['delivered', 'cancelled'].includes(next.state) &&
        JSON.stringify([previous.input, previous.attachmentIds, previous.references]) !== JSON.stringify([next.input, next.attachmentIds, next.references]))) {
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
