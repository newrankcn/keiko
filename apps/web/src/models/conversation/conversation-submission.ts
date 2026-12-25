import type { ContentReference, CommandSpan } from '@keiko/protocol/domain'
import type { LocalConversationImage } from './chat-images.js'

/** 未确认受理时，显式重试必须复用原请求的幂等键和投递方式。 */
export interface ConversationSendRequest {
  readonly signature: string
  readonly key: string
  readonly queued: boolean
}

/** 只用于当前页面的用户输入，不能作为正式 Run 或 Message 使用。 */
export interface LocalConversationInput {
  readonly id: string
  readonly afterRunId: string | null
  readonly input: string
  readonly createdAt: string
  readonly images: readonly LocalConversationImage[]
  readonly references: readonly ContentReference[]
  readonly commandSpans?: readonly CommandSpan[]
  readonly targetInboxId?: string
  /** 仅一键实施消息记录方案 ID，用于从卡片复用尚未确认的发送。 */
  readonly implementationPlanId?: string
  readonly queued: boolean
}

/** 气泡从发送中进入受理或失败；正式 Run 到达后只保留其对应的时间线键。 */
export type LocalConversationMessage =
  | (LocalConversationInput & (
    | { readonly status: 'sending' }
    | { readonly status: 'accepted'; readonly runId: string }
    | { readonly status: 'failed'; readonly error: string; readonly request?: ConversationSendRequest }
  ))
  // 正式快照接管展示后只保留 DOM 键，不再保留本地正文或图片。
  | { readonly status: 'linked'; readonly id: string; readonly runId: string }

/** 无本地消息时共用空数组，避免订阅方收到无关草稿的更新。 */
export const NO_LOCAL_CONVERSATION_MESSAGES: readonly LocalConversationMessage[] = []
