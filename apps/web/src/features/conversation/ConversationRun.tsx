import { QuestionSummary } from './QuestionSummary.js'
import { RunFileChanges } from './RunFileChanges.js'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ContentReference, Message, Run, WebReplyStatus } from '@keiko/protocol/domain'
import { replyTargetLabel } from '../../models/conversation/channel-replies.js'
import type { ConversationResponseView, ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'
import { BookOpen, Check, Copy, Loader2, Pencil, Play, RefreshCw, Send } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { Textarea } from '../../ui/textarea.js'
import { Trace } from '../../ui/trace.js'
import { buildConversationRenderItems } from '../../models/conversation/conversation-timeline.js'
import type { ConversationProcessItem } from '../../models/conversation/conversation-timeline.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { ApprovalActionArea } from './ApprovalActionArea.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'
import { ContentReferenceCards, MessageReferences } from './ContentReferences.js'
import { MessageImages } from './MessageImages.js'
import { ToolExecutionItem } from './ToolExecutionItem.js'
import { ToolDuration } from './ToolDuration.js'
import { ScrollFade } from '../../ui/scroll-fade.js'
import { collectToolCalls, getToolRisk, presentToolGroup } from '../../models/conversation/tool-presentation.js'

/** 脚本已有真实子调用时仅展示子调用；无子调用的脚本保留自身输出与错误。 */
function visibleToolCalls(tools: readonly ConversationToolView[], all: readonly ConversationToolView[]) {
  const calls = collectToolCalls(tools, all)
  const parents = new Set(calls.filter((tool) => tool.parentToolCallId !== tool.toolCallId).map((tool) => tool.parentToolCallId))
  return calls.filter((tool) => tool.name !== 'codemode' || !parents.has(tool.toolCallId))
}

function ReasoningTrace({ text }: { text: string }) {
  return <Trace label="思考摘要" icon={BookOpen} contentClassName="py-1 pl-5">
    <div className="max-h-[30rem] overflow-y-auto overscroll-contain whitespace-pre-wrap break-words border-l-2 border-border pl-3 leading-6">{text}</div>
  </Trace>
}

/** 连续工具按实际展示的调用归组，按原事件顺序去重。隐藏的脚本父调用仍参与风险判断。 */
function ProcessGroup({ items, view }: { items: readonly ConversationProcessItem[]; view: ConversationRunView }) {
  const [open, setOpen] = useState(false)
  const active = view.run.status === 'running' || view.run.status === 'pending' || view.run.status === 'waiting_approval' ||
    view.run.status === 'waiting_input' || view.run.status === 'cancelling'
  const first = items[0]
  if (items.length === 1 && first?.type === 'reasoning') return <ReasoningTrace text={first.text} />

  const tools = items.flatMap((item) => item.type === 'tool' ? [item.tool] : [])
  const visible = visibleToolCalls(tools, view.tools)
  const only = visible[0]
  if (items.length === 1 && first?.type === 'tool' && visible.length === 1 && only?.toolCallId === first.tool.toolCallId) {
    return <ToolExecutionItem tool={only} active={active} />
  }

  const summary = presentToolGroup(visible, view.tools, active)
  const risk = getToolRisk(collectToolCalls(tools, view.tools))
  const renderedCalls = new Set<string>()
  return <Trace label={summary.label} icon={BookOpen} open={open} onOpenChange={setOpen}
    running={Boolean(summary.current && summary.current.status !== 'waiting_approval')}
    tone={risk === 'unknown' ? 'warning' : risk === 'failed' ? 'error' : undefined}
    trailing={<>
      {summary.count > 0 && <span className="shrink-0 whitespace-nowrap tabular-nums">{summary.count} 次调用</span>}
      {summary.waiting && <span className="shrink-0 text-warning">待审批</span>}
      {risk && <span className={risk === 'unknown' ? 'shrink-0 text-warning' : 'shrink-0 text-destructive'}>
        {risk === 'unknown' ? '结果未知' : '有失败'}
      </span>}
      {!open && summary.current?.status === 'running' && <ToolDuration key={summary.current.toolCallId} tool={summary.current} active={active} />}
    </>}>
    {open && <ScrollFade className="mt-1 max-h-80 border-l border-border/70 pl-3" contentClassName="space-y-0.5">
      {items.map((item) => {
        if (item.type === 'reasoning') return <ReasoningTrace key={item.id} text={item.text} />
        return visibleToolCalls([item.tool], view.tools).flatMap((tool) => {
          if (renderedCalls.has(tool.toolCallId)) return []
          renderedCalls.add(tool.toolCallId)
          return <ToolExecutionItem key={tool.toolCallId} tool={tool} active={active} />
        })
      })}
    </ScrollFade>}
  </Trace>
}

/** 原位编辑正文与引用并保留原图；取消保留正式记录，失败保留草稿，重复提交由同步锁拦截。 */
function EditableUserMessage({ message, onResend, disabled }: {
  message: Message
  onResend?: (input: string, references: readonly ContentReference[]) => Promise<boolean>
  disabled: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [references, setReferences] = useState<readonly ContentReference[]>(message.references ?? [])
  const [sending, setSending] = useState(false)
  const inFlight = useRef(false)
  useEffect(() => { if (!onResend) setEditing(false) }, [onResend])
  const resend = async () => {
    if (!onResend || disabled || inFlight.current || (!draft.trim() && !message.attachments?.length && !references.length)) return
    inFlight.current = true
    setSending(true)
    try { if (await onResend(draft, references)) setEditing(false) }
    finally { inFlight.current = false; setSending(false) }
  }
  return <>
    <div data-reference-message={editing ? undefined : ''} data-editing-user-message={editing ? '' : undefined} className={`${editing ? 'w-full' : 'max-w-full'} space-y-2 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary-muted px-4 py-2.5 text-[13px] leading-relaxed`}>
      <MessageImages sessionId={message.sessionId} attachments={message.attachments} />
      {editing ? <>
        {references.length > 0 && <ContentReferenceCards references={references} disabled={sending || disabled}
          onRemove={(id) => setReferences((current) => current.filter((reference) => reference.id !== id))} />}
        <Textarea autoFocus aria-label="编辑最后一条用户消息" value={draft} disabled={sending}
          className="min-h-28 resize-y" onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape' && !sending) setEditing(false)
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void resend() }
          }} />
        <p className="text-[11px] text-muted-foreground">重新生成将替换本轮回答；已执行的操作会保留。</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={sending} onClick={() => setEditing(false)}>取消</Button>
          <Button size="sm" disabled={disabled || sending || (!draft.trim() && !message.attachments?.length && !references.length)} onClick={() => void resend()}>
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}保存并重新发送
          </Button>
        </div>
      </> : <>
        {message.content && <div data-reference-source="">{message.content}</div>}
        <MessageReferences references={message.references} />
      </>}
    </div>
    {onResend && !editing && <button type="button" disabled={disabled} onClick={() => {
      setDraft(message.content); setReferences(message.references ?? []); setEditing(true)
    }}
      className="mt-1 flex items-center gap-1 rounded-full px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50">
      <Pencil className="h-3 w-3" />编辑消息
    </button>}
  </>
}

/** 每段正文及工具保留所属 Run，确保文件链接、审批与执行状态使用真实来源。 */
const ConversationRunContent = memo(function ConversationRunContent({ view, onOpenFile, showInterruption }: {
  view: ConversationRunView
  onOpenFile: (href: string, run: Run) => void
  showInterruption: boolean
}) {
  const items = useMemo(() => buildConversationRenderItems(view), [view])
  const openFile = useCallback((href: string) => onOpenFile(href, view.run), [onOpenFile, view.run])
  return <div data-conversation-segment={view.run.id} className="space-y-3">
    {items.map((item) => item.type === 'text'
      ? <MarkdownContent referenceSource wideBlocks key={item.block.id} text={item.block.text} provisional={item.block.provisional} onOpenFile={openFile} />
      : item.type === 'user'
        ? <div key={item.id} className="ml-auto flex w-[85%] flex-col items-end">
            {view.messages.filter((message) => message.id === item.messageId).map((message) =>
              <EditableUserMessage key={message.id} message={message} disabled={true} />)}
            <span className="mt-1 text-[11px] text-muted-foreground">引导消息</span>
          </div>
      : item.type === 'question'
        ? <QuestionSummary key={item.id} question={item.question} />
      : item.type === 'process'
        ? <ProcessGroup key={item.id} items={item.items} view={view} />
        : <div key={item.id} className="flex items-center gap-2 text-[12px] text-muted-foreground"><BookOpen className="h-3.5 w-3.5" />加载技能：{item.name}</div>)}
    {view.interruptedText && (view.run.status === 'failed' || view.run.status === 'cancelled') && <div className="space-y-1">
      <MarkdownContent referenceSource wideBlocks text={view.interruptedText} onOpenFile={openFile} />
      {showInterruption && <p className="text-[11px] text-muted-foreground">回复中断，以上为已保存的部分内容。</p>}
    </div>}
  </div>
})

const replyLabels: Record<WebReplyStatus['status'], string> = {
  pending: '等待同步', sending: '同步中', sent: '已同步至', failed: '同步失败', cancelled: '同步已取消', unknown: '同步结果未知',
}

/** 同一 Run 的继续结果原位追加；复制包含正式正文和保留的部分回复。 */
export const ConversationRun = memo(function ConversationRun({ response, agentName, hideApproval, onApprovalResolved, onOpenFile, onOpenFileChange, onResend, onContinue, onReply, reply, editDisabled = false }: {
  reply?: WebReplyStatus
  onReply?: () => void
  response: ConversationResponseView; agentName: string; hideApproval: boolean; onApprovalResolved: () => void
  onOpenFile: (href: string, run: Run) => void
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
  onResend?: (input: string, references: readonly ContentReference[]) => Promise<boolean>
  onContinue?: () => Promise<boolean>
  editDisabled?: boolean
}) {
  const first = response.runs[0]
  const view = response.runs[response.runs.length - 1]
  const complete = first.run.id === response.id
  const [copied, setCopied] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const continuePending = useRef(false)
  const retryResponse = view.run.status === 'failed' && response.runs.every((segment) => !segment.interruptedText?.trim() &&
    !segment.blocks.some((block) => block.type === 'text' && block.text.trim()) && segment.tools.length === 0)
  const continueResponse = async () => {
    if (!onContinue || editDisabled || continuePending.current) return
    continuePending.current = true
    setContinuing(true)
    try { await onContinue() } finally { continuePending.current = false; setContinuing(false) }
  }
  const inlineUsers = new Set(first.blocks.flatMap((block) => block.type === 'user' ? [block.messageId] : []))
  const users = first.messages.filter((message) => message.role === 'user' && !inlineUsers.has(message.id))
  const containsSteering = first.messages.filter((message) => message.role === 'user').length > 1
  const isGenerating = view.run.status === 'pending' || view.run.status === 'running' || view.run.status === 'cancelling'
  const source = first.origin?.kind === 'web' ? `Web · ${first.origin.operatorId}` : first.origin?.kind === 'local' ? 'Web' : first.origin?.kind === 'channel'
      ? `${first.origin.channelType} · ${first.origin.accountId} · ${first.origin.peer.kind}:${first.origin.peer.id}` : null
  const text = response.runs.flatMap((segment) => [
    ...segment.blocks.flatMap((block) => block.type === 'text' ? [block.text] : []),
    segment.interruptedText,
  ]).filter(Boolean).join('\n\n')
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true) } catch { setCopied(false) }
  }
  return <article data-conversation-run={response.id} className="space-y-5">
    {users.map((message, index) => <div key={message.id} className="ml-auto flex w-[85%] flex-col items-end">
      <EditableUserMessage message={message} onResend={!containsSteering && index === users.length - 1 ? onResend : undefined} disabled={editDisabled} />
      <div className="mt-1 max-w-full break-all text-right text-[11px] text-muted-foreground">
        {source && `${source} · `}{new Date(message.createdAt).toLocaleTimeString()}
        {onReply && <button type="button" disabled={editDisabled} className="ml-2 text-foreground hover:underline disabled:opacity-50"
          onClick={onReply}>回复</button>}
      </div>
    </div>)}
    <div data-reference-message="" className="space-y-2">
      <div className="flex items-center gap-2 text-[12px] font-semibold">
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground shadow-[var(--shadow-keiko-sm)]">K</span>
        <span>{agentName}</span>
        {reply && <span role="status" className="min-w-0 truncate text-[11px] font-normal text-muted-foreground" title={replyTargetLabel(reply)}>
          {replyLabels[reply.status]} {replyTargetLabel(reply)}
        </span>}
        <span className="text-[11px] font-normal text-muted-foreground">{new Date(first.run.createdAt).toLocaleTimeString()}</span>
      </div>
      <div className="min-w-0 space-y-3 pl-7">
        {response.runs.map((segment) => <ConversationRunContent key={segment.run.id} view={segment}
          onOpenFile={onOpenFile} showInterruption={segment === view} />)}
        {view.pendingApproval && !hideApproval && <ApprovalActionArea approval={view.pendingApproval} onResolved={onApprovalResolved} />}
        {view.run.status === 'failed' && <div className="space-y-2 rounded-2xl border border-destructive/30 bg-destructive-muted p-3.5 text-[12px] text-destructive">
          <div className="font-medium">{view.run.errorReason === 'MAX_TURNS_EXCEEDED' ? '任务已达到轮数上限' : '任务执行异常终止'}</div>
          {view.run.errorReason === 'MAX_TURNS_EXCEEDED' && <div>
            可在当前会话发送消息继续任务。
          </div>}
          <div className="break-all font-mono">{view.run.errorReason}</div>
          {view.run.errorReason && <div>{formatErrorCode(view.run.errorReason).detail}</div>}
          <div className="break-all select-text">任务 ID：{view.run.id}</div>
          {view.run.errorDetails && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-background/60 p-2.5 text-[11px] select-text">{view.run.errorDetails}</pre>}
        </div>}
        {view.run.status === 'cancelled' && <p className="text-[12px] text-muted-foreground">任务已停止，可继续对话。</p>}
        {onContinue && <Button size="sm" variant="outline" disabled={editDisabled || continuing} onClick={() => void continueResponse()}>
          {continuing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : retryResponse
            ? <RefreshCw className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {continuing ? '正在接续…' : retryResponse ? '重试' : '继续对话'}
        </Button>}
        {view.retry && isGenerating && <div role="status" className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>请求异常，正在自动重试{view.retry.attempt !== undefined ? `（${view.retry.attempt}${view.retry.maxAttempts !== undefined ? `/${view.retry.maxAttempts}` : ''}）` : ''}
            {view.retry.delayMs ? `，等待 ${Math.ceil(view.retry.delayMs / 1000)} 秒` : ''}</span>
        </div>}
        {complete && (view.run.status === 'completed' || view.run.status === 'failed' || view.run.status === 'cancelled') && <RunFileChanges views={response.runs} onOpenFileChange={onOpenFileChange} />}
        {isGenerating && <div role="status" aria-label="正在生成回复" className="flex h-4 items-center gap-1 text-muted-foreground">
          {[0, 140, 280].map((delay) => <span key={delay} aria-hidden="true"
            className="h-1.5 w-1.5 animate-run-dot-bounce rounded-full bg-current motion-reduce:animate-none"
            style={{ animationDelay: `${delay}ms` }} />)}
        </div>}
        {(view.run.status === 'completed' || view.run.status === 'failed' || view.run.status === 'cancelled') &&
          text.trim() &&
          <button type="button" disabled={!complete} title={complete ? undefined : '正在加载完整回复'} onClick={() => void copy()} onMouseLeave={() => setCopied(false)}
            className="flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer disabled:opacity-50">
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? '已复制' : '复制回复'}
          </button>}
      </div>
    </div>
  </article>
})
