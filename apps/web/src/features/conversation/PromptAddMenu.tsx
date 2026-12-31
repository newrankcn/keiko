import { useEffect, useId, useRef, useState } from 'react'
import type { DirectoryAccessContext } from '@keiko/protocol/gateway'
import { BookmarkPlus, Paperclip, FolderOpen, Loader2, Plug, Plus, RefreshCw, Search, Sparkles } from 'lucide-react'
import { getMcpUnavailableReason, usePromptCatalog } from './usePromptCatalog.js'

/** 输入区的能力选择入口；选择仅修改消息草稿，不直接执行技能、MCP 或修改配置。 */
interface PromptAddMenuProps {
  agentId?: string
  directoryAccess?: DirectoryAccessContext
  directory: string | null
  contextKey: string
  disabled: boolean
  directoryDisabled?: boolean
  isPickingDirectory: boolean
  onSelectSkill?: (name: string, description: string) => void
  onSelectMcp?: (serverId: string, description: string) => void
  /** 沙盒候选仅含 Gateway 当前可原生直调的 MCP。 */
  directMcpOnly?: boolean
  onPickDirectory?: () => Promise<void>
  onAddAttachments?: () => void
  attachmentUnavailableReason?: string
  attachmentHint?: string
  onRetryAttachmentLimits?: () => void
  imagesOnly?: boolean
  onSaveProject?: () => void
}

/** 按当前 Agent 与工作目录按需加载能力目录，提供搜索、键盘选择及目录快捷操作。 */
export function PromptAddMenu({
  agentId,
  directoryAccess,
  directory,
  contextKey,
  disabled,
  directoryDisabled = false,
  isPickingDirectory,
  onSelectSkill,
  onSelectMcp,
  directMcpOnly,
  onPickDirectory,
  onSaveProject,
  onAddAttachments, attachmentUnavailableReason, attachmentHint, onRetryAttachmentLimits, imagesOnly,
}: PromptAddMenuProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const isOpen = open && !disabled
  const allowSkills = Boolean(onSelectSkill)
  const allowMcp = Boolean(onSelectMcp)
  const hasCatalog = allowSkills || allowMcp
  const catalogLabel = allowSkills ? allowMcp ? '技能或 MCP' : '技能' : 'MCP'

  useEffect(() => { setOpen(false) }, [disabled, contextKey])

  const { current, loading, retry } = usePromptCatalog({ open: isOpen, agentId, directoryAccess, directory, contextKey,
    allowSkills, allowMcp, directMcpOnly })

  useEffect(() => {
    if (!isOpen) return
    if (searchRef.current) searchRef.current.focus()
    else panelRef.current?.focus()
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [isOpen])

  const search = query.trim().toLowerCase()
  const skills = current?.skills.filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(search)) ?? []
  const servers = current?.servers.filter((server) => `${server.name} ${server.id}`.toLowerCase().includes(search)) ?? []
  const itemClassName = 'flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors duration-150 hover:bg-accent focus-visible:bg-accent focus-visible:outline-none cursor-pointer disabled:cursor-not-allowed disabled:opacity-50'

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label="添加到消息"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? panelId : undefined}
        disabled={disabled || isPickingDirectory}
        onClick={() => {
          setOpen(!isOpen)
          setQuery('')
        }}
        className="flex size-7 cursor-pointer items-center justify-center rounded-full border border-border bg-secondary/50 text-muted-foreground transition-[scale,border-color,background-color,color] duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] hover:border-border-strong hover:bg-secondary hover:text-foreground motion-safe:active:scale-95 motion-reduce:transition-none disabled:opacity-50"
      >
        {isPickingDirectory
          ? <Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          : <Plus aria-hidden="true" className={`size-3.5 transition-transform duration-[var(--duration-keiko-fast)] ease-[var(--ease-keiko-out)] ${isOpen ? 'rotate-45' : ''}`} />}
      </button>

      {isOpen && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          tabIndex={-1}
          aria-label="添加到消息"
          className="absolute bottom-9 left-0 z-30 flex max-h-[min(480px,calc(100dvh-180px))] w-[360px] max-w-[calc(100vw-3rem)] flex-col overflow-hidden rounded-2xl border border-border bg-popover/95 backdrop-blur-md shadow-[var(--shadow-keiko-float)] [transform-origin:bottom_left] motion-safe:animate-keiko-popover-in"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              triggerRef.current?.focus()
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-menu-item]:not(:disabled)'))
            if (items.length === 0) return
            event.preventDefault()
            const index = items.findIndex((item) => item === document.activeElement)
            const next = index === -1
              ? event.key === 'ArrowDown' ? 0 : items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            items[next]?.focus()
          }}
        >
          {onAddAttachments && <button type="button" data-menu-item disabled={Boolean(attachmentUnavailableReason)} className={itemClassName}
            onClick={() => { setOpen(false); onAddAttachments() }}>
            <Paperclip className="h-4 w-4 shrink-0" />
            <span className="flex flex-col">
              <span>{imagesOnly ? '添加图片' : '添加图片或文件'}</span>
              {attachmentHint && <span className="text-[11px] text-muted-foreground">{attachmentHint}</span>}
            </span>
          </button>}
          {attachmentUnavailableReason && <div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] text-muted-foreground">
            <span>{attachmentUnavailableReason}</span>
            {onRetryAttachmentLimits && <button type="button" data-menu-item className="shrink-0 hover:underline" onClick={onRetryAttachmentLimits}>重试</button>}
          </div>}
          {hasCatalog && <>
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={searchRef}
              aria-label={`搜索${catalogLabel}`}
              placeholder={`搜索${catalogLabel}…`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-6 min-w-0 flex-1 bg-transparent text-[12px] text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <button
              type="button"
              aria-label={`刷新${catalogLabel}列表`}
              disabled={loading || !agentId}
              onClick={retry}
              className="rounded p-1 text-muted-foreground hover:bg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
            {onSelectSkill && <section aria-label="技能">
              <div className="px-3 py-1.5 text-[11px] font-medium text-muted-foreground">技能</div>
              {loading ? (
                <p role="status" className="px-3 py-2 text-[12px] text-muted-foreground">正在加载技能…</p>
              ) : current?.skillError ? (
                <p role="status" className="px-3 py-2 text-[12px] text-muted-foreground">技能加载失败，可点击右上角刷新</p>
              ) : skills.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-muted-foreground">{search ? '没有匹配的技能' : '当前没有可用技能'}</p>
              ) : skills.map((skill) => (
                <button
                  key={skill.name}
                  type="button"
                  data-menu-item
                  title={`${skill.name}\n${skill.description}`}
                  onClick={() => { setOpen(false); onSelectSkill(skill.name, skill.description) }}
                  className={itemClassName}
                >
                  <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-foreground">{skill.name}</span>
                    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{skill.description}</span>
                  </span>
                </button>
              ))}
            </section>}

            {onSelectMcp && <section aria-label="MCP" className="mt-2">
              <div className="px-3 py-1.5 text-[11px] font-medium text-muted-foreground">MCP</div>
              {loading ? (
                <p role="status" className="px-3 py-2 text-[12px] text-muted-foreground">正在加载 MCP…</p>
              ) : current?.mcpError ? (
                <p role="status" className="px-3 py-2 text-[12px] text-muted-foreground">MCP 加载失败，可点击右上角刷新</p>
              ) : servers.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-muted-foreground">{search ? '没有匹配的 MCP' : '没有可用的 MCP'}</p>
              ) : servers.map((server) => {
                const reason = getMcpUnavailableReason(server)
                return (
                  <button
                    key={server.id}
                    type="button"
                    data-menu-item
                    disabled={Boolean(reason)}
                    title={reason ?? `在消息中指定使用 MCP ${server.id}`}
                    onClick={() => { setOpen(false); onSelectMcp(server.id, server.name || server.id) }}
                    className={itemClassName}
                  >
                    <Plug className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground">{server.name || server.id}</span>
                      <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{reason ?? server.id}</span>
                    </span>
                  </button>
                )
              })}
            </section>}
          </div>
          </>}

          {onPickDirectory && <div className="shrink-0 border-t border-border p-1.5 text-[12px]">
            <button type="button" data-menu-item disabled={directoryDisabled} onClick={() => { setOpen(false); void onPickDirectory() }} className={itemClassName}>
              <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span>选择本地文件夹…</span>
            </button>
            {onSaveProject && (
              <button type="button" data-menu-item disabled={directoryDisabled} onClick={() => { setOpen(false); onSaveProject() }} className={itemClassName}>
                <BookmarkPlus className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span>保存当前目录为项目</span>
              </button>
            )}
          </div>}
        </div>
      )}
    </div>
  )
}
