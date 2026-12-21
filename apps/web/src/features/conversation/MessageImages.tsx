import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import type { ImageAttachment } from '@keiko/protocol/domain'
import { ImageOff, Loader2, RefreshCw } from 'lucide-react'
import type { LocalConversationImage } from '../../models/conversation/chat-images.js'
import { gatewayClient } from '../../models/gateway/api.js'
import { Attachment, AttachmentGroup, AttachmentMedia, AttachmentTitle, type AttachmentState } from '../../ui/attachment.js'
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

/** 就地显示所提交的文件，不依赖已随输入草稿释放的预览 URL。 */
export function LocalMessageImages({ images }: { images: readonly LocalConversationImage[] }) {
  if (!images.length) return null
  return <AttachmentGroup>{images.map((image) => <LocalImagePreview key={image.id} file={image.file} />)}</AttachmentGroup>
}

/** 多图沿正式消息的选择顺序展示，单图缺失不会阻断整段历史。 */
export function MessageImages({ sessionId, attachments }: { sessionId: string; attachments?: readonly ImageAttachment[] }) {
  if (!attachments?.length) return null
  return <AttachmentGroup>
    {attachments.map((attachment) => <MessageImage key={attachment.id} sessionId={sessionId} attachment={attachment} />)}
  </AttachmentGroup>
}
