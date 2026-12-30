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

/** Desktop/Web 支持经过内容验证的文档，不包含任意 Office 文件或压缩包。 */
export const CHAT_DOCUMENT_MIME_TYPES = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
} as const
export type ChatDocumentFormat = keyof typeof CHAT_DOCUMENT_MIME_TYPES

/** HTTP 限额视图；旧沙盒响应不含 file，旧普通响应不含 documentMimeTypes。 */
export interface ChatAttachmentUploadLimits {
  readonly maxCount: number
  readonly maxFileBytes: number
  readonly maxTotalBytes: number
  readonly image: typeof CHAT_IMAGE_LIMITS
  readonly file?: { readonly encoding: 'utf-8'; readonly documentMimeTypes?: readonly string[] }
}

/** 普通与沙盒的新版消息使用相同文档类型和单次预算。 */
export const CHAT_DOCUMENT_ATTACHMENT_LIMITS = {
  ...CHAT_ATTACHMENT_LIMITS,
  file: { ...CHAT_ATTACHMENT_LIMITS.file, documentMimeTypes: Object.values(CHAT_DOCUMENT_MIME_TYPES) },
} as const

/** 两类本地会话共用的只读文档工具与输出预算。 */
export const ATTACHMENT_DOCUMENT_TOOL_NAME = 'attachment_document_read'
export const CHAT_DOCUMENT_READ_LIMITS = {
  maxOutputBytes: 32 * 1024, maxPages: 10_000, maxRows: 100, maxColumns: 32, maxRowNumber: 1_048_576, maxColumnNumber: 16_384,
} as const

/** 页码、行列从 1 开始；PDF 文本或工作表列表的续读偏移从 0 开始。 */
export interface ChatDocumentReadOptions {
  page?: number
  offset?: number
  sheet?: string
  row?: number
  column?: number
  rows?: number
  columns?: number
}

export type ChatDocumentCell = string | number | boolean | null | { error: string }

/** 不指定范围时返回目录；只提取文本或单元格值，不执行公式。 */
export type ChatDocumentReadResult =
  | { format: 'pdf'; pageCount: number }
  | { format: 'pdf'; page: number; text: string; noText: boolean; nextOffset: number | null }
  | { format: 'xlsx' | 'xls'; sheetCount: number; sheets: { name: string; visibility: string }[]; nextOffset: number | null }
  | { format: 'xlsx' | 'xls'; sheet: string; column: number; rows: { row: number; cells: ChatDocumentCell[]; truncatedColumns?: number[] }[]; nextRow: number | null }

/** 校验资料的实际格式标记，不信任客户端提供的 MIME。 */
export function isChatDocumentFormat(value: unknown): value is ChatDocumentFormat {
  return typeof value === 'string' && Object.hasOwn(CHAT_DOCUMENT_MIME_TYPES, value)
}

/** 通用文件和报告只限制单件，不限制会话历史。 */
export const FILE_ATTACHMENT_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024,
  maxFileNameLength: 160,
} as const

/** 仅用于历史沙盒清单和旧 Gateway 兼容；不用于新版上传或新消息准入。 */
export const SANDBOX_CHAT_ATTACHMENT_LIMITS = {
  maxCount: CHAT_ATTACHMENT_LIMITS.maxCount,
  maxFileBytes: FILE_ATTACHMENT_LIMITS.maxFileBytes,
  maxTotalBytes: 100 * 1024 * 1024,
  image: CHAT_IMAGE_LIMITS,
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
export interface ChatFileAttachment extends Attachment {
  kind: 'file'
  /** 仅由宿主在成功验证格式后登记；旧文件宣称相同 MIME 也不自动获得该标记。 */
  documentFormat?: ChatDocumentFormat
}
/** 同一条消息按用户选择顺序排列的附件项，消费时才按 kind 区分。 */
export type ChatAttachment = ImageAttachment | ChatFileAttachment

/** 旧列表接口仍返回全部；分页入口按提交记录的稳定顺序续读。 */
export interface SessionFileQuery { cursor?: string; limit?: number }
/** 独立资源与沙盒已送达的消息文件；nextCursor 为 null 表示已读到末页。 */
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
  if (item.kind === 'file' && isFileAttachmentId(id)) {
    const { documentFormat } = item as ChatFileAttachment
    if (documentFormat !== undefined && (!isChatDocumentFormat(documentFormat) || CHAT_DOCUMENT_MIME_TYPES[documentFormat] !== mimeType)) {
      throw invalidAttachment('附件文档格式与类型不符')
    }
    return { ...common, kind: 'file', mimeType, ...(documentFormat ? { documentFormat } : {}) }
  }
  if (item.kind === 'image' && isImageAttachmentId(id)) {
    const image = item as ImageAttachment
    return { ...common, kind: 'image', mimeType: image.mimeType, width: image.width, height: image.height }
  }
  throw invalidAttachment('附件 ID 与类型不符')
}

/** 新准入使用统一限制；只有读取既有记录或核实为原清单重放时使用历史沙盒预算。 */
export function parseChatAttachments(value: unknown, mode: 'host' | 'sandbox' = 'host'): readonly ChatAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidAttachment('附件清单格式无效')
  parseChatAttachmentIds(value.map((item) => item?.id))
  const limits = mode === 'sandbox' ? SANDBOX_CHAT_ATTACHMENT_LIMITS : CHAT_ATTACHMENT_LIMITS
  let total = 0
  let imageBytes = 0
  const items = value.map((raw) => {
    const item = projectChatAttachment(raw as Attachment)
    if (Object.keys(raw).length !== Object.keys(item).length || typeof item.fileName !== 'string' || !item.fileName ||
        typeof item.mimeType !== 'string' || !item.mimeType || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256) ||
        !Number.isSafeInteger(item.byteSize) || item.byteSize <= 0) throw invalidAttachment('附件描述无效')
    const maxBytes = item.kind === 'image' ? limits.image.maxFileBytes : limits.maxFileBytes
    if (item.byteSize > maxBytes) throw invalidAttachment(`单个${item.kind === 'image' ? '图片' : '附件'}不能超过 ${maxBytes / (1024 ** 2)} MiB`, 'ATTACHMENT_TOO_LARGE')
    if (item.kind === 'image' && (!CHAT_IMAGE_LIMITS.mimeTypes.includes(item.mimeType) || !Number.isSafeInteger(item.width) ||
        !Number.isSafeInteger(item.height) || item.width <= 0 || item.height <= 0 || item.width * item.height > CHAT_IMAGE_LIMITS.maxPixels)) {
      throw invalidAttachment('图片格式或尺寸无效')
    }
    if (item.kind === 'image') imageBytes += item.byteSize
    total += item.byteSize
    return item
  })
  if (imageBytes > limits.image.maxTotalBytes) throw invalidAttachment('每条消息图片合计不能超过 20 MiB', 'ATTACHMENT_LIMIT_EXCEEDED')
  if (total > limits.maxTotalBytes) throw invalidAttachment(`每条消息附件合计不能超过 ${limits.maxTotalBytes / (1024 ** 2)} MiB`, 'ATTACHMENT_LIMIT_EXCEEDED')
  return items
}

/** 仅识别图片头；命中后还须通过图片容器、像素与解码校验，不能自动回退为数据文件。 */
export function hasChatImageHeader(bytes: Uint8Array): boolean {
  const head = String.fromCharCode(...bytes.subarray(0, 16))
  return head.startsWith('\x89PNG') || head.startsWith('\xff\xd8') || head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'
}

/** 沙盒文件的稳定容器路径，不使用用户文件名作为路径段，仅保留安全的格式后缀。 */
export function sandboxChatFilePath(item: Pick<Attachment, 'id' | 'fileName'>): string {
  if (!isFileAttachmentId(item.id)) throw invalidAttachment('无效的会话附件 ID')
  const suffix = /\.[a-z0-9]{1,16}$/i.exec(item.fileName)?.[0]?.toLowerCase() ?? ''
  return `/attachments/${item.id}${suffix}`
}

/** 只识别候选容器，不能据此认定 ZIP/OLE 为 Excel；Gateway 还须验证实际结构。 */
export function detectChatDocumentFormat(bytes: Uint8Array): ChatDocumentFormat | undefined {
  const head = String.fromCharCode(...bytes.subarray(0, 8))
  if (head.startsWith('%PDF-')) return 'pdf'
  if (head.startsWith('PK\x03\x04')) return 'xlsx'
  if (head === '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1') return 'xls'
  return undefined
}

/** 文本及旧客户端准入只允许 UTF-8 和候选图片；已分类的文档不能按文本读取。 */
export function inspectChatBytes(bytes: Uint8Array, name: string): 'image' | 'file' {
  if (hasChatImageHeader(bytes)) return 'image'
  const head = String.fromCharCode(...bytes.subarray(0, 16))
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
