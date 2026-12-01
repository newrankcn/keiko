import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { DirectoryAccessContext } from '@keiko/protocol/gateway'
import { getMcpUnavailableReason, usePromptCatalog } from './usePromptCatalog.js'

/** 仅识别消息开头、光标所在的斜杠词元，避免路径和正文中的斜杠触发指令。 */
function findCommand(value: string, start: number, end: number) {
  if (start !== end) return null
  const match = /^(\s*)\/([^\s/]*)/.exec(value)
  if (!match) return null
  const tokenStart = match[1].length
  const tokenEnd = match[0].length
  if (start <= tokenStart || start > tokenEnd) return null
  return { start: tokenStart, end: tokenEnd, query: value.slice(tokenStart + 1, start), value }
}

/**
 * 管理输入区的 / 候选、键盘选择与草稿插入；选择本身不执行任何操作。
 * 技能沿用 /skill: 前缀，MCP 沿用明确的用户使用提示，内部指令等待正式提交。
 */
export function useSlashCommands(options: {
  input: string
  setInput: (value: string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  disabled: boolean
  canStartNewSession: boolean
  hasImages: boolean
}) {
  const { input, setInput, textareaRef, agentId, directoryAccess, directory, contextKey, disabled, canStartNewSession, hasImages } = options
  const [command, setCommand] = useState<(NonNullable<ReturnType<typeof findCommand>> & { contextKey: string }) | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const selectionFrame = useRef<number | null>(null)
  const listId = useId()
  const currentCommand = !disabled && command?.contextKey === contextKey && command.value === input ? command : null
  const open = currentCommand !== null
  const { current, loading, retry } = usePromptCatalog({ open, agentId, directoryAccess, directory, contextKey })
  const query = currentCommand?.query.toLowerCase() ?? ''
  const scope = query.startsWith('skill:') ? 'skill' : query.startsWith('mcp:') ? 'mcp' : null
  const search = scope ? query.slice(scope.length + 1) : query
  const commandUnavailableReason = hasImages ? '内部指令不能附带图片'
    : currentCommand && input.slice(currentCommand.end).trim() ? '内部指令需单独发送' : undefined
  const allEntries: {
    id: string
    kind: 'command' | 'skill' | 'mcp'
    name: string
    description: string
    disabledReason?: string
  }[] = [
    ...(canStartNewSession ? [{ id: 'command:new', kind: 'command' as const, name: '/new', description: '打开新会话，保留当前智能体与项目并恢复草稿', disabledReason: commandUnavailableReason }] : []),
    { id: 'command:plan', kind: 'command', name: '/plan', description: '进入计划模式；可附需求，调查并保存会话计划文档' },
    { id: 'command:compact', kind: 'command', name: '/compact', description: '压缩当前会话上下文，保留对话记录', disabledReason: commandUnavailableReason },
    ...(current?.skills.map((skill) => ({ id: `skill:${skill.name}`, kind: 'skill' as const, name: skill.name, description: skill.description })) ?? []),
    ...(current?.servers.map((server) => ({ id: `mcp:${server.id}`, kind: 'mcp' as const, name: server.id, description: server.name || server.id, disabledReason: getMcpUnavailableReason(server) ?? undefined })) ?? []),
  ]
  const entries = allEntries.filter((entry) => (!scope || entry.kind === scope) &&
    `${entry.name} ${entry.description} ${entry.kind === 'command' ? '内部指令 command' : entry.kind === 'skill' ? '技能 skill' : 'MCP'}`.toLowerCase().includes(search))
  const selectable = entries.filter((entry) => !entry.disabledReason)
  const activeEntry = selectable.find((entry) => entry.id === activeId) ?? selectable[0]
  const activeIndex = entries.findIndex((entry) => entry.id === activeEntry?.id)

  const close = () => { setCommand(null); setActiveId(null) }
  useEffect(() => {
    close()
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
  }, [contextKey, disabled])
  useEffect(() => () => {
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
  }, [])
  const activeEntryId = activeEntry?.id
  useEffect(() => {
    if (open && activeEntryId) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeEntryId, activeIndex, listId])

  const sync = (value: string, start: number, end: number) => {
    if (disabled) { close(); return }
    const next = findCommand(value, start, end)
    if (!next) { close(); return }
    if (next.query !== currentCommand?.query) setActiveId(null)
    setCommand({ ...next, contextKey })
  }

  const select = (entry: (typeof entries)[number]) => {
    if (!currentCommand || entry.disabledReason) return
    const task = input.slice(currentCommand.end).trimStart()
    const prefix = entry.kind === 'command' ? `${entry.name} `
      : entry.kind === 'skill' ? `/skill:${entry.name} `
        : `请使用 MCP 服务 ${entry.name} 协助完成以下任务：\n`
    setInput(input.slice(0, currentCommand.start) + prefix + task)
    const position = currentCommand.start + prefix.length
    close()
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
    selectionFrame.current = requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(position, position)
      selectionFrame.current = null
    })
  }

  /** 菜单先消费选择键；目录加载中或没有可选项时，Enter 不得误发消息。 */
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || event.nativeEvent.isComposing) return false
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
    open, listId, entries, activeEntry, activeIndex, scope, loading,
    skillError: !agentId ? '请选择智能体以加载技能' : current?.skillError ? '技能加载失败，可点击刷新重试' : null,
    mcpError: !agentId ? '请选择智能体以加载 MCP' : current?.mcpError ? 'MCP 加载失败，可点击刷新重试' : null,
    close, sync, select, handleKeyDown, retry,
  }
}
