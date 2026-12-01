import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { DirectoryAccessContext, FileMentionEntry, FileMentionList } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'

/** 在光标处识别尚未完成的 @路径；邮箱和已加引号的引用不触发选择。 */
function findMention(value: string, start: number, end: number) {
  if (start === 0 || start !== end) return null
  const at = value.lastIndexOf('@', start - 1)
  if (at < 0 || (at > 0 && /[\w@]/.test(value[at - 1]!))) return null
  const query = value.slice(at + 1, start)
  if (/[\s@"'`<>]/.test(query) || query.length > 256) return null
  const suffix = value.slice(start).match(/^[^\s@"'`<>]*/)?.[0] ?? ''
  return { start: at, end: start + suffix.length, query }
}

/**
 * 管理光标处的文件引用与目录浏览；请求可取消，旧目录或旧搜索结果不得回填。
 * 选择仅向正式用户文本插入绝对路径，继续沿用现有消息提交和工具授权链路。
 */
export function useFileMentions(options: {
  input: string
  setInput: (value: string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  disabled: boolean
}) {
  const { input, setInput, textareaRef, agentId, directoryAccess, directory, contextKey, disabled } = options
  const [mention, setMention] = useState<(NonNullable<ReturnType<typeof findMention>> & { contextKey: string }) | null>(null)
  const [directories, setDirectories] = useState<string[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: FileMentionList; error?: string } | null>(null)
  const selectionFrame = useRef<number | null>(null)
  const listId = useId()
  const accessSessionId = directoryAccess?.sessionId
  const accessPermissionMode = directoryAccess?.permissionMode
  const stableDirectoryAccess = useMemo<DirectoryAccessContext | undefined>(() => {
    if (accessSessionId === undefined && accessPermissionMode === undefined) return undefined
    return {
      ...(accessSessionId !== undefined ? { sessionId: accessSessionId } : {}),
      ...(accessPermissionMode !== undefined ? { permissionMode: accessPermissionMode } : {}),
    }
  }, [accessSessionId, accessPermissionMode])
  const currentMention = !disabled && mention?.contextKey === contextKey ? mention : null
  const mentionQuery = currentMention?.query
  const open = currentMention !== null
  const browseDirectory = directories.at(-1) ?? directory
  const requestKey = open && agentId && browseDirectory && mentionQuery !== undefined
    ? JSON.stringify([agentId, browseDirectory, mentionQuery, stableDirectoryAccess, contextKey, revision]) : null
  const current = result?.key === requestKey ? result : null
  const entries = current?.data?.entries ?? []
  const activeEntry = entries[activeIndex]

  const close = () => { setMention(null); setDirectories([]); setActiveIndex(0) }
  useEffect(() => {
    close()
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
  }, [contextKey, disabled])
  useEffect(() => () => {
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
  }, [])

  useEffect(() => {
    if (!requestKey || !agentId || !browseDirectory || mentionQuery === undefined) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void gatewayClient.listFileMentions(agentId, browseDirectory, mentionQuery, controller.signal, stableDirectoryAccess).then(
        (data) => { if (!controller.signal.aborted) setResult({ key: requestKey, data }) },
        () => { if (!controller.signal.aborted) setResult({ key: requestKey, error: '无法加载文件，请检查目录权限或重试' }) },
      )
    }, 150)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [requestKey, agentId, browseDirectory, mentionQuery, stableDirectoryAccess])

  useEffect(() => {
    if (open && activeEntry) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, activeEntry, listId])

  const focusAt = (position: number) => {
    if (selectionFrame.current !== null) cancelAnimationFrame(selectionFrame.current)
    selectionFrame.current = requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(position, position)
      selectionFrame.current = null
    })
  }

  const sync = (value: string, start: number, end: number) => {
    if (disabled) return
    const next = findMention(value, start, end)
    if (!next) { close(); return }
    if (!currentMention || currentMention.start !== next.start) setDirectories([])
    setMention({ ...next, contextKey })
    setActiveIndex(0)
  }

  const select = (entry: FileMentionEntry) => {
    if (!currentMention) return
    // JSON 引号保留空格、反斜杠和特殊字符，目录以分隔符结尾以便模型识别。
    const target = entry.kind === 'directory' && !/[\\/]$/.test(entry.path) ? `${entry.path}/` : entry.path
    const reference = `@${JSON.stringify(target)} `
    setInput(input.slice(0, currentMention.start) + reference + input.slice(currentMention.end))
    focusAt(currentMention.start + reference.length)
    close()
  }

  const browse = (path?: string) => {
    if (!currentMention) return
    setDirectories((previous) => path ? [...previous, path] : previous.slice(0, -1))
    setInput(input.slice(0, currentMention.start) + '@' + input.slice(currentMention.end))
    setMention({ ...currentMention, end: currentMention.start + 1, query: '' })
    setActiveIndex(0)
    focusAt(currentMention.start + 1)
  }

  /** 候选菜单优先处理确认键，加载中按 Enter 也不会误发送消息。 */
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || event.nativeEvent.isComposing) return false
    if (event.key === 'Escape') { event.preventDefault(); close(); return true }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => entries.length ? (index + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length : 0)
      return true
    }
    if (event.key === 'Tab' && event.shiftKey) { close(); return false }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      if (event.key === 'Tab' && !activeEntry) { close(); return false }
      event.preventDefault()
      if (activeEntry) select(activeEntry)
      return true
    }
    if (event.key === 'ArrowRight' && activeEntry?.kind === 'directory') {
      event.preventDefault(); browse(activeEntry.path); return true
    }
    if (event.key === 'ArrowLeft' && !currentMention?.query && directories.length > 0) {
      event.preventDefault(); browse(); return true
    }
    return false
  }

  return {
    open, listId, entries, activeIndex, activeEntry, directory: current?.data?.directory ?? browseDirectory,
    canGoBack: directories.length > 0, loading: Boolean(requestKey && !current),
    error: !agentId ? '请选择智能体' : !directory ? '请先选择工作目录，再使用 @ 引用文件或目录' : current?.error,
    truncated: current?.data?.truncated ?? false,
    close, sync, select, browse, handleKeyDown, retry: () => setRevision((value) => value + 1),
  }
}
