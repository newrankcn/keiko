import type { ContentReference } from '@keiko/protocol/domain'
import { ChevronDown, Quote, X } from 'lucide-react'

/** 引用原文与用户批注均按纯文本展示；展开状态不改变发送内容，移除由所属草稿管理。 */
export function ContentReferenceCards({ references, onRemove, disabled = false }: {
  references: readonly ContentReference[]
  onRemove?: (id: string) => void
  disabled?: boolean
}) {
  return <div className={`min-w-0 space-y-2 ${onRemove ? 'max-h-[min(12rem,30dvh)] overflow-y-auto' : ''}`}>
    {references.map((reference, index) => <div key={reference.id}
      className="flex min-w-0 items-start gap-1 border-l-2 border-foreground/25 bg-muted/40 px-2 py-1.5">
      <details className="group/reference min-w-0 flex-1">
        <summary className="cursor-pointer list-none rounded py-1 text-[12px] text-muted-foreground focus-visible:outline focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 items-center gap-2">
            <Quote aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="shrink-0 font-medium text-foreground">引用 {index + 1}</span>
            <span className="min-w-0 flex-1 truncate">{reference.content.replace(/\s+/g, ' ')}</span>
            <span className="shrink-0 tabular-nums">{Array.from(reference.content).length} 字</span>
            <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 transition-transform group-open/reference:rotate-180" />
          </span>
          {reference.comment && <span className="mt-1 flex min-w-0 gap-1.5 pl-5 group-open/reference:hidden">
            <span className="shrink-0 font-medium">批注</span>
            <span className="min-w-0 truncate text-foreground">{reference.comment.replace(/\s+/g, ' ').slice(0, 120)}</span>
          </span>}
        </summary>
        <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words pb-1 text-[12px] leading-6 text-foreground">
          {reference.content}
          {reference.comment && <div className="mt-1 border-t border-border/60 pt-1">
            <span className="mr-1.5 font-medium text-muted-foreground">批注</span>{reference.comment}
          </div>}
        </div>
      </details>
      {onRemove && <button type="button" disabled={disabled} aria-label={`移除引用 ${index + 1}`}
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        onClick={() => onRemove(reference.id)}><X aria-hidden="true" className="h-3.5 w-3.5" /></button>}
    </div>)}
  </div>
}

/** 正式消息与提交占位共用折叠摘要；保留完整引用，无引用时不渲染入口。 */
export function MessageReferences({ references }: { references?: readonly ContentReference[] }) {
  if (!references?.length) return null
  return <details className="group/references min-w-0 border-t border-foreground/10 pt-2">
    <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 rounded text-[12px] text-muted-foreground focus-visible:outline focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
      <Quote aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0">引用内容 · {references.length} 段</span>
      <span className="min-w-0 flex-1 truncate">{references[0].content.replace(/\s+/g, ' ')}</span>
      <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 transition-transform group-open/references:rotate-180" />
    </summary>
    <div className="mt-2"><ContentReferenceCards references={references} /></div>
  </details>
}
