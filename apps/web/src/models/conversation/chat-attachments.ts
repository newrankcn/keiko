import { CHAT_DOCUMENT_MIME_TYPES, detectChatDocumentFormat, hasChatImageHeader, inspectChatBytes,
  type ChatAttachmentUploadLimits, type ChatAttachment } from '@keiko/protocol/domain'

/** 沙盒和普通消息共用附件交互，内容规则按服务端声明切换。 */
export type AttachmentMode = 'off' | 'images' | 'all' | 'sandbox'

/** 未确认模型能力时不上传；区分已知不支持和模型声明不可用。 */
export function chatImageModelError(supportsImages?: boolean): string | null {
  if (supportsImages === true) return null
  return supportsImages === false ? '当前模型不支持图片，请选择支持视觉的模型' : '无法确认当前模型的图片能力，请选择已启用的视觉模型'
}

/** 以本地 ID 固定清单位置与上传幂等键；只复用同会话回执。 */
export interface LocalConversationAttachment {
  id: string
  kind: ChatAttachment['kind']
  file: File
  uploaded?: { sessionId: string; attachment: ChatAttachment }
}

/** 选择后先占位再检查，先读完的文件不改变顺序。预览 URL 由图片组件独立管理。 */
export interface DraftAttachment extends LocalConversationAttachment {
  checking?: boolean
  error?: string
}

function formatMiB(bytes: number): string { return `${bytes / (1024 ** 2)} MiB` }

/** 只在 Gateway 声明相应读取能力后展示文档格式，不从会话执行模式推断。 */
export function attachmentFormatHint(limits: ChatAttachmentUploadLimits): string | undefined {
  if (!limits.file) return undefined
  const mimes = limits.file.documentMimeTypes ?? []
  return ['UTF-8 文本', '静态 PNG、JPEG、WebP', ...(mimes.includes(CHAT_DOCUMENT_MIME_TYPES.pdf) ? ['PDF'] : []),
    ...(mimes.includes(CHAT_DOCUMENT_MIME_TYPES.xlsx) ? ['.xlsx'] : []), ...(mimes.includes(CHAT_DOCUMENT_MIME_TYPES.xls) ? ['.xls'] : []),
    `单个最多 ${formatMiB(limits.maxFileBytes)}`].join(' · ')
}

/** 浏览器只预检候选类型；至多读 16 字节判定图片和文档，Gateway 仍校验实际内容。 */
export async function inspectDraftAttachment(item: DraftAttachment, limits: ChatAttachmentUploadLimits, mode: 'host' | 'sandbox' = 'host'): Promise<DraftAttachment> {
  const { file } = item
  try {
    if (!file.size) throw new Error('不能添加空文件')
    if (file.size > limits.maxFileBytes) throw new Error(`单个附件不能超过 ${formatMiB(limits.maxFileBytes)}`)
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer())
    const document = detectChatDocumentFormat(head)
    const legacySandbox = mode === 'sandbox' && !limits.file
    const kind = hasChatImageHeader(head) ? 'image'
      : legacySandbox || (document && limits.file?.documentMimeTypes?.includes(CHAT_DOCUMENT_MIME_TYPES[document])) ? 'file'
        : inspectChatBytes(new Uint8Array(await file.arrayBuffer()), file.name)
    if (kind === 'image' && file.size > limits.image.maxFileBytes) throw new Error(`单张图片不能超过 ${formatMiB(limits.image.maxFileBytes)}`)
    if (kind === 'image' && typeof createImageBitmap === 'function') {
      const image = await createImageBitmap(file).catch(() => { throw new Error('图片无法解码，请使用静态 PNG、JPEG 或 WebP') })
      try {
        if (image.width * image.height > limits.image.maxPixels) throw new Error('图片超过 2500 万像素，请缩小后添加')
      } finally { image.close() }
    }
    return { ...item, kind, checking: false }
  } catch (error) {
    return { ...item, checking: false, error: error instanceof DOMException ? '无法读取，请选择单个文件而非文件夹' : (error as Error).message }
  }
}

/** 只在出现问题的卡片上提示。删除或更换模型后，按现有清单重新计算。 */
export function draftAttachmentErrors(items: readonly DraftAttachment[], limits: ChatAttachmentUploadLimits | null, fileError: string | null, imageError: string | null,
  limitsUnavailable = '附件限制暂不可用，请检查连接') {
  let bytes = 0
  let images = 0
  let imageBytes = 0
  return items.map((item, index) => {
    if (item.error) return item.error
    if (item.checking) return null
    if (!limits) return limitsUnavailable
    if (item.file.size > limits.maxFileBytes) return `单个附件不能超过 ${formatMiB(limits.maxFileBytes)}`
    if (item.kind === 'file' && fileError) return fileError
    if (item.kind === 'image') {
      if (++images > limits.image.maxCount) return `每条消息最多 ${limits.image.maxCount} 张图片`
      imageBytes += item.file.size
      if (imageBytes > limits.image.maxTotalBytes) return `每条消息图片合计不能超过 ${formatMiB(limits.image.maxTotalBytes)}`
      if (imageError) return imageError
    }
    if (index >= limits.maxCount) return `每条消息最多 ${limits.maxCount} 个附件`
    bytes += item.file.size
    return bytes > limits.maxTotalBytes ? `每条消息附件合计不能超过 ${formatMiB(limits.maxTotalBytes)}` : null
  })
}

/** 只修改当前提交的私有副本，部分失败也保留其他上传回执。 */
export async function uploadChatAttachments(sessionId: string, items: LocalConversationAttachment[],
  upload: (item: LocalConversationAttachment) => Promise<ChatAttachment>): Promise<string[]> {
  const results = await Promise.allSettled(items.map(async (item, index) => {
    if (item.uploaded?.sessionId === sessionId) return
    const attachment = await upload(item)
    if (attachment.kind !== item.kind) throw new Error(`附件类型已变化：${item.file.name}`)
    items[index] = { ...item, uploaded: { sessionId, attachment } }
  }))
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) throw failed.reason
  return items.map((item) => item.uploaded!.attachment.id)
}
