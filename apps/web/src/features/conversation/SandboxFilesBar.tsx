import { useCallback, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { FILE_ATTACHMENT_LIMITS, type FileAttachment, type FileAttachmentCategory } from '@keiko/protocol/domain'
import { ChevronDown, ChevronRight, Download, FileSpreadsheet, FileText, Loader2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { gatewayClient, uploadSessionFile } from '../../models/gateway/api.js'
import { appStore } from '../../models/workspace/app-store.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { createUuid } from '../../ui/uuid.js'
import { triggerAuthenticatedFileDownload } from './ToolExecutionItem.js'

const CATEGORY_LABELS: Readonly<Record<FileAttachmentCategory, string>> = {
  upload: '上传',
  mcp_data: 'MCP 数据',
  script: '脚本',
  report: '报告',
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

interface PendingUpload {
  file: File
  idempotencyKey: string
}

/** 同一批只重试未收到成功回执的尾段，保留原始文件和逐项幂等键。切换会话后停止派发。 */
export async function uploadSandboxFiles(sessionId: string, items: readonly PendingUpload[], signal: AbortSignal) {
  for (const [index, { file, idempotencyKey }] of items.entries()) {
    signal.throwIfAborted()
    try {
      await uploadSessionFile(sessionId, file, file.name, { idempotencyKey, signal })
    } catch (error) {
      signal.throwIfAborted()
      return { confirmed: index, remaining: items.slice(index), error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { confirmed: items.length, remaining: [] }
}

interface SandboxFilesBarProps {
  /** 已有会话 ID；新对话草稿态为 null，首次上传文件时通过 onEnsureSession 自动创建沙盒会话。 */
  sessionId: string | null
  /** 是否允许上传新数据文件；不可执行的历史沙盒会话仍可查看与下载既有文件。 */
  canUpload: boolean
  isGatewayHealthy: boolean
  /** 草稿态上传文件前按当前沙盒智能体自动创建会话并返回新 sessionId。 */
  onEnsureSession?: (signal: AbortSignal) => Promise<string | null>
}

/**
 * 沙盒会话专属文件条：展示本会话 `/inputs/` 只读区已提交的上传数据、MCP 数据集与报告，
 * 支持草稿态直传与多轮分析期间继续上传数据文件及逐项安全下载。
 */
export function SandboxFilesBar({ sessionId, canUpload, isGatewayHealthy, onEnsureSession }: SandboxFilesBarProps) {
  const [files, setFiles] = useState<readonly FileAttachment[]>([])
  const [loading, setLoading] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const pageRequest = useRef<AbortController | null>(null)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  const [uploading, setUploading] = useState(false)
  const upload = useRef<AbortController | null>(null)
  useEffect(() => () => upload.current?.abort(), [])
  const [retry, setRetry] = useState<{ sessionId: string; items: PendingUpload[] } | null>(null)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 当会话 Run 列表或最新结果刷新时自动同步最新交付的报告与 MCP 文件。
  const runSignal = useStore(appStore, (state) => {
    if (!sessionId || state.conversationSessionId !== sessionId) return ''
    return state.conversationRuns.map((item) => `${item.run.id}:${item.run.status}:${item.tools.length}`).join('|')
  })

  const refresh = useCallback(async (cursor?: string) => {
    const target = currentSession.current
    pageRequest.current?.abort()
    if (!target || !isGatewayHealthy) { setLoading(false); return }
    const controller = new AbortController()
    pageRequest.current = controller
    setLoading(true)
    setLoadFailed(false)
    try {
      const page = await gatewayClient.listSessionFilePage(target, { cursor }, controller.signal)
      if (controller.signal.aborted || currentSession.current !== target) return
      setFiles((previous) => cursor ? [...previous, ...page.items] : page.items)
      setNextCursor(page.nextCursor)
    } catch {
      if (!controller.signal.aborted) setLoadFailed(true)
    } finally {
      if (!controller.signal.aborted) { pageRequest.current = null; setLoading(false) }
    }
  }, [isGatewayHealthy])

  useEffect(() => {
    setFiles([]); setNextCursor(null); setLoadFailed(false); setLoading(false)
    setRetry((batch) => batch?.sessionId === sessionId ? batch : null)
  }, [sessionId])
  useEffect(() => {
    void refresh()
    return () => pageRequest.current?.abort()
  }, [refresh, runSignal, sessionId])

  const handleUpload = (selected: FileList | null) => {
    if (!selected?.length || !canUpload || uploading) return
    const items: PendingUpload[] = []
    for (const file of Array.from(selected)) {
      if (file.size > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
        toast.error(`文件 ${file.name} 超过单文件 ${Math.floor(FILE_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024))} MiB 限制`)
        continue
      }
      items.push({ file, idempotencyKey: `upload_${createUuid()}` })
    }
    if (items.length) void uploadBatch(items)
  }

  const uploadBatch = async (items: PendingUpload[]) => {
    if (!canUpload || upload.current || !isGatewayHealthy) return
    const controller = new AbortController()
    upload.current = controller
    setUploading(true)
    try {
      const target = sessionId ?? await onEnsureSession?.(controller.signal)
      if (!target || controller.signal.aborted) return
      const result = await uploadSandboxFiles(target, items, controller.signal)
      if (controller.signal.aborted || (currentSession.current && currentSession.current !== target)) return
      if (result.remaining.length) {
        setRetry({ sessionId: target, items: result.remaining })
        toast.error(`上传失败：${result.error}`)
      } else {
        setRetry(null)
        toast.success(`已上传 ${result.confirmed} 个文件至会话 /inputs/ 只读区`)
      }
      if (result.confirmed) {
        setExpanded(true)
        if (currentSession.current === target) await refresh()
      }
    } catch (error) {
      if (!controller.signal.aborted) toast.error(`上传失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      upload.current = null
      if (!controller.signal.aborted) setUploading(false)
    }
  }

  const handleDownload = async (file: FileAttachment) => {
    if (!sessionId || downloadingId) return
    setDownloadingId(file.id)
    try {
      await triggerAuthenticatedFileDownload(sessionId, file)
    } catch (error) {
      toast.error(`下载失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDownloadingId(null)
    }
  }

  return (
    <div className="mx-auto mb-2 w-full max-w-[780px] px-4">
      <div className="rounded-xl border border-border/80 bg-card/70 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium text-foreground hover:text-foreground/80"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>沙盒会话文件（/inputs/ 只读）</span>
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
              {loading && !files.length ? '加载中' : files.length + (nextCursor ? '+ 个' : ' 个')}
            </Badge>
          </button>

          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                void handleUpload(event.target.files)
                event.target.value = ''
              }}
            />
            {canUpload && retry && retry.sessionId === sessionId && <>
              <Button type="button" size="sm" variant="outline" disabled={uploading || !isGatewayHealthy}
                onClick={() => void uploadBatch(retry.items)}>重试剩余 {retry.items.length} 个文件</Button>
              <Button type="button" size="sm" variant="ghost" disabled={uploading} onClick={() => setRetry(null)}>取消</Button>
            </>}
            {canUpload && retry?.sessionId !== sessionId && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={uploading || !isGatewayHealthy}
                onClick={() => fileInputRef.current?.click()}
                className="h-6 gap-1 px-2 text-[11px]"
              >
                {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
                上传文件
              </Button>
            )}
          </div>
        </div>

        {expanded && (
          <div className="mt-2 border-t border-border/60 pt-2">
            {loadFailed && <button type="button" className="text-destructive" onClick={() => void refresh()}>文件列表加载失败，重试</button>}
            {files.length === 0 && !loading && !loadFailed ? (
              <p className="text-[11px] text-muted-foreground">
                暂无已提交文件。可点击右侧「上传文件」导入 CSV / JSON / Excel 等数据，或由助手通过 MCP 取数与 Python 分析自动生成报告。
              </p>
            ) : (
              <ul className="max-h-40 space-y-1 overflow-y-auto">
                {files.map((file) => (
                  <li
                    key={file.id}
                    className="flex items-center justify-between gap-2 rounded-md bg-secondary/40 px-2 py-1"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate font-medium text-foreground" title={file.virtualPath}>
                        {file.fileName}
                      </span>
                      <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px] font-normal">
                        {CATEGORY_LABELS[file.category]}
                      </Badge>
                      <span className="shrink-0 text-[11px] text-muted-foreground">{formatSize(file.byteSize)}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={downloadingId === file.id}
                      onClick={() => { void handleDownload(file) }}
                      className="h-6 shrink-0 gap-1 px-2 text-[11px]"
                    >
                      {downloadingId === file.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                      下载
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {nextCursor && <Button type="button" size="sm" variant="ghost" disabled={loading || !isGatewayHealthy}
              onClick={() => void refresh(nextCursor)}>{loading ? '加载中…' : '加载更多'}</Button>}
          </div>
        )}
      </div>
    </div>
  )
}
