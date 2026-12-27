import { useEffect, useRef, useState } from 'react'
import { assertContentReferenceCommand, classifyInput, type CommandSpan, type SessionInputSnapshot, type SessionInputView } from '@keiko/protocol/domain'
import { CornerDownLeft, Image as ImageIcon, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { gatewayClient, isInlineCommandsAvailable } from '../../models/gateway/api.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { prepareDraftReferences, updateReferenceComment } from '../../models/conversation/content-reference-draft.js'
import { ContentReferenceDraftList } from './ContentReferences.js'
import { replyTargetLabel } from '../../models/conversation/channel-replies.js'
import { MessageImages } from './MessageImages.js'
import { Attachment, AttachmentActions, AttachmentContent, AttachmentGroup, AttachmentMedia, AttachmentTitle } from '../../ui/attachment.js'
import { Button } from '../../ui/button.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { PromptEditor, type PromptEditorHandle } from './PromptEditor.js'
import { UserInputText } from './UserInputText.js'

/** 编辑状态属于队列项，不能覆盖输入框里正在编写的下一条消息。 */
function QueuedInput({ item, sessionId, runId, canSteer, disabled, onSnapshot }: {
  item: SessionInputView; sessionId: string; runId: string | null; canSteer: boolean; disabled: boolean
  onSnapshot: (snapshot: SessionInputSnapshot) => void
}) {
  const [editing, setEditing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [draft, setDraft] = useState(item.input)
  const [tags, setTags] = useState<readonly CommandSpan[]>(item.commandSpans ?? [])
  const [references, setReferences] = useState(item.references)
  const [attachments, setAttachments] = useState(item.attachments)
  const [revision, setRevision] = useState(item.revision)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const editorRef = useRef<PromptEditorHandle>(null)
  const editable = item.state === 'queued'
  const menuDisabled = disabled || busy || !editable

  useEffect(() => {
    if (!editable) setEditing(false)
    if (menuDisabled) setMenuOpen(false)
  }, [editable, menuDisabled])

  // 从最新队列快照初始化行内草稿，只有保存时才提交改动。
  const startEditing = () => {
    if (menuDisabled) return
    setDraft(item.input)
    setTags(item.commandSpans ?? [])
    setReferences(item.references)
    setAttachments(item.attachments)
    setRevision(item.revision)
    setMenuOpen(false)
    setEditing(true)
  }
  const act = async (operation: () => Promise<SessionInputSnapshot>) => {
    if (lock.current || disabled) return
    lock.current = true; setBusy(true)
    try { onSnapshot(await operation()); setEditing(false) }
    catch (cause) {
      toast.error((cause as Error).message)
      void gatewayClient.getSessionInputs(sessionId).then(onSnapshot).catch(() => undefined)
    } finally { lock.current = false; setBusy(false) }
  }
  const save = () => {
    if (menuDisabled || lock.current) return
    const hasTags = tags.length || item.commandSpans?.length
    try {
      if (hasTags && !isInlineCommandsAvailable()) throw new Error('当前 Gateway 不支持命令标签，请先升级')
      const submitted = prepareDraftReferences(references)
      assertContentReferenceCommand(draft, submitted, tags)
      void act(() => gatewayClient.editSessionInput(sessionId, item.id, {
        revision, input: draft, references: submitted, ...(hasTags ? { commandSpans: tags } : {}), attachmentIds: attachments.map(({ id }) => id),
      }))
    } catch (cause) { toast.error((cause as Error).message) }
  }
  const failure = item.state === 'failed' ? formatErrorCode(item.errorCode) : null
  const commentCount = item.references.filter((reference) => reference.comment).length
  const quoteCount = item.references.length - commentCount
  const referenceSummary = [commentCount ? `${commentCount} 条批注` : '', quoteCount ? `${quoteCount} 段引用` : ''].filter(Boolean).join(' · ')
  return <div className="rounded-xl border border-border bg-card px-3 py-2 text-[12px]">
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1 space-y-1.5">
        <span className="text-[11px] text-muted-foreground">{item.state === 'dispatching' ? item.delivery === 'steer' ? '等待引导' : '发送中' : item.state === 'failed' ? '发送失败' : '待发送'}</span>
        {item.replyTarget && <span className="ml-2 break-all text-[11px] text-muted-foreground">同步至 {replyTargetLabel(item.replyTarget)}</span>}
        {failure && <p role="status" className="text-xs text-destructive">{failure.title}：{failure.detail} 处理后点击“继续发送”。</p>}
        {editing ? <>
          <ContentReferenceDraftList references={references} disabled={menuDisabled}
            onCommentChange={(id, comment) => setReferences((current) => updateReferenceComment(current, id, comment))}
            onRemove={(id) => setReferences((current) => current.filter((item) => item.id !== id))} />
          <PromptEditor editorRef={editorRef} label="编辑待发送消息" autoFocus input={draft} tags={tags} disabled={busy}
            onChange={(input, spans) => { setDraft(input); setTags(spans) }}
            onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setEditing(false) }} />
          {attachments.length > 0 && <AttachmentGroup>
            {attachments.map((image) => <Attachment key={image.id} size="sm" className="max-w-56">
              <AttachmentMedia variant="icon" className="size-5">
                <ImageIcon aria-hidden="true" className="size-3" />
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle title={image.fileName}>{image.fileName}</AttachmentTitle>
              </AttachmentContent>
              <AttachmentActions>
                <button type="button" aria-label={`移除图片 ${image.fileName}`} disabled={busy}
                  className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  onClick={() => setAttachments((current) => current.filter((item) => item.id !== image.id))}>
                  <X aria-hidden="true" className="h-3 w-3" />
                </button>
              </AttachmentActions>
            </Attachment>)}
          </AttachmentGroup>}
          <div className="flex justify-end gap-2"><Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>取消</Button>
            <Button size="sm" disabled={menuDisabled || (!draft.trim() && !references.length && !attachments.length)} onClick={save}>保存</Button></div>
        </> : <>
          {item.input && <p className="line-clamp-3 whitespace-pre-wrap break-words text-[13px]"><UserInputText input={item.input} commandSpans={item.commandSpans} /></p>}
          {item.attachments.length > 0 && <MessageImages sessionId={sessionId} attachments={item.attachments} />}
          {referenceSummary && <p className="text-muted-foreground">{referenceSummary}</p>}
        </>}
      </div>
      {!editing && <div className="flex shrink-0 items-center gap-1">
        {!item.webOrigin && <button type="button" disabled={disabled || busy || !editable || !canSteer || !runId || classifyInput(item.input, item.commandSpans).plan} title="提交，但不中断模型运行"
          onClick={() => void act(() => gatewayClient.steerSessionInput(sessionId, item.id, { revision: item.revision, runId: runId! }))}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent disabled:opacity-40"><CornerDownLeft className="h-3.5 w-3.5" />引导</button>}
        <button type="button" aria-label="删除待发送消息" disabled={disabled || busy || !editable && item.state !== 'failed'}
          onClick={() => void act(() => gatewayClient.cancelSessionInput(sessionId, item.id, item.revision))} className="rounded-md p-1.5 hover:bg-accent disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" /></button>
        <DropdownMenu modal={false} open={menuOpen && !menuDisabled} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger type="button" aria-label="更多消息操作" disabled={menuDisabled}
            className="rounded-md p-1.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent disabled:opacity-40">
            <MoreHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="end" onCloseAutoFocus={(event) => {
            // 进入编辑时保留编辑框的自动焦点，其他关闭方式沿用菜单默认行为。
            if (editorRef.current) event.preventDefault()
          }}>
            <DropdownMenuItem className="whitespace-nowrap" disabled={menuDisabled} onSelect={startEditing}>
              <Pencil aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />编辑消息
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
    </div>
  </div>
}

/** 队列有界展示；停止和失败暂停后，只有显式操作才恢复自动发送。 */
export function SessionInputQueue({ snapshot, canSteer, disabled, onSnapshot, error, operatorId }: {
  operatorId?: string
  snapshot: SessionInputSnapshot | null; canSteer: boolean; disabled: boolean; error: string | null
  onSnapshot: (snapshot: SessionInputSnapshot) => void
}) {
  const [resuming, setResuming] = useState(false)
  if (!snapshot?.inputs.length && !(snapshot?.replies && snapshot.pausedReason) && !error) return null
  const retryable = snapshot?.inputs.some((item) => item.state === 'failed' && item.webOrigin?.operatorId === operatorId)
  return <div aria-label="待发送消息" className="mb-2 space-y-2">
    {error && <p role="status" className="text-xs text-destructive">{error}</p>}
    {snapshot && <>
      {(snapshot.pausedReason || retryable) && <div className="flex items-center justify-between rounded-lg bg-secondary px-3 py-2 text-xs">
        <span>{!snapshot.pausedReason ? '有消息发送失败' : snapshot.pausedReason === 'USER_CANCELLED' ? '任务已停止，队列暂停' : '任务或消息未完成，队列暂停'}</span>
        <Button size="sm" variant="ghost" disabled={disabled || resuming} onClick={async () => {
          if (resuming) return
          setResuming(true)
          try { onSnapshot(await gatewayClient.resumeSessionInputs(snapshot.sessionId)) } catch (cause) { toast.error((cause as Error).message) } finally { setResuming(false) }
        }}>继续发送</Button>
      </div>}
      <div className="max-h-64 space-y-2 overflow-y-auto overscroll-contain">
        {snapshot.inputs.map((item) => <QueuedInput key={item.id} item={item} sessionId={snapshot.sessionId} runId={snapshot.activeRunId}
          canSteer={canSteer} disabled={disabled || !!item.webOrigin && item.webOrigin.operatorId !== operatorId} onSnapshot={onSnapshot} />)}
      </div>
    </>}
  </div>
}
