import type { WebReplyTarget } from '@keiko/protocol/domain'
import { getChannelDisplayLabel } from '../workspace/session-source.js'

/** 相同群聊的不同机器人有各自的回复地址，收件引用不参与地址判等。 */
export function replyAddress(target: Omit<WebReplyTarget, 'inboxId'>): string {
  return JSON.stringify([target.channelType, target.accountId, target.peer.kind, target.peer.id])
}

/** 窄屏优先展示接收方，再标注渠道和机器人账号。 */
export function replyTargetLabel(target: WebReplyTarget): string {
  const peer = target.peer.kind === 'group' ? `群 ${target.peer.id}` : target.peer.id
  return `${peer} · ${getChannelDisplayLabel(target.channelType)} · ${target.accountId}`
}

/** 草稿只保存选中的收件和手动选择状态，可用地址由当前会话重新加载。 */
export interface ReplySelection {
  sessionId: string
  selected: WebReplyTarget | null
  manual: boolean
}

/** 首次进入或提交成功后仅独立单目标会自动勾选。刷新不替换原收件引用，防止目标漂移。 */
export function resolveReplySelection(sessionId: string, shared: boolean, targets: readonly WebReplyTarget[],
  previous?: ReplySelection | null): ReplySelection {
  const single = !shared && targets.length === 1 ? targets[0]! : null
  if (previous?.sessionId !== sessionId) return { sessionId, selected: single, manual: false }
  const { selected, manual } = previous
  if (selected && !targets.some((item) => replyAddress(item) === replyAddress(selected))) {
    return { sessionId, selected: null, manual: true }
  }
  if (manual) return previous
  return { sessionId, selected: single ? selected ?? single : null, manual }
}
