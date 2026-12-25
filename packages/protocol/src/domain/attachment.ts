/** 聊天图片输入的宿主限制；客户端读取服务端声明，不能自行放宽。 */
export const CHAT_IMAGE_LIMITS = {
  maxCount: 4,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  maxPixels: 25_000_000,
  mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] as const,
} as const

/** 已知目标模型不能接收当前图片输入的原因；不会触发模型切换。 */
export type ImageInputModelError = 'MODEL_NOT_FOUND' | 'MODEL_IMAGE_UNSUPPORTED'

/** Session 内不可变文件描述；归属与磁盘文件名由宿主登记，不携带输入业务绑定。 */
export interface Attachment {
  id: string
  kind: 'image' | 'file'
  fileName: string
  mimeType: string
  byteSize: number
  sha256: string
}

/** 聊天上传的图片描述；图片尺寸和类型限制只约束图片入口。 */
export interface ImageAttachment extends Attachment {
  kind: 'image'
  mimeType: typeof CHAT_IMAGE_LIMITS.mimeTypes[number]
  width: number
  height: number
}

/** 校验有序附件 ID；空数组与未传入等价，不允许重复引用同一张图。 */
export function parseImageAttachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > CHAT_IMAGE_LIMITS.maxCount ||
      value.some((id) => typeof id !== 'string' || !/^img_[a-f0-9-]{36}$/.test(id)) ||
      new Set(value).size !== value.length) {
    throw Object.assign(new Error('图片附件列表无效，最多发送 4 张且不能重复'), { code: 'ATTACHMENT_INVALID' })
  }
  return value as string[]
}
