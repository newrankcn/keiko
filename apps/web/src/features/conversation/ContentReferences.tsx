import type { CommandSpan, ContentReference } from '@keiko/protocol/domain'
import { X } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../../ui/dialog.js'
import { UserInputText } from './UserInputText.js'

/** 用所在编辑区或消息列限制预览宽度；只有引号内的文字参与省略。 */
function ReferencePreview({ content }: { content: string }) {
  return <Dialog>
    <DialogTrigger asChild>
      <button type="button" className="inline-flex min-w-0 max-w-[min(100%,66cqi,28em)] cursor-pointer items-baseline rounded-sm text-left font-medium text-sky-700 hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring dark:text-sky-300">
        <span className="sr-only">查看原文：</span>
        <span aria-hidden="true" className="shrink-0">“</span>
        <span className="min-w-0 truncate">{content.replace(/\s+/g, ' ').trim()}</span>
        <span aria-hidden="true" className="shrink-0">”</span>
      </button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="w-[calc(100%_-_2rem)] gap-3 p-4 sm:p-6">
      <DialogTitle className="pr-8">引用原文</DialogTitle>
      <div tabIndex={0} role="region" aria-label="完整原文"
        className="max-h-[min(65dvh,26rem)] min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere rounded-sm text-sm leading-relaxed focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">{content}</div>
    </DialogContent>
  </Dialog>
}

/** 在正文编辑器之外逐条编辑或移除批注；长列表在自身范围内滚动。 */
export function ContentReferenceDraftList({ references, onCommentChange, onRemove, disabled = false }: {
  references: readonly ContentReference[]
  onCommentChange: (id: string, comment: string) => void
  onRemove: (id: string) => void
  disabled?: boolean
}) {
  if (!references.length) return null
  return <div data-reference-excluded="" className="max-h-[min(4.5rem,25dvh)] min-w-0 overflow-y-auto overscroll-contain text-[14px] leading-6 [scrollbar-width:thin]">
    {references.map(({ id, content, comment }, index) => <div key={id} className="flex min-w-0 items-start gap-1">
      <div className="@container flex min-w-0 flex-1 flex-wrap items-start gap-x-1">
        <ReferencePreview content={content} />
        <textarea rows={1} value={comment ?? ''} disabled={disabled} placeholder="添加批注…"
          aria-label={references.length > 1 ? `第 ${index + 1} 条批注内容` : '批注内容'}
          className="field-sizing-content min-h-6 min-w-0 max-w-full flex-[1_1_8rem] resize-none whitespace-pre-wrap wrap-anywhere rounded-sm bg-transparent px-1 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
          onChange={(event) => onCommentChange(id, event.currentTarget.value)} />
      </div>
      <button type="button" disabled={disabled} aria-label={references.length > 1 ? `移除第 ${index + 1} 条引用` : '移除引用'}
        className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
        onClick={() => onRemove(id)}><X aria-hidden="true" className="size-3.5" /></button>
    </div>)}
  </div>
}

/** 发送占位与正式消息共用排版，只允许正式正文进入选区引用。 */
export function UserMessageContent({ input, commandSpans, references, referenceSource }: {
  input: string
  commandSpans?: readonly CommandSpan[]
  references?: readonly ContentReference[]
  referenceSource?: boolean
}) {
  const body = input.trim() ? <span data-reference-source={referenceSource ? '' : undefined} className="whitespace-pre-wrap wrap-anywhere">
    <UserInputText input={input} commandSpans={commandSpans} />
  </span> : null
  const single = references?.length === 1 ? references[0] : undefined
  if (single && !single.comment && body) {
    return <div className="whitespace-normal"><ReferencePreview content={single.content} />{' '}{body}</div>
  }
  return <>
    {references && references.length > 0 && <div data-reference-excluded="" className="space-y-0.5">
      {references.map(({ id, content, comment }) => <div key={id} className="whitespace-normal">
        <ReferencePreview content={content} />
        {comment && <>{' '}<span className="whitespace-pre-wrap wrap-anywhere text-foreground">{comment}</span></>}
      </div>)}
    </div>}
    {body && <div>{body}</div>}
  </>
}
