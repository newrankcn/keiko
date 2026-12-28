import { useEffect, useRef, useState } from 'react'
import { Check, Download, EllipsisVertical, Loader2, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { downloadSessionDiagnostics } from '../../models/gateway/api.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { IconButton } from '../../ui/icon-button.js'

/** 收纳进更多操作菜单的会话与工作区入口；缺少 `onSelect` 表示当前不可用，不展示。 */
export interface SessionActionTool {
  label: string
  description?: string
  Icon: LucideIcon
  onSelect?: () => void
  expanded?: boolean
}

/** 当前会话的更多操作与工作区入口；没有会话时只提供入口。切换会话时取消尚未完成的导出。 */
export function SessionActionsMenu({ sessionId, isGatewayHealthy, tools }: {
  sessionId: string | null
  isGatewayHealthy: boolean
  tools: readonly SessionActionTool[]
}) {
  const [isExporting, setIsExporting] = useState(false)
  const exportRequest = useRef<AbortController | null>(null)
  useEffect(() => () => exportRequest.current?.abort(), [])

  async function exportSession() {
    if (!sessionId || !isGatewayHealthy || exportRequest.current) return
    const controller = new AbortController()
    exportRequest.current = controller
    setIsExporting(true)
    try {
      const blob = await downloadSessionDiagnostics(sessionId, controller.signal)
      controller.signal.throwIfAborted()
      const url = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.href = url
        link.download = `keiko-session-${sessionId}.json`
        document.body.append(link)
        link.click()
        link.remove()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 10_000)
      }
      toast.success('已开始下载会话 JSON')
    } catch (error) {
      if (!controller.signal.aborted) toast.error(`导出会话失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      exportRequest.current = null
      if (!controller.signal.aborted) setIsExporting(false)
    }
  }

  const available = tools.filter(({ onSelect }) => onSelect !== undefined)
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <IconButton type="button" aria-label="更多会话操作" aria-busy={isExporting} size="icon-sm"
        className="text-muted-foreground hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground">
        {isExporting ? <Loader2 aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
          : <EllipsisVertical aria-hidden="true" className="size-4" />}
      </IconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="min-w-48">
      {available.map(({ label, description, Icon, onSelect, expanded }) => <DropdownMenuItem key={label} aria-expanded={expanded} onSelect={onSelect}>
        <Icon aria-hidden="true" className="size-4 shrink-0" />
        <span>
          {label}
          {description && <span className="block text-xs text-muted-foreground">{description}</span>}
        </span>
        {expanded && <Check aria-hidden="true" className="ml-auto size-3.5 shrink-0" />}
      </DropdownMenuItem>)}
      {available.length > 0 && sessionId !== null && <DropdownMenuSeparator />}
      {sessionId !== null && <DropdownMenuItem disabled={isExporting || !isGatewayHealthy} onSelect={() => { void exportSession() }}>
        <Download aria-hidden="true" className="size-4 shrink-0" />
        <span>
          {isExporting ? '正在导出会话…' : '导出会话 JSON'}
          <span className="block text-xs text-muted-foreground">包含对话、命令和工具输出</span>
        </span>
      </DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>
}
