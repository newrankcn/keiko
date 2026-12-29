import { useCallback, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { FILE_ATTACHMENT_LIMITS, type FileAttachment, type FileAttachmentCategory } from '@keiko/protocol/domain'
import { ChevronDown, ChevronRight, Download, FileSpreadsheet, FileText, Loader2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { listSessionFiles, uploadSessionFile } from '../../models/gateway/api.js'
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

interface SandboxFilesBarProps {
  /** 已有会话 ID；新对话草稿态为 null，首次上传文件时通过 onEnsureSession 自动创建沙盒会话。 */
  sessionId: string | null
  /** 是否允许上传新数据文件；不可执行的历史沙盒会话仍可查看与下载既有文件。 */
  canUpload: boolean
  isGatewayHealthy: boolean
  /** 草稿态上传文件前按当前沙盒智能体自动创建会话并返回新 sessionId。 */
  onEnsureSession?: () => Promise<string | null>
}

/**
 * 沙盒会话专属文件条：展示本会话 `/inputs/` 只读区已提交的上传数据、MCP 数据集与报告，
 * 支持草稿态直传与多轮分析期间继续上传数据文件及逐项安全下载。
 */
export function SandboxFilesBar({ sessionId, canUpload, isGatewayHealthy, onEnsureSession }: SandboxFilesBarProps) {
  const [files, setFiles] = useState<readonly FileAttachment[]>([])
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 当会话 Run 列表或最新结果刷新时自动同步最新交付的报告与 MCP 文件。
  const runSignal = useStore(appStore, (state) => {
    if (!sessionId || state.conversationSessionId !== sessionId) return ''
    return state.conversationRuns.map((item) => `${item.run.id}:${item.run.status}:${item.tools.length}`).join('|')
  })

  const refresh = useCallback(async (targetSessionId: string | null = sessionId, signal?: AbortSignal) => {
    if (!targetSessionId || !isGatewayHealthy) {
      if (!targetSessionId) setFiles([])
      return
    }
    setLoading(true)
    try {
      const items = await listSessionFiles(targetSessionId, signal)
      if (!signal?.aborted) setFiles(items)
    } catch {
      /* 文件条加载失败不阻断对话主流程。 */
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [sessionId, isGatewayHealthy])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(sessionId, controller.signal)
    return () => controller.abort()
  }, [refresh, sessionId, runSignal])

  const handleUpload = async (selected: FileList | null) => {
    if (!selected?.length || !canUpload || uploading) return
    const items = Array.from(selected)
    const validFiles: File[] = []
    for (const file of items) {
      if (file.size > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
        toast.error(`文件 ${file.name} 超过单文件 ${Math.floor(FILE_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024))} MiB 限制`)
        continue
      }
      validFiles.push(file)
    }
    if (validFiles.length === 0) return

    setUploading(true)
    let uploadedCount = 0
    try {
      const targetSessionId = sessionId ?? (await onEnsureSession?.()) ?? null
      if (!targetSessionId) return
      for (const file of validFiles) {
        await uploadSessionFile(targetSessionId, file, file.name, { idempotencyKey: `upload_${createUuid()}` })
        uploadedCount += 1
      }
      if (uploadedCount > 0) {
        toast.success(`已上传 ${uploadedCount} 个文件至会话 /inputs/ 只读区`)
        setExpanded(true)
        await refresh(targetSessionId)
      }
    } catch (error) {
      toast.error(`上传失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setUploading(false)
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
              {loading && !files.length ? '加载中' : `${files.length} 个`}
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
            {canUpload && (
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
            {files.length === 0 ? (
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
          </div>
        )}
      </div>
    </div>
  )
}
