import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronDown, CornerDownLeft, Loader2, MessageCircleQuestion } from 'lucide-react'
import { QUESTION_LIMITS, parseQuestionResolution, type QuestionAnswer, type RunQuestion } from '@keiko/protocol/domain'
import { gatewayClient } from '../../models/gateway/api.js'
import { GatewayConnectionError } from '@keiko/gateway-client'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { Textarea } from '../../ui/textarea.js'

/** 同会话切换期间保留答案，组件卸载即释放；普通消息草稿由原 PromptComposer 独立管理。 */
export interface QuestionDraft { index: number; answers: Map<string, QuestionAnswer> }

/** 在当前底部输入位置收集一组答案；折叠保留进度与答案，提交只作用于原 Run。 */
export function QuestionComposer({ question, drafts, disabled, onResolved, onStop }: {
  question: RunQuestion
  drafts: Map<string, QuestionDraft>
  disabled: boolean
  onResolved: () => Promise<void>
  onStop: () => void
}) {
  const key = `${question.runId}:${question.id}`
  const [draft, setDraft] = useState<QuestionDraft>(() => drafts.get(key) ?? { index: 0, answers: new Map() })
  const [expanded, setExpanded] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lock = useRef(false)
  const panelRef = useRef<HTMLElement>(null)
  const titleId = useId()
  useEffect(() => { panelRef.current?.focus({ preventScroll: true }) }, [key, draft.index])
  const item = question.questions[draft.index]
  const answer = draft.answers.get(item.id) ?? { questionId: item.id, selectedOptionIds: [], text: '' }
  const valid = (answer: QuestionAnswer | undefined) => Boolean(answer && (answer.selectedOptionIds.length || answer.text.trim()))
  const save = (next: QuestionDraft) => { drafts.set(key, next); setDraft(next); setError(null) }
  const update = (next: QuestionAnswer) => save({ ...draft, answers: new Map(draft.answers).set(item.id, next) })
  const move = (index: number) => save({ ...draft, index })
  const submit = async (skip = false) => {
    if (lock.current || disabled) return
    let input: ReturnType<typeof parseQuestionResolution>
    try {
      input = parseQuestionResolution(question, skip ? { action: 'skip' } : { action: 'answer', answers: question.questions.map((item) => draft.answers.get(item.id)) })
    } catch (cause) {
      const missing = question.questions.findIndex((item) => !valid(draft.answers.get(item.id)))
      if (missing >= 0) move(missing)
      setError((cause as Error).message)
      return
    }
    lock.current = true
    setSubmitting(true)
    setError(null)
    try {
      await gatewayClient.resolveQuestion(question.runId, question.id, input)
      drafts.delete(key)
      await onResolved()
    } catch (cause) {
      setError(`提交失败：${(cause as Error).message}`)
      if (cause instanceof GatewayConnectionError && (cause.code === GATEWAY_ERROR_CODES.QUESTION_CONFLICT || cause.code === GATEWAY_ERROR_CODES.QUESTION_NOT_FOUND)) void onResolved().catch(() => undefined)
    } finally { lock.current = false; setSubmitting(false) }
  }
  const next = () => {
    if (lock.current || disabled) return
    if (!valid(answer)) { setError('请选择候选，或输入你的答案'); return }
    if (draft.index < question.questions.length - 1) move(draft.index + 1)
    else void submit()
  }
  const locked = disabled || submitting
  const lastQuestion = draft.index === question.questions.length - 1
  return <section ref={panelRef} tabIndex={-1} aria-labelledby={titleId} aria-busy={submitting}
    className="flex max-h-[min(32rem,60dvh)] min-h-0 flex-col px-3 pb-2 pt-3.5 text-sm outline-none sm:px-4"
    onKeyDown={(event) => {
      if (!expanded || locked || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      const target = event.target as HTMLElement
      if (target.closest('button')) return
      const isTextInput = target instanceof HTMLTextAreaElement || target.isContentEditable
      if (event.key === 'Enter' && (!isTextInput || event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        next()
      }
    }}>
    <header className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-1 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]">
      <MessageCircleQuestion aria-hidden="true" className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
      <h3 id={titleId} title={expanded ? undefined : item.prompt}
        className={`min-w-0 text-sm font-medium leading-6 ${expanded ? 'max-h-28 overflow-y-auto whitespace-pre-wrap break-words' : 'truncate'}`}>{item.prompt}</h3>
      {question.questions.length > 1 && <nav aria-label="问题导航" className="col-start-2 row-start-2 flex items-center justify-self-end gap-1 text-muted-foreground sm:col-start-3 sm:row-start-1">
        {expanded && <Button type="button" size="icon-sm" variant="ghost" aria-label="上一题" disabled={locked || draft.index === 0}
          className="text-muted-foreground" onClick={() => move(draft.index - 1)}><ArrowLeft className="h-3.5 w-3.5" /></Button>}
        <span aria-live="polite" className="whitespace-nowrap text-xs tabular-nums">第 {draft.index + 1} / {question.questions.length} 题</span>
        {expanded && <Button type="button" size="icon-sm" variant="ghost" aria-label="下一题" disabled={locked || lastQuestion}
          className="text-muted-foreground" onClick={() => move(draft.index + 1)}><ArrowRight className="h-3.5 w-3.5" /></Button>}
      </nav>}
      <Button type="button" size="sm" variant="ghost" aria-label={expanded ? '收起问答' : '展开问答'}
        aria-expanded={expanded} aria-controls={`${titleId}-content`} onClick={() => setExpanded((value) => !value)}
        className="col-start-3 row-start-1 gap-1 text-muted-foreground sm:col-start-4">
        <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`} />
        {expanded ? '收起' : '展开'}
      </Button>
    </header>
    <div id={`${titleId}-content`} hidden={!expanded} className={expanded ? 'flex min-h-0 flex-col' : 'hidden'}>
      <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-1 py-3">
        {item.options && <fieldset disabled={locked} aria-labelledby={titleId} className="space-y-1.5">
          <legend className="sr-only">{item.type === 'multiple' ? '可多选，也可直接输入答案' : '可单选，也可直接输入答案'}</legend>
          {item.options.map((option, index) => {
            const checked = answer.selectedOptionIds.includes(option.id)
            return <label key={option.id} className={`flex cursor-pointer items-start gap-3 rounded-xl border px-2.5 py-2.5 transition-colors focus-within:ring-2 focus-within:ring-ring/30 ${checked ? 'border-primary/25 bg-primary/5' : 'border-transparent hover:bg-muted/50'} ${locked ? 'cursor-default opacity-60' : ''}`}>
              <input type={item.type === 'multiple' ? 'checkbox' : 'radio'} name={`${key}:${item.id}`} checked={checked}
                className="peer sr-only" onChange={() => update({ ...answer, selectedOptionIds: item.type === 'multiple'
                  ? checked ? answer.selectedOptionIds.filter((id) => id !== option.id) : [...answer.selectedOptionIds, option.id]
                  : [option.id] })} />
              <span aria-hidden="true" className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-xs tabular-nums ${checked ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>{index + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="block whitespace-pre-wrap break-words text-sm leading-6">{option.label}</span>
                {option.description && <span className="mt-0.5 block whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{option.description}</span>}
              </span>
              {item.type === 'multiple' && checked && <Check aria-hidden="true" className="mt-1 h-3.5 w-3.5 shrink-0 text-primary" />}
            </label>
          })}
        </fieldset>}
        <div className="space-y-2 px-2.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <label htmlFor={`${titleId}-answer`} className="text-xs text-muted-foreground">{item.options ? '补充说明，或直接输入你的答案' : '你的答案'}</label>
            {answer.selectedOptionIds.length > 0 && <button type="button" disabled={locked}
              className="rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50"
              onClick={() => update({ ...answer, selectedOptionIds: [] })}>清除选择</button>}
          </div>
          <Textarea id={`${titleId}-answer`} value={answer.text} disabled={locked} maxLength={QUESTION_LIMITS.textLength} rows={2}
            aria-describedby={error ? `${titleId}-error` : undefined}
            placeholder="请填写你的答案…" className="max-h-36 min-h-20 resize-y rounded-lg bg-background text-[13px] focus-visible:ring-ring/20"
            onChange={(event) => update({ ...answer, text: event.target.value })} />
        </div>
      </div>
      {error && <p id={`${titleId}-error`} role="alert" className="px-3.5 pb-2 text-xs text-destructive">{error}</p>}
      {disabled && <p role="status" className="px-3.5 pb-2 text-xs text-muted-foreground">暂时无法提交，当前回答草稿会保留。</p>}
      <footer className="flex shrink-0 items-center justify-between gap-2 px-1 pt-1">
        <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={onStop}>停止任务</Button>
        <div className="flex items-center gap-2">
          <span className="mr-1 hidden text-[11px] text-muted-foreground sm:inline">Ctrl / ⌘ + Enter {lastQuestion ? '提交' : '继续'}</span>
          <Button type="button" size="sm" variant="ghost" disabled={locked} aria-label="跳过本次提问" title="跳过本次提问" onClick={() => void submit(true)}>跳过</Button>
          <Button type="button" size="sm" className="gap-1.5 rounded-lg" disabled={locked || !valid(answer)} onClick={next}>
            {submitting ? <><Loader2 className="h-3.5 w-3.5 animate-spin" />提交中…</> : <>{lastQuestion ? '提交回答' : '继续'}<CornerDownLeft aria-hidden="true" className="h-3.5 w-3.5 opacity-70" /></>}
          </Button>
        </div>
      </footer>
    </div>
  </section>
}
