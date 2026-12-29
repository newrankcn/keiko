import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import type { ChatAttachment, ImageAttachment } from '@keiko/protocol/domain'
import { Download, FileText, ImageOff, Loader2, RefreshCw, X } from 'lucide-react'
import type { DraftAttachment, LocalConversationAttachment } from '../../models/conversation/chat-attachments.js'
import { formatByteSize, triggerAuthenticatedFileDownload } from './ToolExecutionItem.js'
import { gatewayClient } from '../../models/gateway/api.js'
import { Attachment, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentMedia, AttachmentTitle, type AttachmentState } from '../../ui/attachment.js'
import { ImagePreview } from '../../ui/ImagePreview.js'

/** 同一尺寸承载本地预览、鉴权加载和正式缩略图，回执切换不改变气泡高度。 */
function MessageImageFrame({ state, children }: { state: AttachmentState; children: ReactNode }) {
  return <Attachment state={state} orientation="vertical" className="w-40 p-1">
    <AttachmentMedia variant="image" className="grid h-28 place-items-center bg-muted/40">{children}</AttachmentMedia>
  </Attachment>
}

const previewClassName = 'h-28 w-40 max-w-full rounded-md object-contain'

/** 历史图片通过鉴权请求加载；Blob URL 在切换会话、卸载和失败重试时释放。 */
function MessageImage({ sessionId, attachment }: { sessionId: string; attachment: ImageAttachment }) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    setUrl(null)
    setFailed(false)
    void gatewayClient.getImage(sessionId, attachment.id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setUrl(objectUrl)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [sessionId, attachment.id, revision])

  return <MessageImageFrame state={failed ? 'error' : url ? 'done' : 'uploading'}>
    {failed ? <div className="min-w-0 max-w-full space-y-1 px-2 text-center" role="status">
      <ImageOff aria-hidden="true" className="mx-auto size-4 text-destructive" />
      <AttachmentTitle title={attachment.fileName}>{attachment.fileName}</AttachmentTitle>
      <button type="button" onClick={() => setRevision((value) => value + 1)}
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-destructive hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <RefreshCw aria-hidden="true" className="size-3" />重试加载图片
      </button>
    </div> : url ? <ImagePreview key={url} src={url} fileName={attachment.fileName} onError={() => setFailed(true)} className={previewClassName} />
      : <Loader2 role="status" aria-label="加载图片" className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" />}
  </MessageImageFrame>
}

function LocalImagePreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null)
  useLayoutEffect(() => {
    const src = URL.createObjectURL(file)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return <MessageImageFrame state="idle">
    {url && <ImagePreview src={url} fileName={file.name} className={previewClassName} />}
  </MessageImageFrame>
}

/** 文本不加载预览；仅在用户主动下载时鉴权，错误限制在当前卡片。 */
function FileCard({ name, size, sessionId, id }: { name: string; size: number; sessionId?: string; id?: string }) {
  const [state, setState] = useState<AttachmentState>('idle')
  const download = async () => {
    if (!sessionId || !id || state === 'uploading') return
    setState('uploading')
    try { await triggerAuthenticatedFileDownload(sessionId, { id, fileName: name }); setState('done') }
    catch { setState('error') }
  }
  return <Attachment state={state} className="max-w-56">
    <AttachmentMedia><FileText aria-hidden className="size-4" /></AttachmentMedia>
    <AttachmentContent>
      <AttachmentTitle title={name}>{name}</AttachmentTitle>
      <AttachmentDescription>{formatByteSize(size)}</AttachmentDescription>
      {state === 'error' && <AttachmentDescription tone="error" role="status">下载失败，请重试</AttachmentDescription>}
    </AttachmentContent>
    {sessionId && id && <AttachmentActions><button type="button" disabled={state === 'uploading'} aria-label={'下载 ' + name}
      className="rounded p-1 hover:bg-accent" onClick={() => void download()}>
      {state === 'uploading' ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
    </button></AttachmentActions>}
  </Attachment>
}

function Removable({ name, children, onRemove, error, disabled }: {
  name: string; children: ReactNode; onRemove?: () => void; error?: string | null; disabled?: boolean
}) {
  if (!onRemove) return children
  return <div className="relative min-w-0 max-w-56">
    {children}
    <button type="button" aria-label={'移除附件 ' + name} disabled={disabled} onClick={onRemove}
      className="absolute -right-1.5 -top-1.5 z-10 flex size-5 items-center justify-center rounded-full border bg-background shadow-xs hover:bg-accent disabled:opacity-50">
      <X className="size-3" />
    </button>
    {error && <AttachmentDescription tone="error" role="alert">{error}</AttachmentDescription>}
  </div>
}

/** 本地预览和失败气泡均持有原始 File，只有图片创建可释放的预览 URL。 */
export function LocalMessageAttachments({ attachments, errors, onRemove, disabled }: {
  attachments: readonly (LocalConversationAttachment | DraftAttachment)[]; errors?: readonly (string | null)[]
  onRemove?: (id: string) => void; disabled?: boolean
}) {
  if (!attachments.length) return null
  return <AttachmentGroup className="items-start">{attachments.map((item, index) => (
    <Removable key={item.id} name={item.file.name} disabled={disabled} onRemove={onRemove && (() => onRemove(item.id))} error={errors?.[index]}>
      {item.kind === 'image' ? <LocalImagePreview file={item.file} /> : <FileCard name={item.file.name} size={item.file.size} />}
    </Removable>
  ))}</AttachmentGroup>
}

/** 按消息原序展示，单项加载失败不影响其他项。 */
export function MessageAttachments({ sessionId, attachments, onRemove, disabled }: {
  sessionId: string; attachments?: readonly ChatAttachment[]; onRemove?: (id: string) => void; disabled?: boolean
}) {
  if (!attachments?.length) return null
  return <AttachmentGroup className="items-start">{attachments.map((item) => (
    <Removable key={item.id} name={item.fileName} disabled={disabled} onRemove={onRemove && (() => onRemove(item.id))}>
      {item.kind === 'image' ? <MessageImage sessionId={sessionId} attachment={item} />
        : <FileCard name={item.fileName} size={item.byteSize} sessionId={sessionId} id={item.id} />}
    </Removable>
  ))}</AttachmentGroup>
}
