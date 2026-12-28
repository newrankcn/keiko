import type { SessionModelStatistics, SessionPerformance } from '../domain/trace.js'
export type { ConversationContextUsage } from '../domain/session.js'
import { assertRunExecutionSessionBinding, isRunTerminalStatus } from '../domain/session.js'
import type { ConversationContextUsage, Message, Run, RunExecutionSnapshot, Session } from '../domain/session.js'
import type { RunQuestion } from '../domain/question.js'
import type { Approval, AuthorizationDecision } from '../domain/approval.js'
import type { AccessMode } from '../domain/agent.js'
import type { MessageCommittedEventData, RunEvent, TypedRunEvent } from '../domain/event.js'
import type { ToolInvocationStatus, ToolResult } from '../domain/tool.js'
export type { ToolFileChange } from '../domain/tool.js'
import type { ConversationRunSource, ToolInvocationRecord } from '../ports/store.js'
import type { SessionCapabilities } from './index.js'

/** 对话内容的稳定展示单元；provisional 只表示尚未提交的模型输出。 */
export type ConversationBlock =
  | { id: string; type: 'text' | 'reasoning'; text: string; messageId?: string; provisional: boolean }
  | { id: string; type: 'tool'; toolCallId: string }
  /** 自动读取可以关联原工具；显式调用和历史事件允许无调用 ID。 */
  | { id: string; type: 'skill'; name: string; bundleId: string; toolCallId?: string }
  /** 运行中追加的正式引导；初始用户输入由 messages 独立展示。 */
  | { id: string; type: 'user'; messageId: string }

/** 工具执行的只读展示数据，不携带 MCP 凭据或扩展运行身份。 */
export interface ConversationToolView {
  toolCallId: string
  parentToolCallId?: string | null
  name: string
  arguments: unknown
  status: ToolInvocationStatus
  result?: ToolResult
  errorCode?: string
  /** 完成事件在 Run 内的序号，用于精确排列顶层及 Code Mode 子调用的成功更新。 */
  finishedEventSeq?: number
  createdAt: string
  updatedAt: string
}

/** 一次 Run 的正式消息、可见过程和事件水位；不作为模型执行输入。 */
export interface ConversationRunView {
  run: Run
  /** 本次启动或中断后接续进入运行的事件时间；不因审批或提问恢复而重置。 */
  executionStartedAt?: string
  /** 历史页的投递快照，当前页还可由队列订阅更新。 */
  reply?: ConversationRunSource['reply']
  messages: readonly Message[]
  origin: RunExecutionSnapshot['origin'] | null
  blocks: readonly ConversationBlock[]
  tools: readonly ConversationToolView[]
  pendingApproval: Approval | null
  /** 当前 Run 的持久化问题及答案；无问题时为空数组。 */
  questions: readonly RunQuestion[]
  pendingQuestion: RunQuestion | null
  compactionAttemptId: string | null
  /** 最后一次失败响应的可见正文；与正式消息分开，成功响应提交后清除。 */
  interruptedText?: string
  /** Pi 当前自动重试的只读状态；不改变 Run 生命周期。 */
  retry?: import('../domain/event.js').ModelRetryEventData | null
  lastEventSeq: number
}

/** 一个 Run 对应一轮可重新生成或继续的回复。 */
export interface ConversationResponseView {
  id: string
  runs: readonly ConversationRunView[]
}

/** 对话页参数；before/after 为服务端签发的双向历史游标，anchorRunId 直接定位目标轮次，limit 按 Run 计数。 */
export interface ConversationPageInput {
  before?: string
  after?: string
  /** 直接定位包含指定 runId 的历史页（与 before/after 互斥）。 */
  anchorRunId?: string
  limit?: number
}

/** HTTP 对话快照可跳过会话统计聚合，仍返回当前配置的上下文窗口。 */
export interface ConversationSnapshotInput extends ConversationPageInput {
  includeStatistics?: boolean
}

/** 单独读取的会话统计，不附带配置窗口、对话历史或执行状态。 */
export interface SessionModelStatisticsResponse extends SessionModelStatistics {
  sessionId: string
}

/** 同一 Agent 库读事务捕获的对话页；runs 按创建顺序排列。 */
export interface ConversationSnapshot {
  sessionId: string
  /** 当前会话模式，用于刷新和多入口提交后校准输入区。 */
  mode: import('../domain/planning.js').SessionMode
  runs: readonly ConversationRunView[]
  activeRunId: string | null
  /** 同一读事务内最新一条公开 Run 事件的数据库记录 ID（无事件时为 "0"），供控制面 WS 续读。 */
  latestRecordId?: string
  nextCursor: string | null
  /** 存在更新方向历史页时返回，用于历史锚点页向最新方向翻页。 */
  prevCursor?: string | null
  /** 当前页是否已到达会话最新一轮；false 时客户端不向尾部叠加实时 SSE。 */
  isLatestPage?: boolean
  capabilities: SessionCapabilities
  contextUsage: ConversationContextUsage
  performance: SessionPerformance
  inputQueue: import('../domain/session-input.js').SessionInputSnapshot
  /** 当前会话优先展示的任务组（active 优先，否则最近 paused，否则 null）。 */
  currentTaskGroup: import('../domain/todo.js').SessionTaskGroup | null
}

/** HTTP 快照的统计投影标记；旧响应不带此标记，沿用原统计语义。 */
export interface ConversationSnapshotResponse extends ConversationSnapshot {
  statisticsIncluded?: false
}

/** 一轮诊断记录。工具保留 Code Mode 父子关系及已记录的授权结果。 */
export interface SessionDiagnosticRun {
  run: Pick<Run, 'id' | 'status' | 'modelTurns' | 'createdAt' | 'updatedAt' | 'effectiveAccessPolicy' | 'errorReason' | 'errorDetails'>
  origin: RunExecutionSnapshot['origin']['kind'] | null
  messages: readonly Pick<Message, 'id' | 'role' | 'content' | 'toolCalls' | 'createdAt'>[]
  reasoning: readonly string[]
  interruptedText?: string
  tools: readonly (Pick<ToolInvocationRecord, 'toolCallId' | 'parentToolCallId' | 'name' | 'status' | 'startedAt' | 'finishedAt' | 'mcpServerId'> & {
    extensionId: string | null
    arguments: unknown
    authorization: Pick<AuthorizationDecision, 'mode' | 'action' | 'source' | 'reasons'> | null
    result: Pick<ToolResult, 'status' | 'output' | 'errorCode' | 'durationMs' | 'isTruncated'> | null
  })[]
}

/** 浏览器下载的版本化会话诊断文件，记录首个导出页读取时的会话设置。 */
export interface SessionDiagnosticExport {
  version: 1
  exportedAt: string
  gatewayVersion: string
  session: Pick<Session, 'id' | 'agentId' | 'projectId' | 'title' | 'status' | 'mode' | 'createdAt' | 'channel'> & {
    workDirectory: string | null
    /** 导出时按当前设置继承的目录。历史 Run 的实际目录只保留于执行内存。 */
    configuredWorkingDirectory: string | null
    permissionMode: AccessMode | null
    effectivePermissionMode: AccessMode | null
    modelId: string | null
  }
  activeRunId: string | null
  runs: readonly SessionDiagnosticRun[]
}

/** 复用对话历史游标，从最新一页向更早历史遍历。每页内部按时间升序。 */
export interface SessionDiagnosticPage extends SessionDiagnosticExport {
  nextCursor: string | null
}

/** 按水位归并事件；终态只接受显式重开，其余迟到事件不改变展示内容。 */
export function reduceConversationEvent(view: ConversationRunView, event: RunEvent): ConversationRunView {
  if (event.runId !== view.run.id || event.seq <= view.lastEventSeq) return view
  const next = { ...view, lastEventSeq: event.seq }
  if (event.type === 'run.reopened') {
    const data = (event as Extract<TypedRunEvent, { type: 'run.reopened' }>).data
    const run: Run = { ...view.run, status: 'pending', errorReason: null, errorDetails: undefined,
      result: null, updatedAt: event.timestamp,
      ...(data.kind === 'edit' ? { modelTurns: 0, effectiveAccessPolicy: undefined } : {}) }
    const interrupted = view.interruptedText?.trim()
    const blocks = interrupted ? [...view.blocks, { id: `${event.runId}:partial:${event.seq}`, type: 'text' as const,
      text: interrupted, provisional: false }] : view.blocks
    return { ...next, run, executionStartedAt: undefined, blocks: data.kind === 'edit' ? [] : blocks,
      messages: data.kind === 'edit' ? view.messages.filter((message) => message.role === 'user') : view.messages,
      tools: data.kind === 'edit' ? [] : view.tools, questions: data.kind === 'edit' ? [] : view.questions,
      pendingQuestion: null, pendingApproval: null, interruptedText: undefined, compactionAttemptId: null, retry: null }
  }
  if (isRunTerminalStatus(view.run.status)) return next
  const typed = event as TypedRunEvent
  switch (typed.type) {
    case 'model.text_delta':
    case 'model.reasoning_delta': {
      if (!typed.data.delta) return next
      const type = typed.type === 'model.text_delta' ? 'text' : 'reasoning'
      const blocks = [...view.blocks]
      const last = blocks.at(-1)
      if (last?.type === type && last.provisional) {
        blocks[blocks.length - 1] = { ...last, text: last.text + typed.data.delta }
      } else {
        blocks.push({ id: `${event.runId}:delta:${event.seq}`, type, text: typed.data.delta, provisional: true })
      }
      return { ...next, blocks }
    }
    case 'model.output_discarded':
      return { ...next, blocks: discardDraft(view.blocks), interruptedText: typed.data.partialText ??
        view.blocks.flatMap((block) => block.type === 'text' && block.provisional ? [block.text] : []).join('') }
    case 'model.retry':
      return { ...next, retry: typed.data.phase === 'auto_retry_start' || typed.data.phase === 'summarization_retry_scheduled' ||
        typed.data.phase === 'summarization_retry_attempt_start' ? typed.data : null }
    case 'model.request_started':
      return view.retry ? { ...next, retry: { ...view.retry, delayMs: undefined } } : next
    case 'message.committed': {
      if (typed.data.message) {
        const message = typed.data.message
        if (message.runId !== event.runId || message.sessionId !== view.run.sessionId || !['assistant', 'user'].includes(message.role)) return next
        if (message.role === 'user') return withUserMessage(next, message)
        return reconcileMessage({ ...next, messages: [...view.messages.filter((prior) => prior.id !== message.id), message] }, message)
      }
      return next
    }
    case 'tool.started': {
      const data = typed.data
      const prior = view.tools.find((tool) => tool.toolCallId === data.toolCallId)
      const tool: ConversationToolView = {
        ...prior, toolCallId: data.toolCallId, parentToolCallId: data.parentToolCallId,
        name: data.name, arguments: data.arguments ?? prior?.arguments,
        status: prior?.status ?? 'pending',
        createdAt: prior?.createdAt ?? event.timestamp, updatedAt: event.timestamp,
      }
      return withTool(next, tool)
    }
    case 'tool.authorization': {
      const data = typed.data
      const prior = view.tools.find((tool) => tool.toolCallId === data.toolCallId)
      // 授权事实标记真正进入分发；意图持久化本身不等于工具已经运行。
      return withTool(next, { ...prior, toolCallId: data.toolCallId,
        parentToolCallId: data.parentToolCallId ?? prior?.parentToolCallId, name: data.toolName,
        arguments: prior?.arguments, status: data.action === 'allow' ? 'running'
          : data.action === 'ask' ? 'waiting_approval' : prior?.status ?? 'pending',
        createdAt: prior?.createdAt ?? event.timestamp, updatedAt: event.timestamp })
    }
    case 'tool.finished': {
      const tool = view.tools.find((item) => item.toolCallId === typed.data.toolCallId)
      return tool ? withTool(next, { ...tool, status: typed.data.status,
        result: typed.data.result ?? tool.result,
        errorCode: typed.data.errorCode, finishedEventSeq: event.seq, updatedAt: event.timestamp }) : next
    }
    case 'approval.requested': {
      const data = typed.data
      const tool = view.tools.find((item) => item.toolCallId === data.toolCallId)
      const waiting = tool ? withTool(next, { ...tool, status: 'waiting_approval' }) : next
      return { ...waiting, run: { ...view.run, status: 'waiting_approval' }, pendingApproval: {
        id: data.approvalId, runId: event.runId, toolCallId: data.toolCallId,
        toolName: data.toolName, toolVersion: data.toolVersion,
        argumentsSummary: data.argumentsSummary, status: 'pending', createdAt: event.timestamp,
        expiresAt: data.expiresAt, authorizationRequest: data.authorizationRequest,
      } }
    }
    case 'question.requested':
    case 'question.resolved': {
      const question = typed.data.question
      const questions = [...view.questions.filter((item) => item.id !== question.id), question]
      const tool = view.tools.find((item) => item.toolCallId === question.toolCallId)
      const updated = tool && question.status === 'pending' ? withTool(next, { ...tool, status: 'waiting_input' }) : next
      return { ...updated, questions, pendingQuestion: question.status === 'pending' ? question : null,
        run: question.status === 'pending' ? { ...view.run, status: 'waiting_input' } : view.run }
    }
    case 'approval.resolved':
    case 'approval.superseded':
      return view.pendingApproval?.id === typed.data.approvalId ? { ...next, pendingApproval: null } : next
    case 'run.status_changed': {
      const { from, to } = typed.data
      return { ...next, run: { ...view.run, status: to },
        ...(to === 'running' && (from === 'pending' || from === 'interrupted') ? { executionStartedAt: event.timestamp } : {}),
        tools: to === 'running'
          ? view.tools.map((tool) => tool.status === 'waiting_approval' || tool.status === 'waiting_input' ? { ...tool, status: 'running' } : tool) : view.tools }
    }
    case 'run.access_policy_changed':
      return { ...next, run: { ...view.run, effectiveAccessPolicy: typed.data.to } }
    case 'context.compacting':
      return { ...next, compactionAttemptId: typed.data.modelAttemptId }
    case 'context.compacted':
    case 'context.compaction_failed':
      return view.compactionAttemptId === typed.data.modelAttemptId ? { ...next, compactionAttemptId: null } : next
    case 'skill.loaded':
      return view.blocks.some((block) => block.type === 'skill' && block.bundleId === typed.data.bundleId && block.name === typed.data.name)
        ? next : { ...next, blocks: [...view.blocks, { id: `${event.runId}:skill:${event.seq}`,
            type: 'skill', name: typed.data.name, bundleId: typed.data.bundleId,
            ...(typed.data.toolCallId ? { toolCallId: typed.data.toolCallId } : {}) }] }
    case 'run.completed':
      return finish(next, { ...view.run, status: 'completed', result: typed.data.result ?? view.run.result })
    case 'run.failed':
      return finish(next, { ...view.run, status: 'failed', errorReason: typed.data.errorReason,
        errorDetails: typed.data.errorDetails })
    case 'run.cancelled':
      return finish(next, { ...view.run, status: 'cancelled', errorReason: typed.data.reason ?? null })
    default:
      return next
  }
}

/** 从事务内正式事实生成视图；仅展示供应商实际返回且成功提交轮次的可见思考。 */
export function projectConversationRun(source: ConversationRunSource, session: Session): ConversationRunView {
  let origin: ConversationRunView['origin'] = null
  try {
    assertRunExecutionSessionBinding(source.run.execution, session)
    origin = source.run.execution.origin
  } catch { /* 无法验证的历史来源不能推断为本地。 */ }
  let view: ConversationRunView = {
    run: { ...source.run, status: 'pending' },
    ...(source.reply ? { reply: source.reply } : {}),
    messages: source.messages, origin,
    blocks: [], tools: [], questions: [], pendingQuestion: null, pendingApproval: null, compactionAttemptId: null, lastEventSeq: 0,
  }
  const messages = new Map(source.messages.map((message) => [message.id, message]))
  for (let index = 0; index < source.events.length; index += 1) {
    const event = source.events[index]!
    // 合并相邻同类型流式增量，避免长回复快照重放产生 O(K^2) 浅拷贝与字符串拼接。
    if (
      (event.type === 'model.text_delta' || event.type === 'model.reasoning_delta') &&
      event.runId === view.run.id &&
      event.seq > view.lastEventSeq &&
      !isRunTerminalStatus(view.run.status)
    ) {
      const deltaType = event.type
      const blockType = deltaType === 'model.text_delta' ? 'text' : 'reasoning'
      let lastSeq = view.lastEventSeq
      let firstNonEmptySeq: number | null = null
      const parts: string[] = []
      let cursor = index
      while (cursor < source.events.length) {
        const candidate = source.events[cursor]!
        if (candidate.type !== deltaType) break
        if (candidate.runId === view.run.id && candidate.seq > lastSeq) {
          lastSeq = candidate.seq
          const chunk = (candidate.data as { delta?: string }).delta
          if (chunk) {
            firstNonEmptySeq ??= candidate.seq
            parts.push(chunk)
          }
        }
        cursor += 1
      }
      index = cursor - 1
      if (parts.length > 0 && firstNonEmptySeq !== null) {
        const combined = parts.length === 1 ? parts[0]! : parts.join('')
        const blocks = [...view.blocks]
        const last = blocks.at(-1)
        if (last?.type === blockType && last.provisional) {
          blocks[blocks.length - 1] = { ...last, text: last.text + combined }
        } else {
          blocks.push({ id: `${view.run.id}:delta:${firstNonEmptySeq}`, type: blockType, text: combined, provisional: true })
        }
        view = { ...view, lastEventSeq: lastSeq, blocks }
      } else if (lastSeq > view.lastEventSeq) {
        view = { ...view, lastEventSeq: lastSeq }
      }
      continue
    }
    if (event.type === 'message.committed') {
      const data = event.data as MessageCommittedEventData
      const message = messages.get(data.messageId ?? data.messageCommit?.messageId ?? '') ?? data.message
      // 快照可能同时持有正文和内联事件；同一次提交只归并一次，避免正文移到工具块之后。
      view = reduceConversationEvent(view, message ? { ...event, data: { ...data, message } } : event)
    } else {
      view = reduceConversationEvent(view, event)
    }
  }
  for (const record of source.tools) {
    const args: unknown = JSON.parse(record.arguments)
    view = withTool(view, { toolCallId: record.toolCallId, parentToolCallId: record.parentToolCallId,
      name: record.name, arguments: args, status: record.status, result: record.result,
      finishedEventSeq: view.tools.find((tool) => tool.toolCallId === record.toolCallId)?.finishedEventSeq,
      errorCode: record.result?.errorCode, createdAt: record.createdAt, updatedAt: record.updatedAt })
  }
  return projectConversationDisplay({ ...view, run: source.run, messages: source.messages, pendingApproval: source.pendingApproval,
    pendingQuestion: isRunTerminalStatus(source.run.status) ? null : view.pendingQuestion,
    blocks: isRunTerminalStatus(source.run.status) ? discardDraft(view.blocks) : view.blocks,
    compactionAttemptId: isRunTerminalStatus(source.run.status) ? null : view.compactionAttemptId,
    retry: isRunTerminalStatus(source.run.status) ? null : view.retry })
}

/** 仅省略已有子调用且已成功的父脚本，保留异常结果及活跃脚本续接 SSE 所需的身份。 */
function projectConversationDisplay(view: ConversationRunView): ConversationRunView {
  const children = new Map<string, ConversationToolView[]>()
  for (const tool of view.tools) {
    if (!tool.parentToolCallId || tool.parentToolCallId === tool.toolCallId) continue
    const group = children.get(tool.parentToolCallId) ?? []
    group.push(tool)
    children.set(tool.parentToolCallId, group)
  }
  const hidden = new Set(view.tools.filter((tool) => tool.name === 'codemode' && tool.status === 'succeeded' && children.has(tool.toolCallId))
    .map((tool) => tool.toolCallId))
  if (!hidden.size) return view

  const blocks: ConversationBlock[] = []
  const seen = new Set<string>()
  const appendTool = (toolCallId: string) => {
    if (seen.has(toolCallId)) return
    seen.add(toolCallId)
    if (hidden.has(toolCallId)) {
      for (const child of children.get(toolCallId) ?? []) appendTool(child.toolCallId)
    } else {
      blocks.push({ id: `${view.run.id}:tool:${toolCallId}`, type: 'tool', toolCallId })
    }
  }
  for (const block of view.blocks) {
    if (block.type === 'tool') appendTool(block.toolCallId)
    else blocks.push(block)
  }
  return { ...view, blocks,
    tools: view.tools.filter((tool) => !hidden.has(tool.toolCallId)).map((tool) =>
      tool.parentToolCallId && hidden.has(tool.parentToolCallId) ? { ...tool, parentToolCallId: null } : tool),
    messages: view.messages.filter((message) => message.role !== 'tool' || !message.toolCallId || !hidden.has(message.toolCallId))
      .map((message) => message.toolCalls?.some((call) => hidden.has(call.toolCallId))
        ? { ...message, toolCalls: message.toolCalls.filter((call) => !hidden.has(call.toolCallId)) } : message),
  }
}

/** 普通 Run 的首条用户消息是初始输入；方案实施 Run 的所有用户消息都是显式引导。 */
function withUserMessage(view: ConversationRunView, message: Message): ConversationRunView {
  const exists = view.messages.some((prior) => prior.id === message.id)
  const messages = exists ? view.messages.map((prior) => prior.id === message.id ? message : prior) : [...view.messages, message]
  const initial = !view.run.planImplementation && messages.find((prior) => prior.role === 'user')?.id === message.id
  return { ...view, messages,
    blocks: initial || view.blocks.some((block) => block.type === 'user' && block.messageId === message.id) ? view.blocks :
      [...view.blocks, { id: message.id, type: 'user', messageId: message.id }] }
}

/** 以正式正文校准已接收片段；工具调用只在完整 assistant 消息提交后形成步骤。 */
function reconcileMessage(view: ConversationRunView, message: Message): ConversationRunView {
  const draft = view.blocks.filter((block) => (block.type === 'text' || block.type === 'reasoning') && block.provisional)
  const text = draft.flatMap((block) => block.type === 'text' ? [block.text] : []).join('')
  let blocks: ConversationBlock[] = view.blocks.map((block) =>
    (block.type === 'text' || block.type === 'reasoning') && block.provisional
      ? { ...block, provisional: false, messageId: message.id } : block)
  if (text !== message.content) {
    blocks = blocks.filter((block) => !(block.type === 'text' && block.messageId === message.id))
  }
  if (message.content && (text !== message.content || !draft.some((block) => block.type === 'text'))) {
    blocks.push({ id: message.id, type: 'text', text: message.content, messageId: message.id, provisional: false })
  }
  let next: ConversationRunView = { ...view, blocks, interruptedText: undefined }
  for (const call of message.toolCalls ?? []) {
    let args: unknown = call.arguments
    try { args = JSON.parse(call.arguments) } catch { /* 正式消息保留原始参数文本。 */ }
    next = withTool(next, { toolCallId: call.toolCallId, name: call.name, arguments: args,
      status: 'pending', createdAt: message.createdAt, updatedAt: message.createdAt })
  }
  return next
}

function withTool(view: ConversationRunView, tool: ConversationToolView): ConversationRunView {
  // 展示快照可能已省略父脚本，后续 SSE 子调用直接接续为独立展示项。
  if (tool.parentToolCallId && !view.tools.some((item) => item.toolCallId === tool.parentToolCallId)) {
    tool = { ...tool, parentToolCallId: null }
  }
  const exists = view.tools.some((item) => item.toolCallId === tool.toolCallId)
  const hasBlock = view.blocks.some((block) => block.type === 'tool' && block.toolCallId === tool.toolCallId)
  return { ...view, tools: exists ? view.tools.map((item) => item.toolCallId === tool.toolCallId ? tool : item) : [...view.tools, tool],
    blocks: tool.parentToolCallId || hasBlock ? view.blocks : [...view.blocks,
      { id: `${view.run.id}:tool:${tool.toolCallId}`, type: 'tool', toolCallId: tool.toolCallId }] }
}

function discardDraft(blocks: readonly ConversationBlock[]): readonly ConversationBlock[] {
  return blocks.filter((block) => !((block.type === 'text' || block.type === 'reasoning') && block.provisional))
}

function finish(view: ConversationRunView, run: Run): ConversationRunView {
  const partial = view.blocks.flatMap((block) => block.type === 'text' && block.provisional ? [block.text] : []).join('')
  return { ...view, run, blocks: discardDraft(view.blocks), pendingApproval: null, pendingQuestion: null, compactionAttemptId: null, retry: null,
    interruptedText: run.status === 'completed' ? undefined : partial || view.interruptedText }
}
