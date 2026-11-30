import { useEffect, useRef, useState } from 'react'
import { Download, FileText, Loader2, RefreshCw, X } from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { parseSessionPlanLink } from '../../models/workspace/plan-link.js'
import { Button } from '../../ui/button.js'
import { parseLocalFileLink } from '../../ui/file-links.js'
import { IconButton } from '../../ui/icon-button.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'

export interface FilePreviewPanelProps {
  sessionId: string | null
  planId: string
  path: string
  line?: number
  isActive?: boolean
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
  isActive = true,
  onNavigate,
  onTitleResolved,
  onClose,
}: FilePreviewPanelProps) {
  const [planContent, setPlanContent] = useState<{ path: string; content: string } | null>(null)
  const [sourceMode, setSourceMode] = useState(Boolean(line))
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState('')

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
        setPlanContent({ path: plan.fileName, content: plan.content })
        if (plan.fileName) titleCallback.current?.(plan.fileName)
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
  }, [sessionId, planId, reloadNonce])

  useEffect(() => {
    if (isActive && line) selectedLineRef.current?.scrollIntoView({ block: 'center' })
  }, [planContent, sourceMode, line, isActive])

  const displayPath = planContent?.path ?? path
  const fileName = displayPath.replaceAll('\\', '/').split('/').at(-1) || displayPath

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
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3.5">
        <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={displayPath}>
          {fileName}
        </h2>
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setSourceMode((value) => !value)}>
          {sourceMode ? '阅读模式' : '查看源码'}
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

      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-3.5 py-1.5 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate font-mono" title={displayPath}>
          {displayPath}
          {line ? ` · 第 ${line} 行` : ''}
        </span>
      </div>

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
        <div className="min-h-0 flex-1 overflow-auto p-4 [&_.conversation-markdown]:[overflow-wrap:anywhere]">
          {!planContent.content ? (
            <p className="text-xs text-muted-foreground">（空文件）</p>
          ) : sourceMode ? (
            <>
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
            </>
          ) : (
            <MarkdownContent text={planContent.content} onOpenFile={openLinkedFile} />
          )}
        </div>
      ) : null}
    </aside>
  )
}
