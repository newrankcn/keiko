import type { ContentReference } from '@keiko/protocol/domain'
import { ChevronDown, MessageSquareText, Quote, X } from 'lucide-react'

const summaryClassName = 'flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-0.5 text-xs leading-5 text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden'
const textClassName = 'overflow-y-auto whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground scrollbar-thin focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'

/** 批注与原文独立呈现，收起只隐藏原文；移除仍由所属草稿管理。 */
export function ContentReferenceCards({ references, showPreview = false, onRemove, disabled = false }: {
  references: readonly ContentReference[]
  showPreview?: boolean
  onRemove?: (id: string) => void
  disabled?: boolean
}) {
  return <div className={`min-w-0 space-y-1.5 ${onRemove ? 'max-h-[min(12rem,30dvh)] overflow-y-auto scrollbar-thin' : ''}`}>
    {references.map(({ id, content, comment }, index) => {
      const label = `${comment ? '批注' : '引用'}${references.length > 1 ? ` ${index + 1}` : ''}`
      return <div key={id}
        className={`flex min-w-0 items-start gap-1 rounded-lg border-l-2 bg-muted/40 px-2 py-1 ${comment ? 'border-brand-accent/50' : 'border-foreground/15'}`}>
        <div className="min-w-0 flex-1">
          {comment && <div className="mb-0.5 px-1">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <MessageSquareText aria-hidden="true" className="size-3.5 shrink-0" />{label}
            </div>
            <p tabIndex={0} className={`max-h-32 text-[13px] ${textClassName}`}>{comment}</p>
          </div>}
          <details className="group/reference min-w-0">
            <summary className={summaryClassName} aria-label={comment && references.length > 1 ? `查看原文（${label}）` : undefined}>
              {comment ? <span>查看原文</span> : <>
                <Quote aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="shrink-0 font-medium">{label}</span>
                {showPreview && <span className="min-w-0 flex-1 truncate group-open/reference:hidden">{content.replace(/\s+/g, ' ')}</span>}
              </>}
              <ChevronDown aria-hidden="true" className="ml-auto size-3.5 shrink-0 transition-transform group-open/reference:rotate-180 motion-reduce:transition-none" />
            </summary>
            <div className="mt-1 rounded-md bg-background/60 px-2 py-1.5">
              <div className="text-[11px] tabular-nums text-muted-foreground">{Array.from(content).length} 字</div>
              <p tabIndex={0} className={`max-h-48 text-xs ${textClassName}`}>{content}</p>
            </div>
          </details>
        </div>
        {onRemove && <button type="button" disabled={disabled} aria-label={`移除${label}`}
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          onClick={() => onRemove(id)}><X aria-hidden="true" className="size-3.5" /></button>}
      </div>
    })}
  </div>
}

/** 正式消息与发送占位共用展示；仅多段纯引用收进分组，避免藏起用户批注。 */
export function MessageReferences({ references, showPreview = false }: {
  references?: readonly ContentReference[]
  showPreview?: boolean
}) {
  if (!references?.length) return null
  if (references.length === 1 || references.some((reference) => reference.comment)) {
    return <ContentReferenceCards references={references} showPreview={showPreview && references.length === 1} />
  }
  return <details className="group/references min-w-0">
    <summary className={summaryClassName}>
      <Quote aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="font-medium">{references.length} 段引用</span>
      <ChevronDown aria-hidden="true" className="ml-auto size-3.5 shrink-0 transition-transform group-open/references:rotate-180 motion-reduce:transition-none" />
    </summary>
    <div className="mt-1.5"><ContentReferenceCards references={references} /></div>
  </details>
}
