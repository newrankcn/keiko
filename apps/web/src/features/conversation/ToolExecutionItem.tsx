import { memo, useState, type ReactNode } from 'react'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { AlertTriangle, FilePenLine, FileText, FolderOpen, Globe, Info, ListTodo, Search, SquareTerminal, Wrench } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { getToolRisk, presentTool } from '../../models/conversation/tool-presentation.js'
import { formatErrorCode } from '../../models/conversation/status-mapping.js'
import { CodeBlock } from '../../ui/code-block.js'
import { Trace } from '../../ui/trace.js'
import { ScrollFade } from '../../ui/scroll-fade.js'
import { ToolDuration } from './ToolDuration.js'

interface ToolExecutionItemProps {
  tool: ConversationToolView
  nestedTools?: readonly ConversationToolView[]
  active?: boolean
  children?: ReactNode
}

const ICONS: Record<ReturnType<typeof presentTool>['icon'], LucideIcon> = {
  file: FileText, edit: FilePenLine, search: Search, folder: FolderOpen, terminal: SquareTerminal, plan: ListTodo, web: Globe, tool: Wrench,
}

/** 紧凑工具记录行；收起态跳过输出与错误详情子树构造，未知副作用始终保留风险提示。 */
export const ToolExecutionItem = memo(function ToolExecutionItem({ tool, nestedTools = [], active = false, children }: ToolExecutionItemProps) {
  const [open, setOpen] = useState(false)
  const presentation = presentTool(tool, active, nestedTools)
  const ownRisk = getToolRisk([tool])
  const risk = getToolRisk([tool, ...nestedTools])
  const icon = risk === 'unknown' ? AlertTriangle : ICONS[presentation.icon]
  const running = active && (tool.status === 'pending' || tool.status === 'running')
  const isScriptGroup = tool.name === 'codemode' && nestedTools.length > 0
  const errorCode = open ? (ownRisk === 'unknown' ? 'TOOL_OUTCOME_UNKNOWN' : tool.errorCode ?? tool.result?.errorCode) : undefined
  const errorInfo = errorCode ? formatErrorCode(errorCode) : null
  const output = open ? tool.result?.output : undefined

  return <Trace label={presentation.label} icon={icon} description={presentation.target} running={running}
    open={open} onOpenChange={setOpen}
    tone={risk === 'unknown' ? 'warning' : risk === 'failed' ? 'error' : undefined}
    contentClassName="space-y-2 px-1.5 pb-1.5 pt-1"
    trailing={<>
      {risk === 'unknown' && ownRisk !== 'unknown' && <span className="shrink-0 text-warning">子调用结果未知</span>}
      {risk === 'failed' && ownRisk !== 'failed' && <span className="shrink-0 text-destructive">有子调用失败</span>}
      <ToolDuration tool={tool} active={active} />
    </>}>
    {open && <>
      {children && <ScrollFade className="max-h-80 border-l border-border/70 pl-3" contentClassName="space-y-0.5">{children}</ScrollFade>}
      {output ? <CodeBlock title={isScriptGroup ? '脚本输出' : undefined} code={output} maxHeight="288px" />
        : !isScriptGroup && !running && !children && <p className="text-[11px] text-muted-foreground">{tool.result ? '（无输出）' : '未记录输出'}</p>}
      {errorInfo && <div className={`space-y-1 rounded-md border p-2.5 text-[11px] ${errorInfo.isUnknownOutcome
        ? 'border-warning/40 bg-warning-muted text-warning' : 'border-destructive/40 bg-destructive-muted text-destructive'}`}>
        <div className="flex items-center gap-1.5 font-semibold">
          {errorInfo.isUnknownOutcome ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Info className="h-3.5 w-3.5 shrink-0" />}
          {errorInfo.title}
        </div>
        <p className="leading-relaxed">{errorInfo.detail}</p>
      </div>}
    </>}
  </Trace>
})
