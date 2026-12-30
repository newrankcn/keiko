import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { CHAT_IMAGE_LIMITS, hasChatImageHeader, type ChatAttachment, type FileAttachment, type ImageAttachment } from '@keiko/protocol/domain'
import { Download, Eye, FileText, ImageOff, Loader2, RefreshCw, X } from 'lucide-react'
import type { DraftAttachment, LocalConversationAttachment } from '../../models/conversation/chat-attachments.js'
import { formatByteSize, triggerAuthenticatedFileDownload } from './ToolExecutionItem.js'
import { gatewayClient } from '../../models/gateway/api.js'
import { Attachment, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentMedia, AttachmentTitle, type AttachmentState } from '../../ui/attachment.js'
import { ImagePreview } from '../../ui/ImagePreview.js'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../../ui/dialog.js'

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

/** 图表预览只取受支持的位图，打开弹窗才请求；不会将报告作为网页或 SVG 执行。 */
function ReportPreview({ sessionId, id, name, mimeType }: { sessionId: string; id: string; name: string; mimeType: string }) {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let source: string | undefined
    void gatewayClient.downloadSessionFile(sessionId, id, controller.signal).then(async (blob) => {
      if (blob.type !== mimeType || blob.size > CHAT_IMAGE_LIMITS.maxFileBytes ||
          !hasChatImageHeader(new Uint8Array(await blob.slice(0, 16).arrayBuffer()))) throw new Error('不支持预览此文件')
      if (controller.signal.aborted) return
      source = URL.createObjectURL(blob)
      setUrl(source)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort(); if (source) URL.revokeObjectURL(source) }
  }, [open, sessionId, id, mimeType])
  return <Dialog open={open} onOpenChange={(next) => { setUrl(null); setFailed(false); setOpen(next) }}>
    <DialogTrigger asChild>
      <button type="button" aria-label={'预览 ' + name} title="预览" className="rounded p-1 hover:bg-accent"><Eye className="size-4" /></button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="max-h-[95dvh] max-w-[95vw] overflow-auto">
      <DialogTitle className="break-all pr-6 text-sm">{name}</DialogTitle>
      {failed ? <p role="status" className="text-xs text-muted-foreground">无法预览，请下载查看</p>
        : url ? <img src={url} alt={name} onError={() => setFailed(true)} className="mx-auto max-h-[80dvh] max-w-full object-contain" />
          : <Loader2 role="status" aria-label="加载预览" className="size-4 animate-spin" />}
    </DialogContent>
  </Dialog>
}

/** 下载及预览均按会话与文件 ID 鉴权，错误限制在当前卡片。 */
function FileCard({ name, size, sessionId, id, previewMimeType }: {
  name: string; size: number; sessionId?: string; id?: string; previewMimeType?: string
}) {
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
    {sessionId && id && <AttachmentActions>
      {previewMimeType && <ReportPreview sessionId={sessionId} id={id} name={name} mimeType={previewMimeType} />}
      <button type="button" disabled={state === 'uploading'} aria-label={'下载 ' + name} title="下载"
        className="rounded p-1 hover:bg-accent" onClick={() => void download()}>
        {state === 'uploading' ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
      </button>
    </AttachmentActions>}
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

/** 回复与会话文件列表复用文件卡片。文件名和 MIME 不依赖模型生成的链接。 */
export function SessionFileCards({ sessionId, files }: { sessionId: string; files: readonly FileAttachment[] }) {
  if (!files.length) return null
  return <AttachmentGroup className="items-start">{files.map((file) => (
    <FileCard key={`${sessionId}:${file.id}`} name={file.fileName} size={file.byteSize} sessionId={sessionId} id={file.id}
      previewMimeType={file.category === 'report' && file.byteSize <= CHAT_IMAGE_LIMITS.maxFileBytes &&
        CHAT_IMAGE_LIMITS.mimeTypes.some((mimeType) => mimeType === file.mimeType) ? file.mimeType : undefined} />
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
