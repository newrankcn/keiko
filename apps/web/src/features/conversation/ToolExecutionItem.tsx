import { memo, useState, type ReactNode } from 'react'
import type { FileAttachment } from '@keiko/protocol/domain'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { AlertTriangle, BookOpen, Download, FilePenLine, FileText, FolderOpen, Globe, Info, ListTodo, RefreshCw, Search, SquareTerminal, Wrench } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { getToolRisk, presentTool } from '../../models/conversation/tool-presentation.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { CodeBlock } from '../../ui/code-block.js'
import { Trace } from '../../ui/trace.js'
import { ScrollFade } from '../../ui/scroll-fade.js'
import { ToolDuration } from './ToolDuration.js'

interface ToolExecutionItemProps {
  tool: ConversationToolView
  nestedTools?: readonly ConversationToolView[]
  skillName?: string
  active?: boolean
  sessionId?: string | null
  children?: ReactNode
}

const ICONS: Record<ReturnType<typeof presentTool>['icon'], LucideIcon> = {
  file: FileText, edit: FilePenLine, search: Search, folder: FolderOpen, terminal: SquareTerminal, plan: ListTodo, web: Globe, tool: Wrench, skill: BookOpen,
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/** 触发带鉴权的 Blob 文件下载，不把 Token 拼入 URL，也不在业务页同源内联渲染 HTML。 */
export async function triggerAuthenticatedFileDownload(sessionId: string, file: Pick<FileAttachment, 'id' | 'fileName'>): Promise<void> {
  const { downloadSessionFile } = await import('../../models/gateway/api.js')
  const blob = await downloadSessionFile(sessionId, file.id)
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = file.fileName
    anchor.rel = 'noopener noreferrer'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

/** 紧凑工具记录行；收起态跳过输出与错误详情子树构造，未知副作用始终保留风险提示。 */
export const ToolExecutionItem = memo(function ToolExecutionItem({ tool, nestedTools = [], skillName, active = false, sessionId, children }: ToolExecutionItemProps) {
  const [open, setOpen] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const currentSessionId = sessionId ?? null
  const presentation = presentTool(tool, active, nestedTools, skillName)
  const ownRisk = getToolRisk([tool])
  const risk = getToolRisk([tool, ...nestedTools])
  const icon = risk === 'unknown' ? AlertTriangle : ICONS[presentation.icon]
  const running = active && (tool.status === 'pending' || tool.status === 'running')
  const isScriptGroup = tool.name === 'codemode' && nestedTools.length > 0
  const rawScriptCode =
    tool.name === 'sandbox_python' &&
    tool.arguments &&
    typeof tool.arguments === 'object' &&
    !Array.isArray(tool.arguments)
      ? (tool.arguments as Record<string, unknown>).code
      : undefined
  const pythonScriptCode =
    typeof rawScriptCode === 'string' && rawScriptCode.trim().length > 0
      ? rawScriptCode
      : undefined
  const resetNotice = tool.result?.sandboxResetNotice
  const fileAttachments = (tool.result?.attachments ?? []).filter(
    (item): item is FileAttachment => 'kind' in item && item.kind === 'file',
  )

  const handleDownload = async (file: FileAttachment) => {
    if (!currentSessionId || downloadingId) return
    setDownloadingId(file.id)
    try {
      await triggerAuthenticatedFileDownload(currentSessionId, file)
    } catch (error) {
      toast.error(`下载失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDownloadingId(null)
    }
  }

  return (
    <div className="space-y-1">
      <Trace label={presentation.label} icon={icon} description={presentation.target} descriptionTooltip={presentation.targetTooltip} running={running}
        open={open} onOpenChange={setOpen}
        tone={risk === 'unknown' ? 'warning' : risk === 'failed' ? 'error' : undefined}
        contentClassName="space-y-2 px-1.5 pb-1.5 pt-1"
        trailing={<>
          {resetNotice && <span className="shrink-0 text-[11px] text-warning">计算环境已重置</span>}
          {risk === 'unknown' && ownRisk !== 'unknown' && <span className="shrink-0 text-warning">子调用结果未知</span>}
          {risk === 'failed' && ownRisk !== 'failed' && <span className="shrink-0 text-destructive">有子调用失败</span>}
          <ToolDuration tool={tool} active={active} />
        </>}>
        {open && <>
          {children && <ScrollFade className="max-h-80 border-l border-border/70 pl-3" contentClassName="space-y-0.5">{children}</ScrollFade>}
          <ToolExecutionDetails errorCode={presentation.errorCode} output={tool.result?.output} isScriptGroup={isScriptGroup}
            scriptCode={pythonScriptCode}
            emptyLabel={isScriptGroup || running || children ? undefined : tool.result ? '（无输出）' : '未记录输出'} />
        </>}
      </Trace>

      {resetNotice && (
        <div role="status" className="ml-5 flex items-start gap-2 rounded-md border border-warning/35 bg-warning-muted/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning">
          <RefreshCw className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{resetNotice.message}</span>
        </div>
      )}

      {fileAttachments.length > 0 && currentSessionId && (
        <div className="ml-5 flex flex-wrap gap-1.5">
          {fileAttachments.map((file) => (
            <button
              key={file.id}
              type="button"
              disabled={downloadingId === file.id}
              onClick={() => { void handleDownload(file) }}
              title={`${file.virtualPath} · ${formatByteSize(file.byteSize)}（点击下载）`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary/50 px-2 py-1 text-[11px] text-foreground transition-colors hover:border-border-strong hover:bg-secondary disabled:opacity-60"
            >
              <Download className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate font-medium">{file.fileName}</span>
              <span className="shrink-0 text-muted-foreground">({formatByteSize(file.byteSize)})</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
})

/** 语法错误先解释影响与恢复方式；参数校验失败只展示原始输出，避免重复提示；沙盒 Python 展开时同时展示执行源码。 */
export function ToolExecutionDetails({ errorCode, output, isScriptGroup, emptyLabel, scriptCode }: {
  errorCode?: string; output?: string; isScriptGroup?: boolean; emptyLabel?: string; scriptCode?: string
}) {
  const errorInfo = errorCode && errorCode !== 'TOOL_ARGUMENT_INVALID' ? formatErrorCode(errorCode) : null
  const syntaxError = errorCode === 'CODEMODE_SYNTAX_ERROR'
  const title = syntaxError ? '脚本错误详情' : isScriptGroup ? '脚本输出' : scriptCode ? '执行输出' : undefined
  const scriptBlock = scriptCode
    ? <CodeBlock title="Python 脚本" language="python" code={scriptCode} lineNumbers maxHeight="240px" />
    : null
  const content = output ? <CodeBlock title={title} code={output} maxHeight="288px" />
    : emptyLabel && <p className="text-[11px] text-muted-foreground">{emptyLabel}</p>
  const notice = errorInfo && <div className={`space-y-1 rounded-md border p-2.5 text-[11px] ${errorInfo.isUnknownOutcome
    ? 'border-warning/40 bg-warning-muted text-warning' : 'border-destructive/40 bg-destructive-muted text-destructive'}`}>
    <div className="flex items-center gap-1.5 font-semibold">
      {errorInfo.isUnknownOutcome ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Info className="h-3.5 w-3.5 shrink-0" />}
      {errorInfo.title}
    </div>
    <p className="leading-relaxed">{errorInfo.detail}</p>
  </div>
  return syntaxError ? <>{scriptBlock}{notice}{content}</> : <>{scriptBlock}{content}{notice}</>
}
