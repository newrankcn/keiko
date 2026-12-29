/** 聊天图片输入的宿主限制；客户端读取服务端声明，不能自行放宽。 */
export const CHAT_IMAGE_LIMITS = {
  maxCount: 4,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  maxPixels: 25_000_000,
  mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] as const,
} as const

/** 会话通用数据/报告文件附件宿主上限；与聊天图片上限独立。 */
export const FILE_ATTACHMENT_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024,
  maxSessionFiles: 200,
  maxSessionTotalBytes: 200 * 1024 * 1024,
  maxFileNameLength: 160,
} as const

/** 已知目标模型不能接收当前图片输入的原因；不会触发模型切换。 */
export type ImageInputModelError = 'MODEL_NOT_FOUND' | 'MODEL_IMAGE_UNSUPPORTED'

/** 会话通用文件附件类别。 */
export type FileAttachmentCategory = 'upload' | 'mcp_data' | 'script' | 'report'

/** 会话通用文件来源元数据；凭据与宿主机真实路径绝不进入此结构。 */
export type FileAttachmentSource =
  | { kind: 'upload' }
  | { kind: 'mcp'; runId: string; toolCallId: string; serverId: string; toolName: string }
  | { kind: 'script'; runId: string; toolCallId: string }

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

/** 沙盒与通用会话文件描述；复用 Agent 库 attachments 表保存元数据与状态机。 */
export interface FileAttachment extends Attachment {
  kind: 'file'
  category: FileAttachmentCategory
  /** 容器内只读虚拟路径（如 `/inputs/sales.csv`）。 */
  virtualPath: string
  source: FileAttachmentSource
  /** 非敏感结构摘要（如行列数、列名或报告说明），供模型检索避免读入大表全文。 */
  summary?: Record<string, unknown>
  /** 上传请求幂等键摘要；仅用于同会话重复上传去重。 */
  idempotencyKeyHash?: string
  /** 原子发布进入 ready 的时间（ISO 8601）。 */
  committedAt?: string
}

const IMAGE_ATTACHMENT_ID_PATTERN = /^img_[a-f0-9-]{36}$/
const FILE_ATTACHMENT_ID_PATTERN = /^fil_[a-f0-9-]{36}$/

/** 判断 ID 是否为合法聊天图片附件 ID。 */
export function isImageAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_ATTACHMENT_ID_PATTERN.test(value)
}

/** 判断 ID 是否为合法通用文件附件 ID。 */
export function isFileAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && FILE_ATTACHMENT_ID_PATTERN.test(value)
}

/** 校验有序附件 ID；空数组与未传入等价，不允许重复引用同一张图。 */
export function parseImageAttachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > CHAT_IMAGE_LIMITS.maxCount ||
      value.some((id) => !isImageAttachmentId(id)) ||
      new Set(value).size !== value.length) {
    throw Object.assign(new Error('图片附件列表无效，最多发送 4 张且不能重复'), { code: 'ATTACHMENT_INVALID' })
  }
  return value as string[]
}
