import { useEffect, useId, useState } from 'react'
import type { RefObject } from 'react'
import type { PromptEditorHandle } from './PromptEditor.js'
import { MAX_COMMAND_SPANS, type CommandSpan } from '@keiko/protocol/domain'
import type { DirectoryAccessContext } from '@keiko/protocol/gateway'
import { getMcpUnavailableReason, usePromptCatalog } from './usePromptCatalog.js'
import { findCommand } from './prompt-tags.js'

/** 只在用户确认候选后插入标签，不执行指令或重排正文。 */
export function useSlashCommands(options: {
  input: string
  editorRef: RefObject<PromptEditorHandle | null>
  tags: readonly CommandSpan[]
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  disabled: boolean
  canStartNewSession: boolean
  allowPlan: boolean
  allowSkills: boolean
  allowMcp: boolean
  directMcpOnly?: boolean
  hasAttachments: boolean
  hasReferences: boolean
}) {
  const { input, editorRef, agentId, directoryAccess, directory, contextKey, disabled, canStartNewSession, hasAttachments,
    allowPlan, allowSkills, allowMcp, directMcpOnly } = options
  const [command, setCommand] = useState<(NonNullable<ReturnType<typeof findCommand>> & { contextKey: string }) | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const listId = useId()
  const currentCommand = !disabled && command?.contextKey === contextKey && command.value === input ? command : null
  const open = currentCommand !== null
  const { current, loading, retry } = usePromptCatalog({ open, agentId, directoryAccess, directory, contextKey, allowSkills, allowMcp, directMcpOnly })
  const groups = ['command' as const, ...(allowSkills ? ['skill' as const] : []), ...(allowMcp ? ['mcp' as const] : [])]
  const title = ['指令', ...(allowSkills ? ['技能'] : []), ...(allowMcp ? ['MCP'] : [])].join('、')
  const query = currentCommand?.query.toLowerCase() ?? ''
  const scope = query.startsWith('skill:') ? 'skill' : query.startsWith('mcp:') ? 'mcp' : null
  const search = scope ? query.slice(scope.length + 1) : query
  const commandUnavailableReason = options.hasReferences ? '内部指令不能附带引用' : hasAttachments ? '内部指令不能附带附件'
    : currentCommand && (input.slice(0, currentCommand.start).trim() || input.slice(currentCommand.end).trim()) ? '内部指令需单独发送' : undefined
  const allEntries: {
    id: string
    kind: 'command' | 'skill' | 'mcp'
    name: string
    description: string
    disabledReason?: string
  }[] = [
    ...(canStartNewSession ? [{ id: 'command:new', kind: 'command' as const, name: '/new', description: '打开新会话，保留当前智能体与项目并恢复草稿', disabledReason: commandUnavailableReason }] : []),
    ...(allowPlan ? [{ id: 'command:plan', kind: 'command' as const, name: '/plan', description: '进入计划模式；可附需求，调查并保存会话计划文档' }] : []),
    { id: 'command:compact', kind: 'command', name: '/compact', description: '压缩当前会话上下文，保留对话记录', disabledReason: commandUnavailableReason },
    ...(current?.skills.map((skill) => ({ id: `skill:${skill.name}`, kind: 'skill' as const, name: skill.name, description: skill.description })) ?? []),
    ...(current?.servers.map((server) => ({ id: `mcp:${server.id}`, kind: 'mcp' as const, name: server.id, description: server.name || server.id, disabledReason: getMcpUnavailableReason(server) ?? undefined })) ?? []),
  ]
  const entries = allEntries.filter((entry) => (!scope || entry.kind === scope) &&
    `${entry.name} ${entry.description} ${entry.kind === 'command' ? '内部指令 command' : entry.kind === 'skill' ? '技能 skill' : 'MCP'}`.toLowerCase().includes(search))
    .map((entry) => options.tags.length >= MAX_COMMAND_SPANS
      ? { ...entry, disabledReason: `每条消息最多 ${MAX_COMMAND_SPANS} 枚命令标签` } : entry)
  const selectable = entries.filter((entry) => !entry.disabledReason)
  const activeEntry = selectable.find((entry) => entry.id === activeId) ?? selectable[0]
  const activeIndex = entries.findIndex((entry) => entry.id === activeEntry?.id)

  const close = () => { setCommand(null); setActiveId(null) }
  useEffect(() => { close() }, [contextKey, disabled])
  const activeEntryId = activeEntry?.id
  useEffect(() => {
    if (open && activeEntryId) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeEntryId, activeIndex, listId])

  const sync = (value: string, start: number, end: number, spans: readonly CommandSpan[]) => {
    const next = disabled ? null : findCommand(value, start, end, spans)
    if (!next) { close(); return false }
    if (next.query !== currentCommand?.query) setActiveId(null)
    setCommand({ ...next, contextKey })
    return true
  }

  const select = (entry: (typeof entries)[number]) => {
    if (!currentCommand || entry.disabledReason) return
    const token = entry.kind === 'command' ? entry.name : `/${entry.kind}:${entry.name}`
    editorRef.current?.replace(currentCommand.start, currentCommand.end, token,
      { value: input, cursor: currentCommand.end }, entry.description)
    close()
  }

  /** 菜单先消费选择键；目录加载中或没有可选项时，Enter 不得误发消息。 */
  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (!open || event.isComposing) return false
    if (event.key === 'Escape') { event.preventDefault(); close(); return true }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const index = selectable.findIndex((entry) => entry.id === activeEntry?.id)
      const next = selectable.length ? (index + (event.key === 'ArrowDown' ? 1 : -1) + selectable.length) % selectable.length : 0
      setActiveId(selectable[next]?.id ?? null)
      return true
    }
    if (event.key === 'Tab' && (event.shiftKey || !activeEntry)) { close(); return false }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault()
      if (activeEntry) select(activeEntry)
      return true
    }
    return false
  }

  return {
    open, listId, entries, activeEntry, activeIndex, scope, loading, groups, title,
    skillError: !agentId ? '请选择智能体以加载技能' : current?.skillError ? '技能加载失败，可点击刷新重试' : null,
    mcpError: !agentId ? '请选择智能体以加载 MCP' : current?.mcpError ? 'MCP 加载失败，可点击刷新重试' : null,
    close, sync, select, handleKeyDown, retry,
  }
}
