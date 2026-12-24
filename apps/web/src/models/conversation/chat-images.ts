import type { ImageAttachment } from '@keiko/protocol/domain'

/** 未确认模型能力时不上传；区分已知不支持和模型声明不可用。 */
export function chatImageModelError(supportsImages?: boolean): string | null {
  if (supportsImages === true) return null
  return supportsImages === false ? '当前模型不支持图片，请选择支持视觉的模型' : '无法确认当前模型的图片能力，请选择已启用的视觉模型'
}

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
