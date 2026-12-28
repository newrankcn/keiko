import type { CommandSpan, ContentReference } from '@keiko/protocol/domain'
import { Fragment, useState } from 'react'
import { FileText, MessageSquareText } from 'lucide-react'
import { updateReferenceComment, type DraftReference } from '../../models/conversation/content-reference-draft.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '../../ui/dialog.js'
import { UserInputText } from './UserInputText.js'

/** 只折叠预览中的空白；省略发生在引号内，原文与提交快照不变。 */
function ReferenceExcerpt({ content, annotated }: { content: string; annotated: boolean }) {
  return <>
    <span aria-hidden="true" className="shrink-0">“</span>
    {annotated && <MessageSquareText role="img" aria-label="含批注" className="mr-1 size-[1em] shrink-0 self-center" />}
    <span className="min-w-0 truncate">{content.replace(/\s+/g, ' ').trim()}</span>
    <span aria-hidden="true" className="shrink-0">”</span>
  </>
}

function ReferenceOriginal({ content }: { content: string }) {
  return <>
    <DialogTitle className="pr-8">引用原文</DialogTitle>
    <div tabIndex={0} role="region" aria-label="完整原文"
      className="max-h-[min(65dvh,26rem)] min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere rounded-sm text-sm leading-relaxed focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">{content}</div>
  </>
}

/** 基于调用方的最新草稿修改引用，不覆盖并行加入的条目。 */
export type ChangeReferences = (update: (current: readonly DraftReference[]) => readonly DraftReference[]) => void

/** 草稿和消息共用摘录与批注；仅摘录单行省略，批注在按钮外随正文换行。 */
export function InlineReference({ reference, onChange, onClose }: {
  reference: DraftReference
  onChange?: ChangeReferences
  onClose?: () => void
}) {
  const { id, content, comment, planTitle } = reference
  const [editing, setEditing] = useState<string | null>(null)
  const hasComment = Boolean(comment?.trim())
  return <span data-reference-excluded="" className="mx-0.5 whitespace-pre-wrap wrap-anywhere"><Dialog onOpenChange={(open) => { if (open) setEditing(null) }}>
    <DialogTrigger asChild>
      <button type="button" className="inline-flex max-w-[min(80%,30em)] cursor-pointer items-baseline align-baseline whitespace-nowrap text-left text-[#4d75a6] hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring dark:text-sky-300/85">
        <span className="sr-only">查看原文：</span>
        {planTitle && <>
          <FileText aria-hidden="true" className="mr-1 size-[1em] shrink-0 self-center text-[#185a9d] dark:text-sky-200" />
          <span className="mr-1 max-w-[min(32cqi,14em)] shrink-0 truncate font-medium text-[#185a9d] dark:text-sky-200">{planTitle}</span>
        </>}
        <ReferenceExcerpt content={content} annotated={hasComment} />
      </button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] gap-3 overflow-y-auto p-4 sm:p-6"
      onCloseAutoFocus={(event) => { if (onClose) { event.preventDefault(); onClose() } }}>
      <ReferenceOriginal content={content} />
      {editing === null ? <>
        {hasComment && onChange && <p className="whitespace-pre-wrap wrap-anywhere text-sm">{comment}</p>}
        {onChange && <div className="flex justify-between gap-2">
          <DialogClose asChild><Button size="sm" variant="ghost" className="text-destructive"
            onClick={() => onChange((current) => current.filter((item) => item.id !== id))}>移除引用</Button></DialogClose>
          <Button size="sm" variant="outline" onClick={() => setEditing(comment ?? '')}>{hasComment ? '编辑批注' : '添加批注'}</Button>
        </div>}
      </> : <>
        <textarea autoFocus rows={3} aria-label="批注内容" placeholder="写下批注…" value={editing} disabled={!onChange}
          className="w-full resize-y rounded-md border px-2.5 py-2 text-sm outline-none focus:border-ring"
          onChange={(event) => setEditing(event.currentTarget.value)} />
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
          <DialogClose asChild><Button size="sm" disabled={!onChange || (!hasComment && !editing.trim())}
            onClick={() => onChange?.((current) => updateReferenceComment(current, id, editing))}>保存</Button></DialogClose>
        </div>
      </>}
    </DialogContent>
  </Dialog>{hasComment && <>：{comment}</>}</span>
}

/** 同一正文只标记一个选区来源。跨引用划选时去掉排除节点即可还原原文，不拼入人为换行。 */
export function UserMessageContent({ input, commandSpans, references = [], referenceSource }: {
  input: string
  commandSpans?: readonly CommandSpan[]
  references?: readonly ContentReference[]
  referenceSource?: boolean
}) {
  if (!input && !references.length) return null
  const body = (from: number, to: number) => from < to
    ? <UserInputText input={input} commandSpans={commandSpans} from={from} to={to} /> : null
  // 旧列表均位于开头；同一位置按提交顺序渲染，不按是否带批注重新分组。
  return <span data-reference-source={referenceSource && input.trim() ? '' : undefined} className="whitespace-pre-wrap wrap-anywhere">
    {references.map((reference, index) => <Fragment key={reference.id}>
      {body(references[index - 1]?.offset ?? 0, reference.offset ?? 0)}
      <InlineReference reference={reference} />
    </Fragment>)}
    {body(references.at(-1)?.offset ?? 0, input.length)}
  </span>
}
