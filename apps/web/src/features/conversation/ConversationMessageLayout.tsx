import { memo, type ReactNode } from 'react'
import { cn } from '../../ui/utils.js'

/** 本地消息、正式历史和原位编辑共用气泡的尺寸；失败仅改变配色。 */
export function UserMessageBubble({ children, failed, editing, referenceSource }: {
  children: ReactNode; failed?: boolean; editing?: boolean; referenceSource?: boolean
}) {
  return <div data-reference-message={referenceSource && !editing ? '' : undefined} data-editing-user-message={editing ? '' : undefined}
    className={cn(editing ? 'w-full' : 'max-w-full',
      'space-y-2 whitespace-pre-wrap break-words rounded-2xl rounded-br-md px-4 py-2.5 text-[13px] leading-relaxed',
      failed ? 'bg-destructive-muted ring-1 ring-inset ring-destructive/40' : 'bg-primary-muted')}>
    {children}
  </div>
}

/** 乐观等待状态与已受理回复保留相同的标题高度。 */
export const ReplyHeading = memo(function ReplyHeading({ agentName, time, children }: { agentName: string; time: string; children?: ReactNode }) {
  return <div className="flex items-center gap-2 text-[12px] font-semibold">
    <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground shadow-[var(--shadow-keiko-sm)]">K</span>
    <span>{agentName}</span>
    {children}
    <span className="text-[11px] font-normal text-muted-foreground">{time}</span>
  </div>
})

/** 流式运行和等待受理共用等高的进度占位。 */
export function ReplyProgress({ label = '正在生成回复' }: { label?: string }) {
  return <div role="status" aria-label={label} className="flex h-4 items-center gap-1 text-muted-foreground">
    {[0, 140, 280].map((delay) => <span key={delay} aria-hidden="true"
      className="h-1.5 w-1.5 animate-run-dot-bounce rounded-full bg-current motion-reduce:animate-none"
      style={{ animationDelay: `${delay}ms` }} />)}
  </div>
}
