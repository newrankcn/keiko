import type { ImageAttachment } from '@keiko/protocol/domain'

/** 提交中的图片以原始 File 展示，上传回执只供同会话重试复用。 */
export interface LocalConversationImage {
  id: string
  file: File
  uploaded?: { sessionId: string; attachment: ImageAttachment }
}

/** 输入区持有自己的 Blob URL，清空草稿不会影响已转移到气泡中的 File。 */
export interface DraftImage extends Pick<LocalConversationImage, 'id' | 'file'> {
  previewUrl: string
}
