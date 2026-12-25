import { memo, useState, type ReactNode } from 'react'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { AlertTriangle, BookOpen, FilePenLine, FileText, FolderOpen, Globe, Info, ListTodo, Search, SquareTerminal, Wrench } from 'lucide-react'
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
  skillName?: string
  active?: boolean
  children?: ReactNode
}

const ICONS: Record<ReturnType<typeof presentTool>['icon'], LucideIcon> = {
  file: FileText, edit: FilePenLine, search: Search, folder: FolderOpen, terminal: SquareTerminal, plan: ListTodo, web: Globe, tool: Wrench, skill: BookOpen,
}

/** 紧凑工具记录行；收起态跳过输出与错误详情子树构造，未知副作用始终保留风险提示。 */
export const ToolExecutionItem = memo(function ToolExecutionItem({ tool, nestedTools = [], skillName, active = false, children }: ToolExecutionItemProps) {
  const [open, setOpen] = useState(false)
  const presentation = presentTool(tool, active, nestedTools, skillName)
  const ownRisk = getToolRisk([tool])
  const risk = getToolRisk([tool, ...nestedTools])
  const icon = risk === 'unknown' ? AlertTriangle : ICONS[presentation.icon]
  const running = active && (tool.status === 'pending' || tool.status === 'running')
  const isScriptGroup = tool.name === 'codemode' && nestedTools.length > 0

  return <Trace label={presentation.label} icon={icon} description={presentation.target} running={running}
    open={open} onOpenChange={setOpen}
    tone={risk === 'unknown' || risk === 'argument_invalid' ? 'warning' : risk === 'failed' ? 'error' : undefined}
    contentClassName="space-y-2 px-1.5 pb-1.5 pt-1"
    trailing={<>
      {risk === 'unknown' && ownRisk !== 'unknown' && <span className="shrink-0 text-warning">子调用结果未知</span>}
      {risk === 'failed' && ownRisk !== 'failed' && <span className="shrink-0 text-destructive">有子调用失败</span>}
      {risk === 'argument_invalid' && ownRisk !== 'argument_invalid' && <span className="shrink-0 text-warning">子调用参数需修正</span>}
      <ToolDuration tool={tool} active={active} />
    </>}>
    {open && <>
      {children && <ScrollFade className="max-h-80 border-l border-border/70 pl-3" contentClassName="space-y-0.5">{children}</ScrollFade>}
      <ToolExecutionDetails errorCode={presentation.errorCode} output={tool.result?.output} isScriptGroup={isScriptGroup}
        emptyLabel={isScriptGroup || running || children ? undefined : tool.result ? '（无输出）' : '未记录输出'} />
    </>}
  </Trace>
})

/** 语法错误先解释影响和恢复方式，再展示可复制的原始输出；其他工具保留原顺序。 */
export function ToolExecutionDetails({ errorCode, output, isScriptGroup, emptyLabel }: {
  errorCode?: string; output?: string; isScriptGroup?: boolean; emptyLabel?: string
}) {
  const errorInfo = errorCode ? formatErrorCode(errorCode) : null
  const syntaxError = errorCode === 'CODEMODE_SYNTAX_ERROR'
  const title = syntaxError ? '脚本错误详情' : isScriptGroup ? '脚本输出' : undefined
  const content = output ? <CodeBlock title={title} code={output} maxHeight="288px" />
    : emptyLabel && <p className="text-[11px] text-muted-foreground">{emptyLabel}</p>
  const useWarningTone = Boolean(errorInfo && (errorInfo.isUnknownOutcome || errorInfo.tone === 'warning'))
  const notice = errorInfo && <div className={`space-y-1 rounded-md border p-2.5 text-[11px] ${useWarningTone
    ? 'border-warning/40 bg-warning-muted text-warning' : 'border-destructive/40 bg-destructive-muted text-destructive'}`}>
    <div className="flex items-center gap-1.5 font-semibold">
      {errorInfo.isUnknownOutcome ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Info className="h-3.5 w-3.5 shrink-0" />}
      {errorInfo.title}
    </div>
    <p className="leading-relaxed">{errorInfo.detail}</p>
  </div>
  return syntaxError ? <>{notice}{content}</> : <>{content}{notice}</>
}
