import { createContext, memo, useContext, useDeferredValue, useMemo } from 'react'
import type { ComponentProps } from 'react'
import { cjk } from '@streamdown/cjk'
import { math } from '@streamdown/math'
import { createMermaidPlugin } from '@streamdown/mermaid'
import { FileCode2, FileText } from 'lucide-react'
import remarkBreaks from 'remark-breaks'
import { toast } from 'sonner'
import { Streamdown, defaultComponents, defaultRemarkPlugins, useIsCodeFenceIncomplete } from 'streamdown'
import type { Components, ControlsConfig, ExtraProps, StreamdownProps, UrlTransform } from 'streamdown'
import { parseSessionPlanLink } from '../models/workspace/plan-link.js'
import { parseLocalFileLink } from './file-links.js'
import { CodeBlock } from './code-block.js'
import { MarkdownBlockquote } from './markdown-callout.js'
import { useTheme, type ResolvedTheme } from '../models/theme/theme-store.js'

/** Markdown 排版变体：chat 用于紧凑对话流，document 用于计划与长文档预览。 */
export type MarkdownVariant = 'chat' | 'document'

const CODE_FILE_EXTENSION =
  /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|sql|css|scss|less|html|xml|svg|vue|svelte|graphql|prisma)$/i

const OpenFileContext = createContext<((href: string) => void) | undefined>(undefined)
const remarkPlugins = [...Object.values(defaultRemarkPlugins), remarkBreaks]
const rehypePlugins: NonNullable<StreamdownProps['rehypePlugins']> = []
const MERMAID_BASE_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict' as const,
  suppressErrorRendering: true,
  htmlLabels: false,
  fontFamily: 'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
}
const passivePlugins = { cjk, math }
const pluginsByTheme = {
  light: {
    ...passivePlugins,
    mermaid: createMermaidPlugin({ config: { ...MERMAID_BASE_CONFIG, theme: 'neutral' } }),
  },
  dark: {
    ...passivePlugins,
    mermaid: createMermaidPlugin({ config: { ...MERMAID_BASE_CONFIG, theme: 'dark' } }),
  },
} satisfies Record<ResolvedTheme, NonNullable<StreamdownProps['plugins']>>
const remend = { katex: true, inlineKatex: false }
const controls: ControlsConfig = {
  table: false,
  code: false,
  image: false,
  mermaid: {
    fullscreen: true,
    download: true,
    panZoom: true,
    copy: {
      onCopy: () => { toast.success('已复制') },
      onError: () => { toast.error('复制失败，请重试') },
    },
  },
}
const translations: NonNullable<StreamdownProps['translations']> = {
  copyCode: '复制源码',
  copied: '已复制',
  close: '关闭',
  downloadDiagram: '下载图表',
  downloadDiagramAsSvg: '下载为 SVG',
  downloadDiagramAsPng: '下载为 PNG',
  downloadDiagramAsMmd: '下载为 MMD 源码',
  viewFullscreen: '全屏查看',
  exitFullscreen: '退出全屏',
  zoomIn: '放大',
  zoomOut: '缩小',
  resetView: '重置视图',
  mermaidAriaLabel: 'Mermaid 图表',
  errorMermaid: '图表暂时无法渲染',
}
const DefaultCode = defaultComponents.code

/** 统计从指定位置开始连续出现的目标字符数量。 */
function countRun(text: string, index: number, char: string): number {
  let end = index
  while (end < text.length && text[end] === char) end += 1
  return end - index
}

/** 检测行首是否为围栏代码开始或结束标记（最多允许 3 个前导空格）。 */
function matchFence(text: string, lineStart: number): { char: '`' | '~'; length: number; lineEnd: number } | null {
  let i = lineStart
  let spaces = 0
  while (i < text.length && text[i] === ' ' && spaces < 3) { i += 1; spaces += 1 }
  const char = text[i]
  if (char !== '`' && char !== '~') return null
  const length = countRun(text, i, char)
  if (length < 3) return null
  const nl = text.indexOf('\n', i + length)
  const lineEnd = nl === -1 ? text.length : nl + 1
  if (char === '`' && text.slice(i + length, lineEnd).includes('`')) return null
  return { char, length, lineEnd }
}

/** 仅在代码围栏和行内代码之外，将已闭合的 `\[...\]`、`\( ... \)` 归一为 `$$` 定界符。 */
function normalizeLatexMathDelimiters(text: string): string {
  if (!text.includes('\\[') && !text.includes('\\(')) return text

  let out = ''
  let i = 0
  let atLineStart = true
  let fence: { char: '`' | '~'; length: number } | null = null

  while (i < text.length) {
    if (fence) {
      const nl = text.indexOf('\n', i)
      const lineEnd = nl === -1 ? text.length : nl + 1
      const line = text.slice(i, lineEnd)
      out += line
      let j = i
      let spaces = 0
      while (j < lineEnd && text[j] === ' ' && spaces < 3) { j += 1; spaces += 1 }
      if (text[j] === fence.char) {
        const len = countRun(text, j, fence.char)
        if (len >= fence.length && /^[ \t\r\n]*$/.test(text.slice(j + len, lineEnd))) fence = null
      }
      i = lineEnd
      atLineStart = true
      continue
    }

    if (atLineStart) {
      const opened = matchFence(text, i)
      if (opened) {
        fence = { char: opened.char, length: opened.length }
        out += text.slice(i, opened.lineEnd)
        i = opened.lineEnd
        atLineStart = true
        continue
      }
    }

    const ch = text[i]
    if (ch === '`') {
      const ticks = countRun(text, i, '`')
      let search = i + ticks
      let close = -1
      while (search < text.length) {
        const next = text.indexOf('`', search)
        if (next === -1) break
        const len = countRun(text, next, '`')
        if (len === ticks) { close = next + len; break }
        search = next + len
      }
      const end = close === -1 ? i + ticks : close
      out += text.slice(i, end)
      atLineStart = text[end - 1] === '\n'
      i = end
      continue
    }

    if (ch === '\\') {
      const slashes = countRun(text, i, '\\')
      if (slashes > 1) {
        const even = slashes - (slashes % 2)
        out += text.slice(i, i + even)
        i += even
        atLineStart = false
        if (slashes % 2 === 0) continue
      }

      const next = text[i + 1]
      if (next === '[' || next === '(') {
        const closing = next === '[' ? ']' : ')'
        const isBlock = next === '['
        let j = i + 2
        let found = -1
        while (j < text.length) {
          if (text[j] === '\n') {
            if (!isBlock && (text[j + 1] === '\n' || (text[j + 1] === '\r' && text[j + 2] === '\n'))) break
            if (matchFence(text, j + 1)) break
            j += 1
            continue
          }
          if (text[j] === '\\') {
            const run = countRun(text, j, '\\')
            if (run % 2 === 1 && text[j + run] === closing) {
              found = j + run - 1
              break
            }
            j += run
            continue
          }
          j += 1
        }
        if (found !== -1) {
          const rawInner = text.slice(i + 2, found)
          const inner = rawInner.trim()
          if (inner) {
            if (isBlock) {
              const lastNl = out.lastIndexOf('\n')
              const lineBefore = out.slice(lastNl + 1)
              const quotePrefix = /^[ \t>]*$/.test(lineBefore) ? lineBefore : ''
              const needsLeadingNl = out.length > 0 && !out.endsWith('\n') && quotePrefix === ''
              const trailingChar = text[found + 2]
              const needsTrailingNl = trailingChar !== undefined && trailingChar !== '\n' && trailingChar !== '\r'
              const body = quotePrefix
                ? rawInner.replace(/^\r?\n/, '').replace(/\r?\n[ \t>]*$/, '').split('\n')
                  .map((line) => line.startsWith(quotePrefix) ? line : `${quotePrefix}${line}`).join('\n')
                : inner
              out += `${needsLeadingNl ? '\n' : ''}$$\n${body}\n${quotePrefix}$$${needsTrailingNl ? '\n' : ''}`
              atLineStart = needsTrailingNl
            } else {
              const pad = inner.startsWith('$') || inner.endsWith('$') ? ' ' : ''
              out += `$$${pad}${inner}${pad}$$`
              atLineStart = false
            }
            i = found + 2
            continue
          }
        }
      }
    }

    out += ch
    atLineStart = ch === '\n'
    i += 1
  }

  return out
}

/** 保持既有 URL 协议白名单，流式占位地址和未知协议不会成为可点击链接。 */
const filterUrl: UrlTransform = (url) => {
  const value = url.trim()
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return undefined
  const protocol = /^[^/?#:]+:/.exec(value)?.[0]
  return !protocol || /^(https?|ircs?|mailto|xmpp):$/i.test(protocol) ? value : undefined
}

const filterUrlWithFilePreview: UrlTransform = (url, key, node) =>
  key === 'href' && node.tagName === 'a' && parseLocalFileLink(url) ? url : filterUrl(url, key, node)

/** 被动预览只保留用户点击的外链和页内锚点，不向浏览器提供图片或本地链接地址。 */
const filterPassiveUrl: UrlTransform = (url, key, node) => {
  if (key !== 'href' || node.tagName !== 'a') return undefined
  const value = filterUrl(url, key, node)
  return value && /^(?:#|https?:\/\/|mailto:)/i.test(value) ? value : undefined
}

function MarkdownLink({ node: _node, href, children, className, ...props }: ComponentProps<'a'> & ExtraProps) {
  const openFile = useContext(OpenFileContext)
  if (!href) return <span>{children}</span>
  const planLink = openFile ? parseSessionPlanLink(href) : null
  const localFile = openFile && !planLink ? parseLocalFileLink(href) : null
  if (openFile && (planLink || localFile)) {
    const FileIcon = localFile && CODE_FILE_EXTENSION.test(localFile.path) ? FileCode2 : FileText
    const tooltip = planLink
      ? '在右侧查看计划文档'
      : localFile?.line
        ? `${localFile.path}:${localFile.line}`
        : localFile?.path ?? '在右侧查看文件'
    return (
      <a
        {...props}
        href="#"
        title={tooltip}
        className={`markdown-file-chip inline-flex max-w-full items-center gap-[0.32em] rounded-md border border-brand-accent/25 bg-brand-accent/[0.08] px-1.5 py-0.5 align-middle font-mono text-[0.84em] font-medium leading-snug text-brand-accent transition-colors hover:border-brand-accent/45 hover:bg-brand-accent/[0.14] [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit${className ? ` ${className}` : ''}`}
        onClick={(event) => {
          event.preventDefault()
          openFile(href)
        }}
      >
        <FileIcon aria-hidden="true" strokeWidth={1.65} className="size-[1em] shrink-0 opacity-70" />
        <span className="min-w-0 break-words">{children}</span>
      </a>
    )
  }
  if (href.startsWith('#')) return <a {...props} className={className} href={href}>{children}</a>
  return <a {...props} className={className} href={href} target="_blank" rel="noreferrer noopener">{children}</a>
}

function MarkdownCode({ node, className, children, renderMermaid = true, ...props }: ComponentProps<'code'> & ExtraProps & {
  'data-block'?: string
  renderMermaid?: boolean
}) {
  const incomplete = useIsCodeFenceIncomplete()
  if (!props['data-block']) return <code className={className}>{children}</code>

  const language = /(?:^|\s)language-([^\s]+)/.exec(className ?? '')?.[1]
  const mermaid = language?.toLowerCase() === 'mermaid'
  // 围栏未闭合时展示源码，避免 Mermaid 为每个流式片段重新布局。
  if (mermaid && !incomplete && renderMermaid) {
    return (
      <div data-reference-excluded="" className="markdown-breakout markdown-breakout-wide">
        <DefaultCode {...props} node={node} className="language-mermaid">{children}</DefaultCode>
      </div>
    )
  }
  const source = typeof children === 'string' ? children
    : node?.children.map((child) => child.type === 'text' ? child.value : '').join('') ?? ''
  return (
    <div className="markdown-breakout markdown-breakout-fit my-3" data-reference-excluded={mermaid ? '' : undefined}>
      <CodeBlock code={source} language={language} incomplete={incomplete} lineNumbers maxHeight="none" className="markdown-code-block markdown-breakout-inner" />
    </div>
  )
}

const components: Components = {
  a: MarkdownLink,
  blockquote: MarkdownBlockquote,
  code: MarkdownCode,
  table: ({ children }) => (
    <div className="markdown-breakout markdown-breakout-fit my-3">
      <div className="markdown-breakout-inner max-w-full overflow-x-auto rounded-xl border border-border scrollbar-thin">
        <table>{children}</table>
      </div>
    </div>
  ),
  img: ({ src, alt }) => src
    ? <img src={src} alt={alt ?? ''} loading="lazy" className="my-2 max-h-80 max-w-full rounded-xl border border-border" />
    : alt ? <span>{alt}</span> : null,
}
const passiveComponents: Components = {
  ...components,
  code: (props) => <MarkdownCode {...props} renderMermaid={false} />,
}

/** 以增量模式显示草稿，正式消息和侧栏共用静态排版。原始 HTML 不进入 DOM，本地路径由宿主预览。 */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  onOpenFile,
  provisional = false,
  referenceSource = false,
  wideBlocks = false,
  variant = 'chat',
  passive = false,
}: {
  text: string
  onOpenFile?: (href: string) => void
  provisional?: boolean
  /** 仅会话正文允许选中添加引用。 */
  referenceSource?: boolean
  /** 仅主对话宽屏视口下允许顶层表格、代码块和 Mermaid 突破正文列宽自适应扩展。 */
  wideBlocks?: boolean
  /** 排版模式：chat 用于紧凑对话流，document 用于计划和 Markdown 文档预览。 */
  variant?: MarkdownVariant
  /** 不加载图片、运行 Mermaid 或打开本地链接；保留排版和显式点击的外部网页链接。 */
  passive?: boolean
}) {
  const { resolvedTheme } = useTheme()
  const deferredText = useDeferredValue(text)
  // 只让同一段流式追加让位给输入和滚动；替换、提交或中断时立即展示真实正文。
  const displayedText = provisional && text.startsWith(deferredText) ? deferredText : text
  const content = useMemo(() => normalizeLatexMathDelimiters(displayedText), [displayedText])
  const isDocument = variant === 'document'
  return <OpenFileContext.Provider value={passive ? undefined : onOpenFile}>
    <div
      data-reference-source={referenceSource ? '' : undefined}
      className={`conversation-markdown${isDocument ? ' document-markdown' : ''}${wideBlocks ? ' conversation-markdown-wide' : ''} min-w-0 break-words ${isDocument ? 'text-[14px] leading-7' : 'text-[13px] leading-6'}`}
    >
      <Streamdown mode={provisional ? 'streaming' : 'static'} isAnimating={provisional} parseIncompleteMarkdown={provisional}
        className="space-y-0" controls={controls} translations={translations} plugins={passive ? passivePlugins : pluginsByTheme[resolvedTheme]}
        remend={remend} components={passive ? passiveComponents : components} skipHtml rehypePlugins={rehypePlugins} remarkPlugins={remarkPlugins}
        urlTransform={passive ? filterPassiveUrl : onOpenFile ? filterUrlWithFilePreview : filterUrl}>
        {content}
      </Streamdown>
    </div>
  </OpenFileContext.Provider>
})
