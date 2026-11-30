import type { ImageAttachment } from '@keiko/protocol/domain'

/** 输入区图片草稿；Blob URL 与上传状态仅存在于当前页面，不进入正式消息契约。 */
export interface DraftImage {
  id: string
  file: File
  previewUrl: string
  status: 'pending' | 'uploading' | 'uploaded' | 'error'
  error?: string
  uploaded?: { sessionId: string; attachment: ImageAttachment }
}

/** 图片上传回调由提交方绑定原草稿；导航后仍可复位被中止的上传状态。 */
export type ImageProgress = (id: string, patch: Pick<DraftImage, 'status' | 'error' | 'uploaded'>) => void
