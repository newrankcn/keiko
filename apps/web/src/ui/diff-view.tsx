import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, WrapText } from 'lucide-react'
import { toast } from 'sonner'
import { IconButton } from './icon-button.js'
import { cn } from './utils.js'

type DiffLineKind = 'added' | 'removed' | 'context' | 'meta'

interface DiffLine {
  content: string
  kind: DiffLineKind
  oldNumber: number | null
  newNumber: number | null
}

interface DiffViewProps {
  patch: string
  label?: string
  title?: string
  /** 占满父级 flex 容器高度（用于 Git 面板）；默认按卡片形态自适应展示。 */
  fillHeight?: boolean
  className?: string
}

/** 首个 hunk 前的行均为文件头；hunk 内按首字符区分增删，避免把以 `+++`/`---` 开头的正文误判为文件头。 */
function parseDiffLines(patch: string): DiffLine[] {
  let oldNumber = 0
  let newNumber = 0
  let inHunk = false
  return patch.split('\n').map((content): DiffLine => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(content)
    if (hunk) {
      oldNumber = Number(hunk[1])
      newNumber = Number(hunk[2])
      inHunk = true
      return { content, kind: 'meta', oldNumber: null, newNumber: null }
    }
    if (!inHunk || content.startsWith('diff --git ')) {
      inHunk = false
      return { content, kind: 'meta', oldNumber: null, newNumber: null }
    }
    if (content.startsWith('+')) return { content, kind: 'added', oldNumber: null, newNumber: newNumber++ }
    if (content.startsWith('-')) return { content, kind: 'removed', oldNumber: oldNumber++, newNumber: null }
    if (content.startsWith('\\')) return { content, kind: 'meta', oldNumber: null, newNumber: null }
    return { content, kind: 'context', oldNumber: oldNumber++, newNumber: newNumber++ }
  })
}

/**
 * 统一只读差异视图，供 Git 面板与对话文件修改侧栏共用。
 *
 * 带新旧双行号、hunk 感知着色、自动换行切换与原始补丁复制。
 */
export function DiffView({ patch, label, title, fillHeight = false, className }: DiffViewProps) {
  const [wrap, setWrap] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lines = useMemo(() => parseDiffLines(patch), [patch])

  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(patch)
      clearTimeout(copyTimer.current)
      setCopied(true)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
      toast.error('复制失败，请重试')
    }
  }

  return (
    <div
      data-slot="diff-view"
      className={cn(
        'flex min-w-0 flex-col overflow-hidden bg-code-background',
        fillHeight ? 'min-h-0 flex-1' : 'rounded-xl border border-border/80',
        className,
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5 font-sans text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate" title={title || label}>{title || '统一差异'}</span>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="自动换行"
            aria-pressed={wrap}
            className="size-6"
            onClick={() => setWrap((value) => !value)}
          >
            <WrapText aria-hidden="true" className="size-3.5" />
          </IconButton>
          <IconButton
            type="button"
            size="icon-sm"
            variant="outline"
            aria-label={copied ? '已复制' : '复制补丁'}
            onClick={() => void copy()}
            className="size-6 rounded-full bg-card/85 shadow-none"
          >
            {copied ? <Check aria-hidden="true" className="size-3 text-success" /> : <Copy aria-hidden="true" className="size-3 text-muted-foreground" />}
          </IconButton>
        </div>
      </div>

      <div
        className={cn(
          'overflow-auto select-text scrollbar-thin',
          fillHeight && 'min-h-0 flex-1',
        )}
        tabIndex={0}
        aria-label={label}
      >
        <div className={cn('py-2 font-mono text-[11px] leading-5', wrap ? 'w-full' : 'min-w-max')}>
          {lines.map((line, index) => (
            <div
              key={index}
              className={cn(
                'flex min-h-5 border-l-2',
                wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre',
                line.kind === 'added'
                  ? 'border-success bg-success/10 text-success'
                  : line.kind === 'removed'
                    ? 'border-destructive bg-destructive/10 text-destructive'
                    : line.kind === 'meta'
                      ? 'border-transparent bg-muted/60 text-muted-foreground'
                      : 'border-transparent text-foreground',
              )}
            >
              <span aria-hidden="true" className="w-10 shrink-0 select-none border-r border-border/50 px-1 text-right tabular-nums text-muted-foreground/70">
                {line.oldNumber ?? ''}
              </span>
              <span aria-hidden="true" className="w-10 shrink-0 select-none border-r border-border/50 px-1 text-right tabular-nums text-muted-foreground/70">
                {line.newNumber ?? ''}
              </span>
              <span className="min-w-0 flex-1 px-3">{line.content || ' '}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
