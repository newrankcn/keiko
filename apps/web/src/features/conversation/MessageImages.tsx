import { useEffect, useState } from 'react'
import type { ImageAttachment } from '@keiko/protocol/domain'
import { ImageOff, Loader2, RefreshCw } from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { Attachment, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentGroup, AttachmentMedia, AttachmentTitle } from '../../ui/attachment.js'
import { ImagePreview } from '../../ui/ImagePreview.js'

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

  if (failed) {
    return (
      <Attachment state="error" className="max-w-72">
        <AttachmentMedia variant="icon" className="bg-destructive/10 text-destructive">
          <ImageOff aria-hidden="true" className="size-3.5" />
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle title={attachment.fileName}>{attachment.fileName}</AttachmentTitle>
          <AttachmentDescription tone="error">图片不可用</AttachmentDescription>
        </AttachmentContent>
        <AttachmentActions>
          <button
            type="button"
            onClick={() => setRevision((value) => value + 1)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RefreshCw aria-hidden="true" className="size-3" />重试
          </button>
        </AttachmentActions>
      </Attachment>
    )
  }

  if (!url) {
    return (
      <Attachment state="uploading" role="status" className="max-w-64">
        <AttachmentMedia variant="icon">
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle title={attachment.fileName}>{attachment.fileName}</AttachmentTitle>
          <AttachmentDescription>加载图片…</AttachmentDescription>
        </AttachmentContent>
      </Attachment>
    )
  }

  return (
    <Attachment state="done" orientation="vertical" className="p-1">
      <AttachmentMedia variant="image">
        <ImagePreview
          key={url}
          src={url}
          fileName={attachment.fileName}
          onError={() => setFailed(true)}
          className="max-h-56 max-w-full rounded-md object-contain"
        />
      </AttachmentMedia>
    </Attachment>
  )
}

/** 多图沿正式消息的选择顺序展示，单图缺失不会阻断整段历史。 */
export function MessageImages({ sessionId, attachments }: { sessionId: string; attachments?: readonly ImageAttachment[] }) {
  if (!attachments?.length) return null
  return (
    <AttachmentGroup>
      {attachments.map((attachment) => <MessageImage key={attachment.id} sessionId={sessionId} attachment={attachment} />)}
    </AttachmentGroup>
  )
}
