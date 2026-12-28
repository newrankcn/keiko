import { memo, useEffect, useState, type ReactNode } from 'react'
import type { RunStatus } from '@keiko/protocol/domain'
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

/** 本地消息等待正式 Run 接管时的占位，与正式 Run 的提示等高。 */
export function ReplyProgress({ label = '正在生成回复' }: { label?: string }) {
  return <div role="status" aria-label={label} className="flex h-4 items-center gap-1 text-muted-foreground">
    {[0, 140, 280].map((delay) => <span key={delay} aria-hidden="true"
      className="h-1.5 w-1.5 animate-run-dot-bounce rounded-full bg-current motion-reduce:animate-none"
      style={{ animationDelay: `${delay}ms` }} />)}
  </div>
}

function formatRunElapsed(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return `${hours ? `${hours}时` : ''}${hours || minutes ? `${minutes}分` : ''}${seconds % 60}秒`
}

/** 按本次开始时间显示经过时长；每秒重算以避免后台节流积累误差，卸载或离开运行态时停止刷新。 */
export function RunReplyProgress({ status, startedAt }: {
  status: Extract<RunStatus, 'pending' | 'running' | 'cancelling'>; startedAt: string
}) {
  const start = Date.parse(startedAt)
  const ticking = status === 'running' && Number.isFinite(start)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!ticking) return
    const update = () => setNow(Date.now())
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [ticking])

  const label = ticking ? `已运行 ${formatRunElapsed(Math.max(0, Math.floor((now - start) / 1_000)))}`
    : status === 'pending' ? '等待执行' : status === 'cancelling' ? '正在停止…' : '运行中'
  return <div role={ticking ? 'timer' : 'status'} className="flex h-4 items-center text-[12px] text-muted-foreground tabular-nums">{label}</div>
}
