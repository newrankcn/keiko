import type { Attachment, ChatAttachment, ImageAttachment } from '../domain/attachment.js'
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

/** 只解析同会话合法附件；仅本地输入能引用聊天文件。 */
export interface ChatAttachmentPort {
  resolve(sessionId: string, ids: readonly string[], local?: boolean): Promise<readonly ChatAttachment[]>
  /** 只允许活动 Run 读取本会话已正式送达的用户文本附件。 */
  readText?(context: { agentId: string; sessionId: string; runId: string }, id: string, signal: AbortSignal): Promise<string>
  /** 仅从当前已认领输入的正式清单读取引导图片。 */
  readInput(inputRef: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
  /** 只读取指定 Run 正式清单内的图片；文件缺失或描述不一致时明确失败。 */
  read(runId: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
}
