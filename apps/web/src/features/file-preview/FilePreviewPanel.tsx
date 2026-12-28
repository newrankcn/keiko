import { useEffect, useRef, useState } from 'react'
import { Code2, Download, Eye, FileText, Loader2, RefreshCw, X } from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { parseSessionPlanLink } from '../../models/workspace/plan-link.js'
import { Button } from '../../ui/button.js'
import { parseLocalFileLink } from '../../ui/file-links.js'
import { IconButton } from '../../ui/icon-button.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'
import { SelectionReferenceMenu, type AddSelectionReference } from '../conversation/SelectionReferenceMenu.js'
import { hasLeadingMarkdownH1 } from './plan-markdown.js'

export interface FilePreviewPanelProps {
  sessionId: string | null
  planId: string
  path: string
  line?: number
  /** 从对话或列表再次打开同一计划时，读取当前文档而不重挂面板。 */
  reloadKey?: number
  isActive?: boolean
  onAddReference?: AddSelectionReference
  onNavigate: (path: string, line?: number) => void
  onTitleResolved?: (title: string) => void
  onClose?: () => void
}

/** 会话计划文档的只读预览与下载面板；独立于通用文件管理器与在线编辑器。 */
export function FilePreviewPanel({
  sessionId,
  planId,
  path,
  line,
  reloadKey,
  isActive = true,
  onAddReference,
  onNavigate,
  onTitleResolved,
  onClose,
}: FilePreviewPanelProps) {
  const [planContent, setPlanContent] = useState<{
    title: string
    fileName: string
    content: string
    updatedAt: string
  } | null>(null)
  const [sourceMode, setSourceMode] = useState(Boolean(line))
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState('')

  const viewport = useRef<HTMLDivElement>(null)
  const selectedLineRef = useRef<HTMLSpanElement>(null)
  const downloadController = useRef<AbortController | null>(null)
  const titleCallback = useRef(onTitleResolved)
  titleCallback.current = onTitleResolved

  useEffect(() => () => { downloadController.current?.abort() }, [sessionId, planId])

  useEffect(() => {
    if (line) setSourceMode(true)
  }, [line])

  useEffect(() => {
    const controller = new AbortController()
    setLoadError('')
    setDownloadError('')

    if (!sessionId) {
      setPlanContent(null)
      setLoading(false)
      setLoadError('当前缺少所属会话上下文，无法读取计划文档。')
      return () => controller.abort()
    }

    setLoading(true)
    void gatewayClient
      .getSessionPlan(sessionId, planId, controller.signal)
      .then((plan) => {
        if (controller.signal.aborted) return
        const resolvedTitle = plan.title.trim() || plan.fileName
        setPlanContent({
          title: resolvedTitle,
          fileName: plan.fileName,
          content: plan.content,
          updatedAt: plan.updatedAt,
        })
        if (resolvedTitle) titleCallback.current?.(resolvedTitle)
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setPlanContent(null)
          setLoadError(cause instanceof Error ? cause.message : '无法读取计划文档')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, planId, reloadKey, reloadNonce])

  useEffect(() => {
    if (isActive && line) selectedLineRef.current?.scrollIntoView({ block: 'center' })
  }, [planContent, sourceMode, line, isActive])

  const fileName = planContent?.fileName
    ?? (parseSessionPlanLink(path) ? 'plan.md' : path.replaceAll('\\', '/').split('/').at(-1) || 'plan.md')
  const headerTitle = planContent?.title || '计划文档'
  const headerTooltip = planContent
    ? `${planContent.title}\n文件：${planContent.fileName}\n更新于：${new Date(planContent.updatedAt).toLocaleString()}`
    : '会话计划文档'
  const showDocumentTitle = Boolean(planContent?.title && !hasLeadingMarkdownH1(planContent.content))

  const openLinkedFile = (href: string) => {
    if (parseSessionPlanLink(href)) {
      onNavigate(href)
      return
    }
    const link = parseLocalFileLink(href)
    if (!link) return
    onNavigate(link.path, link.line)
  }

  const downloadPlan = async () => {
    if (!sessionId || !planContent || downloading) return
    const controller = new AbortController()
    downloadController.current = controller
    setDownloading(true)
    setDownloadError('')
    try {
      const blob = await gatewayClient.downloadSessionPlan(sessionId, planId, controller.signal)
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob)
      const anchor = window.document.createElement('a')
      anchor.href = url
      anchor.download = fileName
      window.document.body.append(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) {
      if (!controller.signal.aborted) setDownloadError(cause instanceof Error ? cause.message : '无法下载计划文档')
    } finally {
      if (!controller.signal.aborted) setDownloading(false)
      if (downloadController.current === controller) downloadController.current = null
    }
  }

  const lines = planContent && sourceMode ? planContent.content.split('\n') : []

  return (
    <aside aria-label="计划文档预览" className="flex h-full min-h-0 w-full flex-col bg-card">
      <header className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border/70 px-3.5">
        <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5" title={headerTooltip}>
          <h2 className="min-w-0 truncate text-[13px] font-semibold text-foreground">
            {headerTitle}
          </h2>
          {sourceMode && line ? (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              · 第 {line} 行
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-xs"
          onClick={() => setSourceMode((value) => !value)}
        >
          {sourceMode ? (
            <>
              <Eye className="h-3.5 w-3.5" />
              阅读
            </>
          ) : (
            <>
              <Code2 className="h-3.5 w-3.5" />
              源码
            </>
          )}
        </Button>
        <IconButton
          aria-label="下载计划文档"
          tooltip="下载计划文档"
          size="icon-sm"
          disabled={!planContent || downloading}
          onClick={() => { void downloadPlan() }}
        >
          {downloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
        </IconButton>
        <IconButton
          type="button"
          aria-label="刷新计划文档"
          tooltip="刷新计划文档"
          size="icon-sm"
          disabled={loading || !sessionId}
          onClick={() => setReloadNonce((value) => value + 1)}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </IconButton>
        {onClose && (
          <IconButton type="button" aria-label="关闭计划预览" tooltip="关闭" size="icon-sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        )}
      </header>

      {downloadError && (
        <div className="shrink-0 border-b border-border/60 px-3.5 py-2">
          <p role="alert" className="text-xs text-destructive">{downloadError}</p>
        </div>
      )}

      {loading && !planContent ? (
        <div role="status" className="flex flex-1 items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在读取计划文档…</span>
        </div>
      ) : loadError ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs">
          <p className="max-w-md break-words text-destructive">{loadError}</p>
          {sessionId && (
            <Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((value) => value + 1)}>
              重试
            </Button>
          )}
        </div>
      ) : planContent ? (
        <div ref={viewport} className="min-h-0 flex-1 overflow-auto [&_.conversation-markdown]:[overflow-wrap:anywhere]">
          {!planContent.content ? (
            <div className="mx-auto w-full max-w-3xl px-6 py-5">
              <p className="text-xs text-muted-foreground">（空文件）</p>
            </div>
          ) : sourceMode ? (
            <div className="p-4">
              {line && line > lines.length && (
                <p className="mb-3 text-xs text-muted-foreground">文件共 {lines.length} 行，目标行不存在。</p>
              )}
              <pre className="whitespace-pre-wrap font-mono text-xs leading-6" tabIndex={0} aria-label="计划源码">
                <code>
                  {lines.map((text, index) => (
                    <span
                      key={index}
                      ref={index + 1 === line ? selectedLineRef : undefined}
                      className={`flex ${index + 1 === line ? 'bg-primary/10' : ''}`}
                    >
                      <span aria-hidden="true" className="mr-4 w-10 shrink-0 select-none text-right text-muted-foreground">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{text || '\n'}</span>
                    </span>
                  ))}
                </code>
              </pre>
            </div>
          ) : (
            <article data-reference-message="" data-reference-source="" className="mx-auto w-full max-w-3xl px-6 py-5">
              {showDocumentTitle && (
                <h1 className="mb-4 border-b border-border pb-2.5 text-[1.375rem] font-semibold leading-[1.35] tracking-[-0.01em] text-foreground">
                  {planContent.title}
                </h1>
              )}
              <MarkdownContent variant="document" text={planContent.content} onOpenFile={openLinkedFile} />
            </article>
          )}
        </div>
      ) : null}
      {isActive && !sourceMode && !loading && !loadError && planContent?.content && onAddReference && (
        <SelectionReferenceMenu key={`${planId}:${reloadKey ?? 0}:${reloadNonce}`}
          rootRef={viewport} sessionId={sessionId} planTitle={headerTitle} onAdd={onAddReference} />
      )}
    </aside>
  )
}
