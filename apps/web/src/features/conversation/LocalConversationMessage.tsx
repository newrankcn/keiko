import { memo } from 'react'
import { CircleAlert, RotateCw } from 'lucide-react'
import type { LocalConversationMessage as LocalMessage } from '../../models/conversation/conversation-submission.js'
import { MessageReferences } from './ContentReferences.js'
import { UserInputText } from './UserInputText.js'
import { LocalMessageImages } from './MessageImages.js'
import { ReplyHeading, ReplyProgress, UserMessageBubble } from './ConversationMessageLayout.js'

/** 未收到正式快照时只渲染本地内容；失败保留原位，操作不修改历史记录。 */
export const LocalConversationMessage = memo(function LocalConversationMessage({ message, agentName, onRetry, onDismiss }: {
  message: Exclude<LocalMessage, { status: 'linked' }>
  agentName: string
  onRetry?: (id: string) => Promise<boolean>
  onDismiss: (id: string) => void
}) {
  const time = new Date(message.createdAt).toLocaleTimeString()
  return <article className="space-y-5" data-local-message={message.status}>
    <div className="ml-auto flex w-[85%] flex-col items-end">
      <UserMessageBubble failed={message.status === 'failed'}>
        <LocalMessageImages images={message.images} />
        {message.input && <div><UserInputText input={message.input} commandSpans={message.commandSpans} /></div>}
        <MessageReferences references={message.references} showPreview={!message.input && !message.images.length} />
      </UserMessageBubble>
      <div className="mt-1 max-w-full break-all text-right text-[11px] text-muted-foreground">
        Web · {time}
        {message.status === 'sending' && <span role="status"> · {message.queued ? '正在加入队列' : '发送中'}</span>}
      </div>
      {message.status === 'failed' && <div className="mt-1.5 flex max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-1 text-[12px]">
        <span role="status" className="min-w-0 break-words text-right text-destructive">
          <CircleAlert aria-hidden="true" className="mr-1 inline size-3.5 align-text-bottom" />发送失败：{message.error}
        </span>
        <button type="button" disabled={!onRetry} onClick={() => void onRetry?.(message.id)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-destructive hover:bg-destructive-muted disabled:opacity-50">
          <RotateCw aria-hidden="true" className="size-3" />重试
        </button>
        <button type="button" aria-label="移除失败消息" onClick={() => onDismiss(message.id)}
          className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground">移除</button>
      </div>}
    </div>
    {message.status !== 'failed' && !message.queued && <div className="space-y-2">
      <ReplyHeading agentName={agentName} time={time} />
      <div className="pl-7"><ReplyProgress label={message.status === 'sending' ? '等待消息受理' : undefined} /></div>
    </div>}
  </article>
})
