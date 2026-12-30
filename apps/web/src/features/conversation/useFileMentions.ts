import { useEffect, useId, useMemo, useState } from 'react'
import type { RefObject } from 'react'
import type { PromptEditorHandle } from './PromptEditor.js'
import type { CommandSpan, SessionFilePage } from '@keiko/protocol/domain'
import type { DirectoryAccessContext, FileMentionEntry, FileMentionList } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'
import { formatByteSize } from './ToolExecutionItem.js'

/** 在光标处识别尚未完成的 @路径；邮箱和已加引号的引用不触发选择。 */
function findMention(value: string, start: number, end: number, spans: readonly CommandSpan[]) {
  if (start === 0 || start !== end) return null
  let left = 0, right = value.length
  for (const tag of spans) {
    if (tag.end <= start) left = tag.end
    else if (tag.start < start) return null
    else { right = tag.start; break }
  }
  const at = value.lastIndexOf('@', start - 1)
  if (at < left || (at > left && /[\w@]/.test(value[at - 1]!))) return null
  const query = value.slice(at + 1, start)
  if (/[\s@"'`<>]/.test(query) || query.length > 256) return null
  const suffix = value.slice(start, right).match(/^[^\s@"'`<>]*/)?.[0] ?? ''
  return { start: at, end: start + suffix.length, query, cursor: start, value }
}

/** 使用服务端返回的确切路径；同名文件也不能用显示名拼接路径。 */
export function toSessionFileMentions(page: SessionFilePage, search: string): FileMentionList {
  const term = search.toLowerCase()
  const matches = page.items.filter((file) => file.fileName.toLowerCase().includes(term))
  const counts = new Map<string, number>()
  for (const file of matches) counts.set(file.fileName, (counts.get(file.fileName) ?? 0) + 1)
  return {
    directory: '会话文件', truncated: page.nextCursor !== null,
    entries: matches.map((file) => {
      const date = file.committedAt ? new Date(file.committedAt).toLocaleString() : undefined
      const suffix = (counts.get(file.fileName) ?? 0) > 1 ? file.id.slice(-8) : undefined
      return { name: file.fileName, path: file.virtualPath, kind: 'file',
        relativePath: [formatByteSize(file.byteSize), date, suffix].filter(Boolean).join(' · ') }
    }),
  }
}

/** 管理光标处的文件引用。沙盒只查询当前会话已送达文件，既不浏览也不回退到宿主目录。 */
export function useFileMentions(options: {
  input: string
  editorRef: RefObject<PromptEditorHandle | null>
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  disabled: boolean
  sessionFiles?: boolean
  sessionId?: string
}) {
  const { input, editorRef, agentId, directoryAccess, directory, contextKey, disabled, sessionId, sessionFiles = false } = options
  const [mention, setMention] = useState<(NonNullable<ReturnType<typeof findMention>> & { contextKey: string }) | null>(null)
  const [directories, setDirectories] = useState<string[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ key: string; data?: FileMentionList; error?: string } | null>(null)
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
  const currentMention = !disabled && mention?.contextKey === contextKey && mention.value === input ? mention : null
  const mentionQuery = currentMention?.query
  const open = currentMention !== null
  const browseDirectory = sessionFiles ? null : directories.at(-1) ?? directory
  const canSearch = sessionFiles ? Boolean(sessionId) : Boolean(agentId && browseDirectory)
  const requestKey = open && canSearch && mentionQuery !== undefined
    ? JSON.stringify([sessionFiles ? sessionId : [agentId, browseDirectory, stableDirectoryAccess], mentionQuery, contextKey, revision]) : null
  const current = result?.key === requestKey ? result : null
  const entries = current?.data?.entries ?? []
  const activeEntry = entries[activeIndex]

  const close = () => { setMention(null); setDirectories([]); setActiveIndex(0) }
  useEffect(() => { close() }, [contextKey, disabled])
  useEffect(() => {
    if (!requestKey || mentionQuery === undefined) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const request = sessionFiles
        ? sessionId && gatewayClient.listSessionFilePage(sessionId, { search: mentionQuery }, controller.signal)
          .then((page) => toSessionFileMentions(page, mentionQuery))
        : agentId && browseDirectory && gatewayClient.listFileMentions(agentId, browseDirectory, mentionQuery, controller.signal, stableDirectoryAccess)
      if (!request) return
      void request.then(
        (data) => { if (!controller.signal.aborted) setResult({ key: requestKey, data }) },
        () => { if (!controller.signal.aborted) setResult({ key: requestKey, error: sessionFiles ? '会话文件加载失败，请重试' : '无法加载文件，请检查目录权限或重试' }) },
      )
    }, 150)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [requestKey, agentId, browseDirectory, mentionQuery, stableDirectoryAccess, sessionFiles, sessionId])

  useEffect(() => {
    if (open && activeEntry) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, activeEntry, listId])

  const sync = (value: string, start: number, end: number, spans: readonly CommandSpan[]) => {
    if (disabled) return
    const next = findMention(value, start, end, spans)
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
    editorRef.current?.replace(currentMention.start, currentMention.end, reference, { value: input, cursor: currentMention.cursor })
    close()
  }

  const browse = (path?: string) => {
    if (!currentMention || sessionFiles) return
    if (!editorRef.current?.replace(currentMention.start, currentMention.end, '@', { value: input, cursor: currentMention.cursor })) { close(); return }
    setDirectories((previous) => path ? [...previous, path] : previous.slice(0, -1))
    setActiveIndex(0)
  }

  /** 候选菜单优先处理确认键，加载中按 Enter 也不会误发送消息。 */
  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (!open || event.isComposing) return false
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
    canGoBack: !sessionFiles && directories.length > 0, loading: Boolean(requestKey && !current), canSearch, sessionFiles,
    error: sessionFiles ? (!sessionId ? '发送文件后，可在这里引用会话文件' : current?.error)
      : !agentId ? '请选择智能体' : !directory ? '请先选择工作目录，再使用 @ 引用文件或目录' : current?.error,
    truncated: current?.data?.truncated ?? false,
    close, sync, select, browse, handleKeyDown, retry: () => setRevision((value) => value + 1),
  }
}
