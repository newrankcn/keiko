/** 聊天图片输入的宿主限制；客户端读取服务端声明，不能自行放宽。 */
export const CHAT_IMAGE_LIMITS = {
  maxCount: 4,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  maxPixels: 25_000_000,
  mimeTypes: ['image/png', 'image/jpeg', 'image/webp'] as const,
} as const

/** 聊天输入共用单次预算；兼容接口仍只声明图片子集的限制。 */
export const CHAT_ATTACHMENT_LIMITS = {
  maxCount: 8,
  maxFileBytes: CHAT_IMAGE_LIMITS.maxFileBytes,
  maxTotalBytes: CHAT_IMAGE_LIMITS.maxTotalBytes,
  image: CHAT_IMAGE_LIMITS,
  file: { encoding: 'utf-8' },
} as const

/** 通用文件和报告只限制单件，不限制会话历史。 */
export const FILE_ATTACHMENT_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024,
  maxFileNameLength: 160,
} as const

/** Python 每次执行只校验当批产物，不读取会话历史或扣减累计额度。 */
export const SANDBOX_OUTPUT_LIMITS = {
  maxCount: 20,
  maxFileBytes: FILE_ATTACHMENT_LIMITS.maxFileBytes,
  maxTotalBytes: 100 * 1024 * 1024,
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

/** 消息只投影公开文件字段，不携带存储路径、来源或上传幂等键。 */
export interface ChatFileAttachment extends Attachment { kind: 'file' }
/** 同一条消息按用户选择顺序排列的附件项，消费时才按 kind 区分。 */
export type ChatAttachment = ImageAttachment | ChatFileAttachment

/** 旧列表接口仍返回全部；分页入口按提交记录的稳定顺序续读。 */
export interface SessionFileQuery { cursor?: string; limit?: number }
/** 列表中只返回已提交的独立资源，nextCursor 为 null 表示已读到末页。 */
export interface SessionFilePage { items: readonly FileAttachment[]; nextCursor: string | null }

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

function invalidAttachment(message: string, code = 'ATTACHMENT_INVALID'): Error {
  return Object.assign(new Error(message), { code })
}

/** 只接受一份有序 ID，按图片子序列独立核对图片张数。 */
export function parseChatAttachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || new Set(value).size !== value.length ||
      value.some((id) => !isImageAttachmentId(id) && !isFileAttachmentId(id))) throw invalidAttachment('附件 ID 无效或重复')
  if (value.length > CHAT_ATTACHMENT_LIMITS.maxCount || value.filter(isImageAttachmentId).length > CHAT_IMAGE_LIMITS.maxCount) {
    throw invalidAttachment('每条消息最多 8 个附件，其中图片最多 4 张', 'ATTACHMENT_LIMIT_EXCEEDED')
  }
  return [...value] as string[]
}

/** 从可信宿主元数据生成固定字段顺序的消息视图；禁止透传内部属性。 */
export function projectChatAttachment(item: Attachment): ChatAttachment {
  const { id, fileName, mimeType, byteSize, sha256 } = item
  const common = { id, fileName, byteSize, sha256 }
  if (item.kind === 'file' && isFileAttachmentId(id)) return { ...common, kind: 'file', mimeType }
  if (item.kind === 'image' && isImageAttachmentId(id)) {
    const image = item as ImageAttachment
    return { ...common, kind: 'image', mimeType: image.mimeType, width: image.width, height: image.height }
  }
  throw invalidAttachment('附件 ID 与类型不符')
}

/** 消息落库与重新投影共用校验；历史缺省清单按空处理。 */
export function parseChatAttachments(value: unknown): readonly ChatAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidAttachment('附件清单格式无效')
  parseChatAttachmentIds(value.map((item) => item?.id))
  let total = 0
  const items = value.map((raw) => {
    const item = projectChatAttachment(raw as Attachment)
    if (Object.keys(raw).length !== Object.keys(item).length || typeof item.fileName !== 'string' || !item.fileName ||
        typeof item.mimeType !== 'string' || !item.mimeType || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256) ||
        !Number.isSafeInteger(item.byteSize) || item.byteSize <= 0) throw invalidAttachment('附件描述无效')
    if (item.byteSize > CHAT_ATTACHMENT_LIMITS.maxFileBytes) throw invalidAttachment('单个附件不能超过 10 MiB', 'ATTACHMENT_TOO_LARGE')
    if (item.kind === 'image' && (!CHAT_IMAGE_LIMITS.mimeTypes.includes(item.mimeType) || !Number.isSafeInteger(item.width) ||
        !Number.isSafeInteger(item.height) || item.width <= 0 || item.height <= 0 || item.width * item.height > CHAT_IMAGE_LIMITS.maxPixels)) {
      throw invalidAttachment('图片格式或尺寸无效')
    }
    total += item.byteSize
    return item
  })
  if (total > CHAT_ATTACHMENT_LIMITS.maxTotalBytes) throw invalidAttachment('每条消息附件合计不能超过 20 MiB', 'ATTACHMENT_LIMIT_EXCEEDED')
  return items
}

/** 以字节而非扩展名判定聊天内容。识别出图片头后必须交给解码器，不能回退为文本。 */
export function inspectChatBytes(bytes: Uint8Array, name: string): 'image' | 'file' {
  const head = String.fromCharCode(...bytes.subarray(0, 16))
  if (head.startsWith('\x89PNG') || head.startsWith('\xff\xd8') || head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image'
  if (head.startsWith('%PDF-')) throw invalidAttachment('暂不支持 PDF，请导出 UTF-8 文本后添加')
  if (head.startsWith('PK\x03\x04') || head.startsWith('\xd0\xcf\x11\xe0')) {
    if (/\.xls[xmb]?$/i.test(name)) throw invalidAttachment('暂不支持 Excel，请导出 CSV 后添加')
    throw invalidAttachment('暂不支持 Office 或压缩文件，请导出 UTF-8 文本后添加')
  }
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw invalidAttachment('请添加 UTF-8 文本或 PNG、JPEG、WebP 静态图片') }
  if (!text.length) throw invalidAttachment('不能添加空文件')
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) throw invalidAttachment('不支持二进制文件，请转换为 UTF-8 文本')
  return 'file'
}

/** 校验渠道等图片专用边界，不允许重复引用同一张图。 */
export function parseImageAttachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > CHAT_IMAGE_LIMITS.maxCount ||
      value.some((id) => !isImageAttachmentId(id)) ||
      new Set(value).size !== value.length) {
    throw Object.assign(new Error('图片附件列表无效，最多发送 4 张且不能重复'), { code: 'ATTACHMENT_INVALID' })
  }
  return value as string[]
}
