import type { Attachment, ChatAttachment, ChatDocumentReadOptions, ChatDocumentReadResult, ImageAttachment } from '../domain/attachment.js'
import type { Session } from '../domain/session.js'

/** 兼容仅处理图片的宿主。 */
export interface ImageAttachmentPort extends ChatAttachmentPort {
  resolve(sessionId: string, ids: readonly string[]): Promise<readonly ImageAttachment[]>
}

/** 原生上下文图片的宿主文件边界；仅供受管执行器归档与恢复，不是通用文件授权。 */
export interface SessionAttachmentPort {
  /** 按首次输入或已认领的引导定位原清单；供原生图片槽位复用精确 ID，不授予工具读取权限。 */
  inputAttachments?(session: Pick<Session, 'id' | 'agentId'>, runId: string, inputRef?: string): readonly ChatAttachment[]
  /** 工具结果等没有原始用户清单的图片按内容归档，禁止跨会话复用。 */
  archive(session: Pick<Session, 'id' | 'agentId'>, image: { data: string; mimeType: string }): Promise<Attachment>
  /** 按已提交的不可变描述恢复图片；核对 Session、大小、MIME 与内容摘要。 */
  load(session: Pick<Session, 'id' | 'agentId'>, attachment: Attachment): Promise<{ data: string; mimeType: string }>
}

/** 受信执行器提供定位线索，宿主仍须核对已受理记录、修订与原有序清单。 */
export type ChatAttachmentReuse =
  | { kind: 'queued'; inputRef: string; revision: number; steerRunId?: string }
  | { kind: 'edit-input'; inputRef: string; revision: number }
  | { kind: 'edit-run'; runId: string }

/** 附件读取只由活动 Run 授权，模型参数不能覆盖这些归属。 */
export interface ChatAttachmentReadContext { agentId: string; sessionId: string; runId: string }

/** 只解析同会话合法附件；仅本地输入能引用聊天文件。 */
export interface ChatAttachmentPort {
  resolve(sessionId: string, ids: readonly string[], local?: boolean, reuse?: ChatAttachmentReuse): Promise<readonly ChatAttachment[]>
  /** 只允许活动 Run 读取本会话已正式送达的用户文本附件。 */
  readText?(context: ChatAttachmentReadContext, id: string, signal: AbortSignal): Promise<string>
  /** 分段提取已验证 PDF 或 Excel 的内容；不接收文件路径，不执行文档代码。 */
  readDocument?(context: ChatAttachmentReadContext, id: string, options: ChatDocumentReadOptions, budget: number, signal: AbortSignal): Promise<ChatDocumentReadResult>
  /** 仅从当前已认领输入的正式清单读取引导图片。 */
  readInput(inputRef: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
  /** 只读取指定 Run 正式清单内的图片；文件缺失或描述不一致时明确失败。 */
  read(runId: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
}
