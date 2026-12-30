import { QuestionSummary } from './QuestionSummary.js'
import { RunFileChanges } from './RunFileChanges.js'
import { RunPlanCard } from './RunPlanCard.js'
import { collectRunPlanChanges } from '../../models/conversation/run-plans.js'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { isRunTerminalStatus, type ContentReference, type Message, type Run, type WebReplyStatus, type WebReplyTarget } from '@keiko/protocol/domain'
import { replyTargetLabel } from '../../models/conversation/channel-replies.js'
import type { ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'
import { Activity, BookOpen, Check, Copy, Loader2, Pencil, Play, RefreshCw, Send } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { PromptEditor } from './PromptEditor.js'
import type { CommandSpan } from '@keiko/protocol/domain'
import { Trace } from '../../ui/trace.js'
import { buildConversationRenderItems, collectRunReports } from '../../models/conversation/conversation-timeline.js'
import type { ConversationProcessItem } from '../../models/conversation/conversation-timeline.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { ApprovalActionArea } from './ApprovalActionArea.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'
import { UserMessageContent } from './ContentReferences.js'
import { MessageAttachments, SessionFileCards } from './MessageAttachments.js'
import { ReplyHeading, RunReplyProgress, UserMessageBubble } from './ConversationMessageLayout.js'
import { ToolExecutionItem } from './ToolExecutionItem.js'
import { ToolDuration } from './ToolDuration.js'
import { ScrollFade } from '../../ui/scroll-fade.js'
import { collectToolCalls, createToolGroupDisplayController, filterVisibleToolCalls, formatSkillTitle, presentToolGroup, type ToolGroupDisplayInput, type ToolGroupPresentation } from '../../models/conversation/tool-presentation.js'

const localTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

function formatLocalTime(timestamp: string): string {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? timestamp : localTimeFormatter.format(date)
}

/** 思考摘要默认收起，仅在用户展开后挂载正文节点。 */
const ReasoningTrace = memo(function ReasoningTrace({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return <Trace label="思考摘要" icon={BookOpen} open={open} onOpenChange={setOpen} contentClassName="py-1 pl-5">
    {open && <div className="max-h-[30rem] overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-3 leading-6">{text}</div>}
  </Trace>
})

/** 无对应 read 的显式或历史技能事件不提供虚构的工具详情。 */
function LoadedSkillTrace({ name }: { name: string }) {
  return <div title={name} className="flex items-center gap-2 px-2 py-1.5 text-[12px] text-muted-foreground">
    <BookOpen aria-hidden="true" className="size-3.5 shrink-0" />已加载 {formatSkillTitle(name)} 技能
  </div>
}

/** 仅对折叠过程组顶行的普通运行态切换做固定窗口合并；切会话或卸载时立即清理定时器。 */
function useStabilizedToolGroup(input: ToolGroupDisplayInput, resetKey: string): ToolGroupPresentation {
  const controller = useMemo(
    () => createToolGroupDisplayController(input),
    // 仅在会话或过程组身份变更时重建控制器，保留同组内跨渲染的合并窗口。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resetKey],
  )
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  useEffect(() => {
    controller.update(input)
  }, [controller, input])
  useEffect(() => () => controller.cancel(), [controller])
  return snapshot
}

/** 连续步骤按实际展示的调用归组；正文增量不重新计算未变化的过程组。 */
const ProcessGroup = memo(function ProcessGroup({ items, allTools, skillReads, active, resetKey, sessionId }: {
  items: readonly ConversationProcessItem[]; allTools: readonly ConversationToolView[]; skillReads: ReadonlyMap<string, string>; active: boolean; resetKey: string; sessionId: string
}) {
  const [open, setOpen] = useState(false)
  const tools = useMemo(() => items.flatMap((item) => item.type === 'tool' ? [item.tool] : []), [items])
  const loadedSkills = useMemo(() => items.filter((item) => item.type === 'skill').length, [items])
  const displayInput = useMemo<ToolGroupDisplayInput>(
    () => ({ tools, allTools, active, skillReads, loadedSkills }),
    [tools, allTools, active, skillReads, loadedSkills],
  )
  const stabilized = useStabilizedToolGroup(displayInput, resetKey)
  const first = items[0]
  if (items.length === 1 && first?.type === 'reasoning') return <ReasoningTrace text={first.text} />
  if (items.length === 1 && first?.type === 'skill') return <LoadedSkillTrace name={first.name} />

  const live = presentToolGroup(tools, allTools, active, {
    skillReads,
    loadedSkills,
    preferredToolCallId: stabilized.current?.toolCallId,
  })
  const { visible } = live
  const only = visible[0]
  // 成功脚本只有一个子步骤时，与省略包装的历史快照一样展示该行。
  if (items.length === 1 && first?.type === 'tool' && visible.length === 1 && only &&
      (only.toolCallId === first.tool.toolCallId || first.tool.status === 'succeeded' && !live.risk)) {
    return <ToolExecutionItem tool={only} skillName={skillReads.get(only.toolCallId)} active={active} sessionId={sessionId} />
  }
  const immediate = !active ||
    live.risk !== stabilized.risk ||
    live.current?.status === 'waiting_approval' ||
    live.current?.status === 'waiting_input' ||
    stabilized.current?.status === 'waiting_approval' ||
    stabilized.current?.status === 'waiting_input'
  const header = immediate ? live : stabilized
  const renderedCalls = new Set<string>()
  const hasTools = visible.length > 0
  return <Trace label={header.label} icon={hasTools ? Activity : BookOpen}
    description={header.target} descriptionTooltip={header.targetTooltip}
    compact={hasTools} open={open} onOpenChange={setOpen}
    running={header.current?.status === 'running'}
    tone={header.risk === 'failed' ? 'error' : header.risk || header.current?.status === 'waiting_approval' ? 'warning' : undefined}
    trailing={<>
      {header.risk && <span className={header.risk === 'failed' ? 'shrink-0 text-destructive' : 'shrink-0 text-warning'}>
        {header.risk === 'unknown' ? '结果未知' : '有失败'}
      </span>}
      {!open && header.current?.status === 'running' && <ToolDuration key={header.current.toolCallId} tool={header.current} active={active} />}
    </>}>
    {open && <ScrollFade className="mt-1 max-h-80 border-l border-border/70 pl-3" contentClassName="space-y-0.5">
      {hasTools && <p className="px-2 py-1 text-[11px] tabular-nums">{visible.length} 次调用</p>}
      {items.map((item) => {
        if (item.type === 'reasoning') return <ReasoningTrace key={item.id} text={item.text} />
        if (item.type === 'skill') return <LoadedSkillTrace key={item.id} name={item.name} />
        return filterVisibleToolCalls(collectToolCalls([item.tool], allTools)).flatMap((tool) => {
          if (renderedCalls.has(tool.toolCallId)) return []
          renderedCalls.add(tool.toolCallId)
          return <ToolExecutionItem key={tool.toolCallId} tool={tool} skillName={skillReads.get(tool.toolCallId)} active={active} sessionId={sessionId} />
        })
      })}
    </ScrollFade>}
  </Trace>
}, (previous, next) => previous.active === next.active && previous.resetKey === next.resetKey && previous.sessionId === next.sessionId && previous.allTools === next.allTools &&
  previous.skillReads.size === next.skillReads.size && [...previous.skillReads].every(([id, name]) => next.skillReads.get(id) === name) &&
  previous.items.length === next.items.length && previous.items.every((item, index) => {
    const other = next.items[index]
    if (!other || item.id !== other.id) return false
    if (item.type === 'reasoning') return other.type === 'reasoning' && item.text === other.text
    if (item.type === 'skill') return other.type === 'skill' && item.name === other.name
    return other.type === 'tool' && item.tool === other.tool
  }))

/** 原位编辑正文、引用和附件；取消保留正式记录，失败保留草稿，重复提交由同步锁拦截。 */
const EditableUserMessage = memo(function EditableUserMessage({ message, onResend, disabled }: {
  message: Message
  onResend?: (input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], attachmentIds: readonly string[]) => Promise<boolean>
  disabled: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [attachments, setAttachments] = useState(message.attachments ?? [])
  const [tags, setTags] = useState<readonly CommandSpan[]>(message.commandSpans ?? [])
  const [references, setReferences] = useState<readonly ContentReference[]>(message.references ?? [])
  const [sending, setSending] = useState(false)
  const inFlight = useRef(false)
  useEffect(() => { if (!onResend) setEditing(false) }, [onResend])
  const resend = async () => {
    if (!onResend || disabled || inFlight.current || (!draft.trim() && !attachments.length && !references.length)) return
    inFlight.current = true
    setSending(true)
    try { if (await onResend(draft, references, tags, attachments.map((item) => item.id))) setEditing(false) }
    finally { inFlight.current = false; setSending(false) }
  }
  return <>
    <UserMessageBubble editing={editing} referenceSource>
      <MessageAttachments sessionId={message.sessionId} attachments={editing ? attachments : message.attachments} disabled={sending || disabled}
        onRemove={editing ? (id) => setAttachments((current) => current.filter((item) => item.id !== id)) : undefined} />
      {editing ? <>
        <PromptEditor autoFocus label="编辑最后一条用户消息" input={draft} tags={tags} disabled={sending || disabled}
          references={references}
          onChange={(input, spans, refs) => { setDraft(input); setTags(spans); setReferences(refs) }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !sending) setEditing(false)
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void resend() }
          }} />
        <p className="text-[11px] text-muted-foreground">重新生成将替换本轮回答；已执行的操作会保留。</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={sending} onClick={() => setEditing(false)}>取消</Button>
          <Button size="sm" disabled={disabled || sending || (!draft.trim() && !attachments.length && !references.length)} onClick={() => void resend()}>
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}保存并重新发送
          </Button>
        </div>
      </> : <UserMessageContent input={message.content} commandSpans={message.commandSpans} references={message.references} referenceSource />}
    </UserMessageBubble>
    {onResend && !editing && <button type="button" disabled={disabled} onClick={() => {
      setAttachments(message.attachments ?? []); setDraft(message.content); setTags(message.commandSpans ?? []); setReferences(message.references ?? []); setEditing(true)
    }}
      className="mt-1 flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50">
      <Pencil className="h-3 w-3" />编辑消息
    </button>}
  </>
})

/** 每段正文及工具保留所属 Run，确保文件链接、审批与执行状态使用真实来源。 */
const ConversationRunContent = memo(function ConversationRunContent({ view, onOpenFile }: {
  view: ConversationRunView; onOpenFile: (href: string, run: Run) => void
}) {
  const { blocks, tools, questions, messages, interruptedText, run } = view
  const { items, skillReads } = useMemo(() => buildConversationRenderItems({ blocks, tools, questions }), [blocks, tools, questions])
  const messageById = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  const reports = useMemo(() => collectRunReports(tools), [tools])
  const openFile = useCallback((href: string) => onOpenFile(href, run), [onOpenFile, run])
  const interrupted = run.status === 'failed' || run.status === 'cancelled' ? interruptedText : undefined
  const active = !isRunTerminalStatus(run.status) && run.status !== 'interrupted'
  // 首个正文块之前不留空节点，确保服务端受理不额外撑高等待气泡。
  if (!items.length && !interrupted && !reports.length) return null
  return <div data-conversation-segment={run.id} className="space-y-3">
    {items.map((item) => {
      switch (item.type) {
        case 'text': return <MarkdownContent referenceSource wideBlocks key={item.block.id}
          text={item.block.text} provisional={item.block.provisional} onOpenFile={openFile} />
        case 'user': {
          const message = messageById.get(item.messageId)
          return <div key={item.id} className="@container ml-auto flex w-[85%] flex-col items-end">
            {message && <EditableUserMessage message={message} disabled />}
            <span className="mt-1 text-[11px] text-muted-foreground">引导消息</span>
          </div>
        }
        case 'question': return <QuestionSummary key={item.id} question={item.question} />
        case 'process': return <ProcessGroup key={item.id} resetKey={`${run.sessionId}:${run.id}:${item.id}`} sessionId={run.sessionId} items={item.items} allTools={tools} skillReads={skillReads} active={active} />
      }
    })}
    {interrupted && <div className="space-y-1">
      <MarkdownContent referenceSource wideBlocks text={interrupted} onOpenFile={openFile} />
      <p className="text-[11px] text-muted-foreground">回复中断，以上为已保存的部分内容。</p>
    </div>}
    {reports.length > 0 && <section aria-label="生成的文件" className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">生成的文件</p>
      <SessionFileCards sessionId={run.sessionId} files={reports} />
    </section>}
  </div>
})

const replyLabels: Record<WebReplyStatus['status'], string> = {
  pending: '等待同步', sending: '同步中', sent: '已同步至', failed: '同步失败', cancelled: '同步已取消', unknown: '同步结果未知',
}

/** 已完成的历史直接复用原视图；继续执行仍在同一 Run 中更新。 */
export const ConversationRun = memo(function ConversationRun({ view, agentName, hideApproval, onApprovalResolved, onOpenFile, onOpenFileChange,
  onImplementPlan, onResend, onContinue, onReply, reply, editDisabled = false, highlighted = false }: {
  reply?: WebReplyStatus
  onReply?: (target: WebReplyTarget) => void
  view: ConversationRunView; agentName: string; hideApproval: boolean; onApprovalResolved: () => void
  onOpenFile: (href: string, run: Run) => void
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
  onImplementPlan?: (planId: string, run: Run) => Promise<boolean>
  onResend?: (run: Run, input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], attachmentIds: readonly string[]) => Promise<boolean>
  onContinue?: (run: Run) => Promise<boolean>
  editDisabled?: boolean
  highlighted?: boolean
}) {
  const { run, origin } = view
  const [copied, setCopied] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const continuePending = useRef(false)
  const resend = useCallback((input: string, references: readonly ContentReference[], commandSpans: readonly CommandSpan[], attachmentIds: readonly string[]) =>
    onResend?.(run, input, references, commandSpans, attachmentIds) ?? Promise.resolve(false), [onResend, run])
  const hasReply = view.blocks.some((block) => block.type === 'text' && /\S/.test(block.text))
  const retryResponse = Boolean(onContinue && run.status === 'failed' && !view.interruptedText?.trim() && !hasReply && !view.tools.length)
  const continueResponse = async () => {
    if (!onContinue || editDisabled || continuePending.current) return
    continuePending.current = true
    setContinuing(true)
    try { await onContinue(run) } finally { continuePending.current = false; setContinuing(false) }
  }
  const userMessages = useMemo(() => view.messages.filter((message) => message.role === 'user'), [view.messages])
  const containsSteering = userMessages.length > 1 || Boolean(run.planImplementation)
  const inlineUsers = containsSteering ? new Set(view.blocks.flatMap((block) => block.type === 'user' ? [block.messageId] : [])) : null
  const users = inlineUsers ? userMessages.filter((message) => !inlineUsers.has(message.id)) : userMessages
  const { status } = run
  const isGenerating = status === 'pending' || status === 'running' || status === 'cancelling'
  const source = origin?.kind === 'web'
    ? `Web · ${origin.operatorId}`
    : origin?.kind === 'local'
      ? 'Web'
      : origin?.kind === 'automation'
        ? `自动化 · ${origin.source === 'manual' ? '手动触发' : '定时触发'}`
        : origin?.kind === 'channel'
          ? `${origin.channelType} · ${origin.accountId} · ${origin.peer.kind}:${origin.peer.id}`
          : null
  const terminal = isRunTerminalStatus(run.status)
  const planChanges = useMemo(() => collectRunPlanChanges({ run, tools: view.tools }), [run, view.tools])
  const runViews = useMemo(() => [view], [view])
  const copy = async () => {
    const text = [...view.blocks.flatMap((block) => block.type === 'text' ? [block.text] : []), view.interruptedText].filter(Boolean).join('\n\n')
    try { await navigator.clipboard.writeText(text); setCopied(true) } catch { setCopied(false) }
  }
  return <article
    data-conversation-run={run.id}
    className={`space-y-5 transition-shadow ${highlighted ? 'rounded-2xl bg-primary/[0.04] p-3 ring-2 ring-primary/40' : ''}`}
  >
    {users.map((message, index) => <div key={message.id} className="@container ml-auto flex w-[85%] flex-col items-end">
      <EditableUserMessage message={message} onResend={onResend && !containsSteering && index === users.length - 1 ? resend : undefined} disabled={editDisabled} />
      <div className="mt-1 max-w-full break-all text-right text-[11px] text-muted-foreground">
        {source && `${source} · `}{formatLocalTime(message.createdAt)}
        {onReply && origin?.kind === 'channel' && <button type="button" disabled={editDisabled} className="ml-2 text-foreground hover:underline disabled:opacity-50"
          onClick={() => onReply({ inboxId: origin.inboundMessageId, channelType: origin.channelType, accountId: origin.accountId, peer: origin.peer })}>回复</button>}
      </div>
    </div>)}
    <div data-reference-message="" className="space-y-2">
      <ReplyHeading agentName={agentName} time={formatLocalTime(run.createdAt)}>
        {reply && <span role="status" className="min-w-0 truncate text-[11px] font-normal text-muted-foreground" title={replyTargetLabel(reply)}>
          {replyLabels[reply.status]} {replyTargetLabel(reply)}
        </span>}
      </ReplyHeading>
      <div className="min-w-0 space-y-3 pl-7">
        <ConversationRunContent view={view} onOpenFile={onOpenFile} />
        {view.pendingApproval && !hideApproval && <ApprovalActionArea approval={view.pendingApproval} onResolved={onApprovalResolved} />}
        {view.run.status === 'failed' && <div className="space-y-2 rounded-2xl border border-destructive/30 bg-destructive-muted p-3.5 text-[12px] text-destructive">
          <div className="font-medium">
            {view.run.errorReason === 'MAX_TURNS_EXCEEDED'
              ? '任务已达到轮数上限'
              : view.run.errorReason && ['TOOL_OUTCOME_UNKNOWN', 'CODEMODE_INTERRUPTED', 'AUTOMATION_RUN_BLOCKED', 'AUTOMATION_RUN_TIMEOUT'].includes(view.run.errorReason)
                ? formatErrorCode(view.run.errorReason).title
                : '任务执行异常终止'}
          </div>
          {view.run.errorReason === 'MAX_TURNS_EXCEEDED' && <div>
            可在当前会话发送消息继续任务。
          </div>}
          <div className="break-all font-mono">{view.run.errorReason}</div>
          {view.run.errorReason && <div>{formatErrorCode(view.run.errorReason).detail}</div>}
          <div className="break-all select-text">任务 ID：{view.run.id}</div>
          {view.run.errorDetails && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-background/60 p-2.5 text-[11px] select-text">{view.run.errorDetails}</pre>}
        </div>}
        {view.run.status === 'cancelled' && <p className="text-[12px] text-muted-foreground">任务已停止{onContinue ? '，可继续对话' : ''}。</p>}
        {onContinue && <Button
          size="sm"
          variant={view.run.status === 'failed' && (view.run.errorReason === 'TOOL_OUTCOME_UNKNOWN' || view.run.errorReason === 'CODEMODE_INTERRUPTED') ? 'default' : 'outline'}
          disabled={editDisabled || continuing}
          onClick={() => void continueResponse()}
        >
          {continuing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : retryResponse
            ? <RefreshCw className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {continuing ? '正在接续…' : retryResponse ? '重试' : '继续对话'}
        </Button>}
        {view.retry && isGenerating && <div role="status" className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>请求异常，正在自动重试{view.retry.attempt !== undefined ? `（${view.retry.attempt}${view.retry.maxAttempts !== undefined ? `/${view.retry.maxAttempts}` : ''}）` : ''}
            {view.retry.delayMs ? `，等待 ${Math.ceil(view.retry.delayMs / 1000)} 秒` : ''}</span>
        </div>}
        {terminal && <RunFileChanges views={runViews} onOpenFileChange={onOpenFileChange} />}
        {planChanges.map((change) => <RunPlanCard key={change.plan.id} change={change}
          onPreview={() => onOpenFile(change.plan.href, run)}
          onImplement={onImplementPlan ? () => onImplementPlan(change.plan.id, run) : undefined} />)}
        {isGenerating && <RunReplyProgress status={status} startedAt={view.executionStartedAt ?? run.createdAt} />}
        {terminal && (hasReply || view.interruptedText?.trim()) &&
          <button type="button" onClick={() => void copy()} onMouseLeave={() => setCopied(false)}
            className="flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50">
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? '已复制' : '复制回复'}
          </button>}
      </div>
    </div>
  </article>
})
