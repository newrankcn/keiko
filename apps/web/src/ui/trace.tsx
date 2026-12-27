import { ChevronRight, Loader2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './collapsible.js'
import { cn } from './utils.js'

interface TraceProps {
  label: string
  icon: LucideIcon
  description?: string | null
  tone?: 'warning' | 'error'
  running?: boolean
  /** 行内入口让展开箭头紧邻短标题，不限制下方明细宽度。 */
  compact?: boolean
  trailing?: ReactNode
  /** 折叠触发行下方常驻展示的补充区域（如任务进度条），收起时依然可见。 */
  between?: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  contentClassName?: string
  children: ReactNode
}

/** 工具、思考摘要与任务规划共用的紧凑折叠行，业务状态由调用方提供。 */
export function Trace({ label, icon: Icon, description, tone, running, compact, trailing, between, open, onOpenChange, contentClassName, children }: TraceProps) {
  return <Collapsible open={open} onOpenChange={onOpenChange} data-slot="trace" className="min-w-0 text-[12px] text-muted-foreground">
    <CollapsibleTrigger type="button" data-slot="trace-collapsible-trigger"
      className={cn('group/trace flex min-w-0 select-none items-center gap-2 rounded-xl px-2 py-1.5 text-left transition-[transform,background-color,color] duration-150 ease-[var(--ease-keiko-out)] hover:bg-accent/55 active:scale-[0.99] motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30',
        compact ? 'w-fit max-w-full cursor-pointer hover:text-foreground' : 'w-full')}>
      <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', tone === 'warning' && 'text-warning', tone === 'error' && 'text-destructive')} />
      <span data-slot="trace-title" title={label} className={cn('min-w-0 truncate', (!compact || running) && 'font-medium text-foreground',
        description ? 'max-w-[65%]' : !compact && 'flex-1', tone === 'warning' && 'text-warning', tone === 'error' && 'text-destructive')}>
        {label}
      </span>
      {description && <span title={description} className="min-w-0 flex-1 truncate font-mono text-[11px]">{description}</span>}
      {trailing}
      {running && <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />}
      <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform duration-200 ease-[var(--ease-keiko-spring)] group-data-[state=open]/trace:rotate-90 motion-reduce:transition-none" />
    </CollapsibleTrigger>
    {between}
    <CollapsibleContent data-slot="trace-collapsible-content" className={cn('min-w-0', contentClassName)}>
      {children}
    </CollapsibleContent>
  </Collapsible>
}
