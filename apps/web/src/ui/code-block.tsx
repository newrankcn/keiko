import { Fragment, useEffect, useRef, useState } from 'react'
import { Check, Copy, WrapText } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from './utils.js'
import { IconButton } from './icon-button.js'
import { useHighlightedCode } from './use-highlighted-code.js'

interface CodeBlockProps {
  code: string
  language?: string
  className?: string
  maxHeight?: string
  title?: string
  lineNumbers?: boolean
  incomplete?: boolean
}

/** 复用同一代码容器展示正文围栏、审批参数和工具输出，按场景启用行号和折行。 */
export function CodeBlock({ code, language, className, maxHeight = '240px', title, lineNumbers = false, incomplete = false }: CodeBlockProps) {
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const highlighted = useHighlightedCode(code, incomplete ? undefined : language)
  const trailingNewline = code.endsWith('\n')
  const sourceLines = lineNumbers && !incomplete && code.length <= 64 * 1024
    ? (trailingNewline ? code.slice(0, -1) : code).split('\n') : null
  const numbered = sourceLines !== null && sourceLines.length <= 2000
  const label = title || language
  const hasHeader = label || lineNumbers

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      clearTimeout(copyTimer.current)
      setCopied(true)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
      toast.error('复制失败，请重试')
    }
  }

  const actions = <div data-reference-excluded="" className={cn('flex shrink-0 gap-1', !hasHeader && 'absolute right-2 top-2 z-10')}>
    {lineNumbers && <IconButton type="button" size="icon-sm" variant="ghost" aria-label="自动换行" aria-pressed={wrap}
      className="size-6" onClick={() => setWrap(!wrap)}>
      <WrapText aria-hidden="true" className="size-3.5" />
    </IconButton>}
    <IconButton type="button" size="icon-sm" variant="outline" aria-label={copied ? '已复制' : '复制内容'}
      disabled={incomplete} onClick={() => void copy()} className="size-6 rounded-full bg-card/85 shadow-none">
      {copied ? <Check aria-hidden="true" className="size-3 text-success" /> : <Copy aria-hidden="true" className="size-3 text-muted-foreground" />}
    </IconButton>
  </div>

  return <div data-slot="code-block" className={cn('relative min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-code-background font-mono text-[12px] text-foreground', className)}>
    {hasHeader ? <div data-reference-excluded="" className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5 font-sans text-[11px] text-muted-foreground">
      <span className="min-w-0 truncate" title={label}>{label}</span>{actions}
    </div> : actions}
    <pre tabIndex={0} aria-label={label || '代码或文本输出'} style={{ maxHeight }} data-slot="code-block-content"
      className={cn('overflow-auto p-2.5 leading-relaxed selection:bg-primary-muted selection:text-primary scrollbar-thin',
        !hasHeader && 'pr-12', wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre')}>
      <code>{numbered ? sourceLines.map((line, index) => (
        <Fragment key={index}>
          <span className={cn('inline-flex min-h-[1lh] min-w-full align-top', wrap ? 'w-full' : 'w-max')}>
            <span aria-hidden="true" data-reference-excluded="" className="mr-3 w-[4ch] shrink-0 select-none text-right tabular-nums text-muted-foreground">{index + 1}</span>
            <span className="min-w-0 flex-1">
              {highlighted?.[index]?.map((token, tokenIndex) => (
                <span key={tokenIndex} style={{ color: token.color }}>{token.content}</span>
              )) ?? line}
            </span>
          </span>{index + 1 < sourceLines.length || trailingNewline ? '\n' : null}
        </Fragment>
      )) : code}</code>
    </pre>
  </div>
}
