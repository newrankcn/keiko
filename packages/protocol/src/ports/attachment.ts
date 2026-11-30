import type { Attachment, ImageAttachment } from '../domain/attachment.js'
import type { Session } from '../domain/session.js'

/** 原生上下文图片的宿主文件边界；仅供受管执行器归档与恢复，不是通用文件授权。 */
export interface SessionAttachmentPort {
  /** 将图片归档到指定 Session；同内容的既有 ready 文件可供上下文复用，不复制上传原图。 */
  archive(session: Pick<Session, 'id' | 'agentId'>, image: { data: string; mimeType: string }): Promise<Attachment>
  /** 按已提交的不可变描述恢复图片；核对 Session、大小、MIME 与内容摘要。 */
  load(session: Pick<Session, 'id' | 'agentId'>, attachment: Attachment): Promise<{ data: string; mimeType: string }>
}

/** 图片输入宿主边界；调用方不得用客户端路径代替会话内已上传的 ID。 */
export interface ImageAttachmentPort {
  /** 校验同会话 ready 图片的完整性与输入限额；允许同一附件用于多条输入。 */
  resolve(sessionId: string, ids: readonly string[]): Promise<readonly ImageAttachment[]>
  /** 仅从当前已认领输入的正式清单读取引导图片。 */
  readInput(inputRef: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
  /** 只读取指定 Run 正式清单内的图片；文件缺失或描述不一致时明确失败。 */
  read(runId: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }>
}
