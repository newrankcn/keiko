import { parseChatAttachments } from './attachment.js'
import { RUN_EVENT_TYPES, type RunEventType } from './event.js'
import { parseToolExecutionContext } from './tool-execution-context.js'
import { parseCommandSpans } from './command.js'
import { assertContentReferenceCommand, parseContentReferences } from './content-reference.js'
import { isPlanImplementationTarget } from './planning.js'
import { parseSessionInputQueueState, parseSessionInputRecord, type SessionInputRecord } from './session-input.js'
import { parseTaskGroupStateRecord, TASK_GROUP_STATE_RECORD_TYPE } from './todo.js'
import {
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  isSyntheticContextPrefixEntryId,
  parseConversationContextAnchor,
} from './conversation-context-anchor.js'

/** 内置正文分类固定登记；外部 Custom 使用固定 Pi 类别，保留原始 JSON。 */
export const CUSTOM_ENTRY_RECORD_TYPES = {
  'keiko.run': 'custom.run', 'keiko.host-message': 'custom.host_message',
  'keiko.tool-call.v1': 'custom.tool_call',
  'keiko.tool-result.v1': 'custom.tool_result', 'keiko.user-input': 'custom.user_input',
  'keiko.continuation': 'custom.continuation', 'keiko.resume': 'custom.resume',
} as const
const customKinds: Readonly<Record<string, 'custom' | 'custom_message'>> = {
  'keiko.run': 'custom', 'keiko.host-message': 'custom',
  'keiko.tool-call.v1': 'custom', 'keiko.tool-result.v1': 'custom',
  'keiko.user-input': 'custom_message', 'keiko.continuation': 'custom_message', 'keiko.resume': 'custom_message',
}
const nativeTypes = ['message', 'thinking_level_change', 'model_change', 'usage', 'compaction',
  'session_info', 'context_edit', 'label', 'branch_summary', 'custom', 'custom_message'] as const
export type PiEntryRecordType = `pi.${typeof nativeTypes[number]}` | typeof CUSTOM_ENTRY_RECORD_TYPES[keyof typeof CUSTOM_ENTRY_RECORD_TYPES]
/** 分页逐类读取候选，避免穿过模型增量查找正文。 */
export const PI_ENTRY_RECORD_TYPES: readonly PiEntryRecordType[] = [
  ...nativeTypes.map((type) => `pi.${type}` as const), ...Object.values(CUSTOM_ENTRY_RECORD_TYPES),
]
export const SESSION_INPUT_STATES = ['queued', 'dispatching', 'delivered', 'cancelled', 'failed'] as const
export const SESSION_INPUT_RECORD_TYPES = SESSION_INPUT_STATES.map((state) => `session.input.${state}` as const)
export const TOOL_CONTEXT_RECORD_TYPES = ['tool.execution_context.definition', 'tool.execution_context.dispatch', 'tool.execution_context.authorization'] as const
/** 物理分类与公开事件分类分开；内部记录不占 Run 序号。 */
export type SessionRecordType = RunEventType | PiEntryRecordType | `session.input.${SessionInputRecord['state']}`
  | 'session.input_queue' | 'session.idempotency' | 'session.run_submission' | typeof TASK_GROUP_STATE_RECORD_TYPE
  | typeof CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE | typeof TOOL_CONTEXT_RECORD_TYPES[number]

/** 存储边界接收逻辑类别，并在同一正文快照上生成全部查询投影。 */
export interface SessionRecordEnvelope {
  sessionId: string | null
  runId: string | null
  toolInvocationId?: string | null
  seq: number | null
  type: string
  timestamp: string
  data: unknown
  dataId?: string | null
  entryId?: string | null
  parentEntryId?: string | null
}

/** 从已校验正文生成物理分类和身份；投影不接受独立更新。 */
export function sessionRecordMetadata(record: SessionRecordEnvelope): {
  type: SessionRecordType; dataId: string | null; entryId: string | null; parentEntryId: string | null
} {
  const data = record.data as Record<string, unknown>
  let type = record.type as SessionRecordType
  let dataId: string | null = null
  let entryId: string | null = null
  let parentEntryId: string | null = null
  if (record.type === 'pi.entry' || isPiEntryRecordType(record.type)) {
    entryId = data.id as string
    parentEntryId = data.parentId as string | null
    const customType = data.customType as keyof typeof CUSTOM_ENTRY_RECORD_TYPES
    const known = Object.hasOwn(CUSTOM_ENTRY_RECORD_TYPES, customType) ? CUSTOM_ENTRY_RECORD_TYPES[customType] : undefined
    type = (data.type === 'custom' || data.type === 'custom_message')
      ? known ?? `pi.${data.type}` : `pi.${data.type}` as PiEntryRecordType
    if (customType === 'keiko.user-input') dataId = (data.details as { inputRef: string }).inputRef
  } else if (record.type === 'session.input' || isSessionInputRecordType(record.type)) {
    type = `session.input.${data.state as SessionInputRecord['state']}`
    dataId = data.keyHash as string
  } else if (record.type === 'session.idempotency' || record.type === 'session.run_submission') dataId = data.keyHash as string
  else if (record.type === TASK_GROUP_STATE_RECORD_TYPE) dataId = (data.group as { groupId: string }).groupId
  else if (record.type === CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE) dataId = data.compactionEntryId as string
  else if (record.type === 'tool.execution_context' || isToolContextRecordType(record.type)) {
    type = `tool.execution_context.${data.phase}` as typeof TOOL_CONTEXT_RECORD_TYPES[number]
  } else if (record.type === 'message.committed') dataId = (data.messageCommit as { messageId: string }).messageId
  return { type, dataId, entryId, parentEntryId }
}

/** 只接受固定登记的原生或内置 Custom 类别。 */
export function isPiEntryRecordType(type: string): type is PiEntryRecordType {
  return (PI_ENTRY_RECORD_TYPES as readonly string[]).includes(type)
}
/** 队列状态投影只使用固定五类，不拼接外部输入。 */
export function isSessionInputRecordType(type: string): type is `session.input.${SessionInputRecord['state']}` {
  return (SESSION_INPUT_RECORD_TYPES as readonly string[]).includes(type)
}
/** 内部执行上下文不进入 SSE。 */
export function isToolContextRecordType(type: string): type is typeof TOOL_CONTEXT_RECORD_TYPES[number] {
  return (TOOL_CONTEXT_RECORD_TYPES as readonly string[]).includes(type)
}

/** 校验逻辑记录及已落库投影；分类、身份与正文不一致时封闭存储访问。 */
export function assertSessionRecord(record: SessionRecordEnvelope): void {
  const fail = (path: string): never => { throw Object.assign(new Error(`Invalid stored record ${record.type}: ${path}`), { code: 'STORAGE_CONSISTENCY_ERROR' }) }
  const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  if (!text(record.type) || !text(record.timestamp) || !Number.isFinite(Date.parse(record.timestamp)) || !object(record.data)) fail('envelope')
  const data = record.data as Record<string, unknown>
  if (record.toolInvocationId != null && (!text(record.toolInvocationId) || !text(record.runId) || !text(record.sessionId))) fail('tool invocation envelope')
  if (record.type === 'pi.entry' || isPiEntryRecordType(record.type)) {
    if (!text(record.sessionId) || record.seq !== null || !text(data.id) ||
        isSyntheticContextPrefixEntryId(data.id) ||
        !(data.parentId === null || (text(data.parentId) && !isSyntheticContextPrefixEntryId(data.parentId))) ||
        !(nativeTypes as readonly unknown[]).includes(data.type) || !text(data.timestamp) || !Number.isFinite(Date.parse(String(data.timestamp)))) fail('entry')
    if ((data.type === 'custom' || data.type === 'custom_message') && !text(data.customType)) fail('custom type')
    if (typeof data.customType === 'string' && Object.hasOwn(customKinds, data.customType) && customKinds[data.customType] !== data.type) fail('custom kind')
    if (data.type === 'custom' && data.customType === 'keiko.host-message' && object(data.data) &&
        (data.data.commandSpans !== undefined || data.data.references !== undefined || data.data.attachments !== undefined)) {
      const payload = data.data
      if (payload.role !== 'user' || typeof payload.content !== 'string' || payload.reference !== undefined) fail('inline content owner')
      try {
        const input = payload.content as string
        const spans = parseCommandSpans(input, payload.commandSpans)
        assertContentReferenceCommand(input, parseContentReferences(payload.references, input, spans), spans, parseChatAttachments(payload.attachments, 'sandbox').length)
      } catch { fail('command spans, attachments or content references') }
    }
    if (data.type === 'custom_message' && data.customType === 'keiko.user-input') {
      const details = data.details
      if (!object(details) || details.runId !== record.runId || typeof details.inputRef !== 'string' ||
          !/^[1-9][0-9]*$/.test(details.inputRef) || BigInt(details.inputRef) > 9223372036854775807n) fail('steering identity')
    }
  } else if (record.type === 'tool.execution_context' || isToolContextRecordType(record.type)) {
    if (!text(record.sessionId) || !text(record.runId) || !text(record.toolInvocationId) || record.seq !== null) fail('tool context envelope')
    parseToolExecutionContext(data)
  } else if (record.type === 'session.run_submission') {
    if (!text(record.sessionId) || !text(record.runId) || record.seq !== null || Object.keys(data).length !== 2 ||
        typeof data.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.keyHash) ||
        typeof data.requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.requestHash)) fail('run submission')
  } else if (record.type === 'session.idempotency') {
    if (record.sessionId !== null || record.runId !== null || record.seq !== null ||
        typeof data.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.keyHash) || !text(data.targetSessionId)) fail('idempotency')
  } else if (record.type === TASK_GROUP_STATE_RECORD_TYPE) {
    if (!text(record.sessionId) || record.seq !== null) fail('task group envelope')
    parseTaskGroupStateRecord(data)
  } else if (record.type === CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE) {
    if (!text(record.sessionId) || record.seq !== null) fail('context anchor envelope')
    parseConversationContextAnchor(data)
  } else if (record.type === 'session.input' || isSessionInputRecordType(record.type) || record.type === 'session.input_queue') {
    if (!text(record.sessionId) || record.runId !== null || record.seq !== null) fail('input envelope')
    if (record.type === 'session.input_queue') parseSessionInputQueueState(data)
    else parseSessionInputRecord(data)
  } else if ((RUN_EVENT_TYPES as readonly string[]).includes(record.type)) {
    if (!text(record.sessionId) || !text(record.runId) || !Number.isSafeInteger(record.seq) || Number(record.seq) <= 0) fail('event envelope')
    if (record.type === 'message.committed') {
      const commit = data.messageCommit
      if (!object(commit) || !text(commit.messageId) || !text(commit.sourceRef) ||
          !['user', 'assistant', 'tool'].includes(String(commit.role)) || !text(commit.createdAt)) fail('message commit')
    } else if (data.messageCommit !== undefined) fail('message commit type')
    if (record.type === 'run.created' && data.planImplementation !== undefined &&
        (!isPlanImplementationTarget(data.planImplementation) || data.runId !== record.runId || data.sessionId !== record.sessionId ||
          data.inputRef !== undefined || data.inputSourceRef !== undefined)) fail('plan implementation')
  } else fail('type')
  const metadata = sessionRecordMetadata(record)
  if (record.type !== 'pi.entry' && record.type !== 'session.input' && record.type !== 'tool.execution_context' && record.type !== metadata.type) fail('type projection')
  for (const key of ['dataId', 'entryId', 'parentEntryId'] as const) {
    if (record[key] !== undefined && record[key] !== metadata[key]) fail(key)
  }
}
