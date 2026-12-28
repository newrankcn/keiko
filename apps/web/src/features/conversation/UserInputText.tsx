import { parseCommandToken, type CommandSpan } from '@keiko/protocol/domain'
import { BookOpen, ClipboardList, Plug, Terminal } from 'lucide-react'

/** 历史消息不依赖实时目录；提示与图标均不进入复制和引用的原文。 */
export function commandLabel(token: string, description?: string) {
  const { kind, name } = parseCommandToken(token)
  const label = kind === 'command' ? name.slice(1) : name
  const type = kind === 'skill' ? '技能' : kind === 'mcp' ? 'MCP' : '内部指令'
  const hint = description || (name === '/plan' ? '先制定计划，再执行任务' : name === '/compact' ? '压缩当前会话上下文'
    : name === '/new' ? '打开新会话' : kind === 'skill' ? `显式加载技能 ${name}` : `请使用 MCP 服务 ${name} 协助完成任务`)
  return { label, type, hint, Icon: kind === 'skill' ? BookOpen : kind === 'mcp' ? Plug : name === '/plan' ? ClipboardList : Terminal }
}

export const tagClassName = 'mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md bg-secondary px-1.5 align-baseline font-medium text-foreground'

/** 分段渲染仍按完整正文的命令坐标取词，引用只能落在标签外。 */
export function UserInputText({ input, commandSpans = [], from = 0, to = input.length }: {
  input: string; commandSpans?: readonly CommandSpan[]; from?: number; to?: number
}) {
  let offset = from
  return <>{commandSpans.map(({ start, end }) => {
    if (start < from || end > to) return null
    const prefix = input.slice(offset, start)
    offset = end
    const token = input.slice(start, end)
    const { label, type, hint, Icon } = commandLabel(token)
    return <span key={start}>{prefix}<span className={`${tagClassName} select-all`} title={hint} role="img" aria-label={`${type} ${label}：${hint}`}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0 select-none text-muted-foreground" />
      <span className="min-w-0 truncate"><span className="text-[0px]">{token.slice(0, -label.length)}</span>{label}</span>
    </span></span>
  })}{input.slice(offset, to)}</>
}
