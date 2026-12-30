import { Info } from 'lucide-react'
import { cn } from '../../ui/utils.js'

/** 单仓和批量操作共用的会话提醒，不替代仓库状态提示或阻止操作。 */
export function GitTaskNotice({ className }: { className?: string }) {
  return <p role="status" className={cn('mt-3 flex items-start gap-2 text-[12px] text-muted-foreground', className)}>
    <Info aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
    <span>当前会话有未完成的任务或排队消息，文件可能继续变化。提交或推送前请核对改动。</span>
  </p>
}
