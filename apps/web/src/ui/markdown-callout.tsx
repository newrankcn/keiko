import { Children, createElement, isValidElement } from 'react'
import type { ComponentProps, ComponentType, ReactElement, ReactNode } from 'react'
import { CircleAlert, Info, Lightbulb, OctagonAlert, TriangleAlert } from 'lucide-react'
import { defaultComponents } from 'streamdown'
import type { ExtraProps } from 'streamdown'

/** 支持的 GitHub 风格告警块类型。 */
export type CalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'

/** 从引用块子节点提取后的告警块结构。 */
export interface ParsedMarkdownCallout {
  readonly kind: CalloutKind
  readonly body: ReactNode[]
}

interface CalloutStyle {
  readonly label: string
  readonly icon: ComponentType<{ readonly className?: string; readonly 'aria-hidden'?: boolean }>
  readonly containerClass: string
  readonly headerClass: string
}

const CALLOUT_STYLES: Readonly<Record<CalloutKind, CalloutStyle>> = {
  NOTE: {
    label: '备注',
    icon: Info,
    containerClass: 'border-brand-accent/60 bg-brand-accent/[0.06]',
    headerClass: 'text-brand-accent',
  },
  TIP: {
    label: '建议',
    icon: Lightbulb,
    containerClass: 'border-success/60 bg-success/[0.07]',
    headerClass: 'text-success',
  },
  IMPORTANT: {
    label: '重要',
    icon: CircleAlert,
    containerClass: 'border-violet-500/60 bg-violet-500/[0.07] dark:border-violet-400/60 dark:bg-violet-400/[0.09]',
    headerClass: 'text-violet-600 dark:text-violet-400',
  },
  WARNING: {
    label: '注意',
    icon: TriangleAlert,
    containerClass: 'border-warning/65 bg-warning/[0.08]',
    headerClass: 'text-warning',
  },
  CAUTION: {
    label: '警告',
    icon: OctagonAlert,
    containerClass: 'border-destructive/65 bg-destructive/[0.08]',
    headerClass: 'text-destructive',
  },
}

const CALLOUT_MARKER = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i

/**
 * 渲染 Markdown 引用块；当首段以 GitHub 风格告警标记开头时转为语义化 Callout 卡片。
 * 识别仅在 React 节点层进行，不放宽 Markdown 的 raw HTML 过滤边界。
 */
export function MarkdownBlockquote({
  node: _node,
  children,
}: ComponentProps<'blockquote'> & ExtraProps) {
  const callout = parseMarkdownCallout(children)
  if (!callout) return <blockquote>{children}</blockquote>

  const style = CALLOUT_STYLES[callout.kind]
  const Icon = style.icon
  return (
    <aside
      aria-label={style.label}
      data-markdown-callout={callout.kind.toLowerCase()}
      className={`my-3.5 rounded-xl border border-border/60 border-l-[3px] px-3.5 py-2.5 text-foreground ${style.containerClass}`}
    >
      <div
        data-reference-excluded=""
        className={`mb-1.5 flex items-center gap-1.5 text-xs font-semibold tracking-wide select-none ${style.headerClass}`}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
        <span>{style.label}</span>
      </div>
      {callout.body.length > 0 ? (
        <div className="markdown-callout-body min-w-0">{callout.body}</div>
      ) : null}
    </aside>
  )
}

/**
 * 从 blockquote 子节点提取首行 `[!NOTE|TIP|IMPORTANT|WARNING|CAUTION]` 标记并剥离伴随换行。
 * 兼容原生 `p` 与 Streamdown 默认 `MarkdownParagraph`，未命中标准告警头时返回 null。
 */
export function parseMarkdownCallout(
  children: ReactNode,
  paragraphComponent?: unknown,
): ParsedMarkdownCallout | null {
  const items = Children.toArray(children)
  const firstIndex = items.findIndex((item) => !(typeof item === 'string' && !item.trim()))
  if (firstIndex < 0) return null

  const first = items[firstIndex]
  if (!isParagraphElement(first, paragraphComponent)) return null

  const paragraphItems = Children.toArray(first.props.children)
  const firstText = paragraphItems[0]
  if (typeof firstText !== 'string') return null

  const match = CALLOUT_MARKER.exec(firstText)
  const rawKind = match?.[1]?.toUpperCase()
  if (!match || !isCalloutKind(rawKind)) return null

  const remainder = firstText.slice(match[0].length)
  const nextParagraphItems = stripLeadingBreak(
    remainder ? [remainder, ...paragraphItems.slice(1)] : paragraphItems.slice(1),
  )
  const trailingItems = items.slice(firstIndex + 1)
  const body = nextParagraphItems.length > 0
    ? [createElement('p', first.key != null ? { key: first.key } : undefined, ...nextParagraphItems), ...trailingItems]
    : trailingItems

  return { kind: rawKind, body }
}

/** 移除告警标记与正文之间的单个硬换行（兼容 remark-breaks 生成的 `<br />` 节点）。 */
function stripLeadingBreak(nodes: readonly ReactNode[]): ReactNode[] {
  const [first, ...rest] = nodes
  if (isValidElement(first) && first.type === 'br') {
    const [afterBreak, ...remaining] = rest
    if (typeof afterBreak === 'string') {
      const trimmed = afterBreak.replace(/^\r?\n/, '')
      return (trimmed ? [trimmed, ...remaining] : remaining).filter(
        (node) => !(typeof node === 'string' && node.length === 0),
      )
    }
    return rest.filter((node) => !(typeof node === 'string' && node.length === 0))
  }
  return nodes.filter((node) => !(typeof node === 'string' && node.length === 0))
}

function isParagraphElement(
  node: ReactNode,
  paragraphComponent?: unknown,
): node is ReactElement<{ readonly children?: ReactNode }> {
  return (
    isValidElement(node) &&
    (node.type === 'p' ||
      node.type === defaultComponents.p ||
      (paragraphComponent !== undefined && node.type === paragraphComponent))
  )
}

function isCalloutKind(value: string | undefined): value is CalloutKind {
  return (
    value === 'NOTE' ||
    value === 'TIP' ||
    value === 'IMPORTANT' ||
    value === 'WARNING' ||
    value === 'CAUTION'
  )
}
