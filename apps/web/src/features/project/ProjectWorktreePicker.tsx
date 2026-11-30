import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ProjectWorktrees, WorktreeRemovalPreview } from '@keiko/protocol/domain'
import type { ProjectWorktreePickerInput } from '../../models/workspace/worktree-picker.js'
import { Check, ChevronDown, FolderOpen, GitFork, Laptop, Loader2, Plus, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { gatewayClient } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'

const menuItemClass = 'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] leading-5 text-popover-foreground transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40'

/** 工作位置菜单统一提供本地、工作树切换与管理入口；选择仍由父级保存。 */
export function ProjectWorktreePicker({ project, selectedPath, disabled, onSelect }: ProjectWorktreePickerInput) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialog, setDialog] = useState<'create' | 'manage' | null>(null)
  const [listing, setListing] = useState<ProjectWorktrees | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [branch, setBranch] = useState('')
  const [startPoint, setStartPoint] = useState('HEAD')
  const [targetPath, setTargetPath] = useState('')
  const [preview, setPreview] = useState<WorktreeRemovalPreview | null>(null)
  const [confirmIgnored, setConfirmIgnored] = useState(false)
  const alive = useRef(true)
  const lock = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const isMenuOpen = menuOpen && (!disabled || busy) && dialog === null
  const active = isMenuOpen || dialog !== null
  const isLocal = !selectedPath || selectedPath === project.directory
  const withinDialog = Boolean(rootRef.current?.closest('[role="dialog"]'))
  const linkedWorktrees = listing?.worktrees.filter((item) => item.path !== project.directory) ?? []
  const selectedWorktree = linkedWorktrees.find((item) => item.path === selectedPath)
  const sourcePath = selectedWorktree?.path ?? project.directory

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => { if (disabled && !busy) setMenuOpen(false) }, [disabled, busy])
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setLoading(true); setListing(null); setError(null); setPreview(null)
    void gatewayClient.listProjectWorktrees(project.id, controller.signal).then((value) => {
      if (!controller.signal.aborted) setListing(value)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError((cause as Error).message)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [active, project.id])

  useEffect(() => {
    if (!isMenuOpen) return
    const closeOutside = (event: Event) => {
      const target = event.target as Node
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) setMenuOpen(false)
    }
    const selected = menuRef.current?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:not(:disabled)')
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    const initial = selected ?? first
    initial?.focus()
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [isMenuOpen])

  useLayoutEffect(() => {
    if (!isMenuOpen) return
    const position = () => {
      const trigger = triggerRef.current
      const menu = menuRef.current
      const root = rootRef.current
      if (!trigger || !menu || !root) return
      const anchor = trigger.getBoundingClientRect()
      const bounds = root.getBoundingClientRect()
      const margin = 8
      const gap = 6
      const viewportWidth = document.documentElement.clientWidth
      const width = Math.min(288, viewportWidth - margin * 2)
      const left = Math.max(margin, Math.min(anchor.left, viewportWidth - width - margin))
      const above = anchor.top - margin - gap
      const below = window.innerHeight - anchor.bottom - margin - gap
      const placeAbove = above >= Math.min(menu.scrollHeight, 384) || above >= below
      Object.assign(menu.style, {
        width: `${width}px`, left: `${withinDialog ? left - bounds.left : left}px`,
        top: placeAbove ? 'auto' : `${(withinDialog ? anchor.bottom - bounds.top : anchor.bottom) + gap}px`,
        bottom: placeAbove ? `${(withinDialog ? bounds.bottom : window.innerHeight) - anchor.top + gap}px` : 'auto',
        maxHeight: `${Math.max(0, Math.min(384, placeAbove ? above : below))}px`, visibility: 'visible',
      })
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [isMenuOpen, listing, loading, error, withinDialog])

  const refresh = async () => {
    const value = await gatewayClient.listProjectWorktrees(project.id)
    if (alive.current) setListing(value)
  }
  const act = async (operation: () => Promise<void>) => {
    if (lock.current || disabled) return
    lock.current = true; setBusy(true); setError(null)
    try { await operation() } catch (cause) {
      if (alive.current) {
        const message = (cause as Error).message
        setError(message); setPreview(null)
        toast.error(message)
      }
    } finally { lock.current = false; if (alive.current) setBusy(false) }
  }
  const select = async (path: string | null) => {
    await onSelect(path)
    if (alive.current) {
      setMenuOpen(false); setDialog(null)
      requestAnimationFrame(() => triggerRef.current?.focus())
    }
  }
  const openDialog = (view: 'create' | 'manage') => {
    setMenuOpen(false); setPreview(null); setError(null); setDialog(view)
  }

  /** 菜单使用方向键、Home/End 导航；Escape 恢复触发器焦点，Tab 沿页面继续移动。 */
  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation() }
      setMenuOpen(false); triggerRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    if (!items.length) return
    event.preventDefault()
    const index = items.findIndex((item) => item === document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : index < 0 ? event.key === 'ArrowUp' ? items.length - 1 : 0
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }

  return <>
    <div ref={rootRef} className="relative inline-flex shrink-0">
      <button ref={triggerRef} type="button" disabled={disabled || busy}
        aria-label="选择工作位置" aria-haspopup="menu" aria-expanded={isMenuOpen} aria-controls={isMenuOpen ? menuId : undefined}
        title={isLocal ? project.directory : selectedPath ?? undefined}
        onClick={() => setMenuOpen(!isMenuOpen)}
        onKeyDown={(event) => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setMenuOpen(true) } }}
        className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50 ${isMenuOpen ? 'bg-secondary text-foreground' : ''}`}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : isLocal ? <Laptop className="h-4 w-4" /> : selectedWorktree ? <GitFork className="h-4 w-4" /> : <FolderOpen className="h-4 w-4" />}
        <span>{isLocal ? '本地' : selectedWorktree ? '工作树' : '自定义目录'}</span><ChevronDown className="h-3 w-3 opacity-60" />
      </button>
      {isMenuOpen && createPortal(<div ref={menuRef} id={menuId} role="menu" aria-labelledby={`${menuId}-label`}
        style={{ visibility: 'hidden' }} onKeyDown={handleMenuKeyDown}
        className={`${withinDialog ? 'absolute' : 'fixed'} z-[60] overflow-y-auto overscroll-contain rounded-xl border border-input bg-popover p-1.5 text-popover-foreground shadow-lg`}>
        <div id={`${menuId}-label`} className="px-3 py-2 text-xs font-medium text-muted-foreground">工作位置</div>
        <button type="button" role="menuitemradio" tabIndex={-1} aria-checked={isLocal} disabled={busy}
          className={menuItemClass} onClick={() => void act(() => select(null))}>
          <Laptop className="h-4 w-4 shrink-0" /><span className="flex-1">本地</span>{isLocal && <Check className="h-4 w-4 shrink-0" />}
        </button>
        <button type="button" role="menuitem" tabIndex={-1} disabled={busy || loading || !listing?.supported}
          className={menuItemClass} onClick={() => openDialog('create')}>
          <Plus className="h-4 w-4 shrink-0" /><span>新建工作树</span>
        </button>
        {loading && <p role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />读取工作树…</p>}
        {(error || listing?.reason) && <p role={error ? 'alert' : undefined} className="px-3 py-2 text-xs text-muted-foreground break-words">{error ?? listing?.reason}</p>}
        {error && <button type="button" role="menuitem" tabIndex={-1} className={menuItemClass} disabled={busy} onClick={() => void act(refresh)}><RefreshCw className="h-4 w-4" />重新读取</button>}
        {linkedWorktrees.length > 0 && <div role="separator" className="my-1 h-px bg-border" />}
        {linkedWorktrees.map((item) => <button key={item.path} type="button" role="menuitemradio" tabIndex={-1}
          aria-checked={selectedPath === item.path} disabled={busy || !item.available || item.prunable}
          className={menuItemClass} title={item.path} onClick={() => void act(() => select(item.path))}>
          <GitFork className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1"><span className="block truncate">{item.branch ?? '分离 HEAD'}{item.locked && ' · 已锁定'}</span>
            <span className="block truncate text-[11px] text-muted-foreground">{(!item.available || item.prunable) && '不可用 · '}{item.path}</span></span>
          {selectedPath === item.path && <Check className="h-4 w-4 shrink-0" />}
        </button>)}
        <div role="separator" className="my-1 h-px bg-border" />
        <button type="button" role="menuitem" tabIndex={-1} disabled={busy || loading || !listing?.supported}
          className={menuItemClass} onClick={() => openDialog('manage')}>
          <Settings2 className="h-4 w-4 shrink-0" /><span>管理工作树</span>
        </button>
      </div>, withinDialog && rootRef.current ? rootRef.current : document.body)}
    </div>
    <Dialog open={dialog !== null} onOpenChange={(value) => { if (!busy && !value) setDialog(null) }}>
      <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-[640px] max-h-[85dvh] overflow-y-auto rounded-2xl"
        onCloseAutoFocus={(event) => { event.preventDefault(); triggerRef.current?.focus() }}>
        <DialogHeader>
          <DialogTitle>{dialog === 'create' ? '新建工作树' : '管理工作树'}</DialogTitle>
          <DialogDescription>{project.name} · {dialog === 'create' ? '从指定提交创建独立分支和工作目录。' : '查看工作位置，或预览并删除不再使用的工作树。'}</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive break-words">{error}</p>}
        {loading && <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />读取工作树…</div>}
        {listing && !listing.supported && <p className="text-sm text-muted-foreground">{listing.reason}</p>}
        {dialog === 'manage' && <>
          <div className="flex items-center justify-between gap-2">
            <Button variant="outline" size="sm" disabled={busy || disabled || loading || !listing?.supported} onClick={() => openDialog('create')}><Plus className="mr-1.5 h-3.5 w-3.5" />新建工作树</Button>
            <Button variant="ghost" size="sm" aria-label="刷新工作树" disabled={busy || disabled || loading} onClick={() => void act(refresh)}><RefreshCw className="h-4 w-4" /></Button>
          </div>
          <div className="space-y-2">
            {listing?.worktrees.map((item) => {
              const local = item.path === project.directory
              const selected = local ? isLocal : item.path === selectedPath
              return <div key={item.path} className={`flex items-center gap-3 rounded-xl border p-3 ${selected ? 'border-input bg-secondary/50' : ''}`}>
                {local ? <Laptop className="h-4 w-4 shrink-0 text-muted-foreground" /> : <GitFork className="h-4 w-4 shrink-0 text-muted-foreground" />}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium break-words">{local ? '本地' : item.branch ?? (item.detached ? `分离 HEAD ${item.head.slice(0, 8)}` : '未命名分支')}
                    {item.isMain && ' · 主工作树'}{item.locked && ' · 已锁定'}{(!item.available || item.prunable) && ' · 不可用'}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground break-all">{item.path}</div>
                </div>
                <Button variant="outline" size="sm" disabled={busy || disabled || !item.available || item.prunable} onClick={() => void act(() => select(local ? null : item.path))}>
                  {selected ? <><Check className="mr-1 h-3.5 w-3.5" />当前</> : '选择'}
                </Button>
                {!item.isMain && <Button variant="ghost" size="sm" aria-label={`预览删除 ${item.branch ?? item.path}`} disabled={busy || disabled}
                  onClick={() => void act(async () => {
                    const value = await gatewayClient.previewWorktreeRemoval(project.id, item.path)
                    if (alive.current) { setPreview(value); setConfirmIgnored(false) }
                  })}><Trash2 className="h-4 w-4 text-muted-foreground" /></Button>}
              </div>
            })}
          </div>
        </>}
        {dialog === 'create' && listing?.supported && <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault()
          void act(async () => {
            await gatewayClient.createProjectWorktree(project.id, { branch: branch.trim(), startPoint: startPoint.trim() || 'HEAD',
              ...(targetPath.trim() ? { targetPath: targetPath.trim() } : {}), ...(selectedWorktree ? { worktreePath: selectedWorktree.path } : {}) })
            if (alive.current) { setBranch(''); setTargetPath(''); setPreview(null); setDialog('manage') }
            await refresh()
          })
        }}>
          <label className="block space-y-1.5 text-xs font-medium"><span>新分支</span><Input aria-label="工作树新分支" autoFocus value={branch} onChange={(event) => setBranch(event.target.value)} placeholder="feature/my-task" disabled={busy || disabled} /></label>
          <label className="block space-y-1.5 text-xs font-medium"><span>基准提交</span><Input aria-label="工作树基准提交" value={startPoint} onChange={(event) => setStartPoint(event.target.value)} disabled={busy || disabled} /></label>
          <label className="block space-y-1.5 text-xs font-medium"><span>目标目录<span className="ml-1.5 font-normal text-muted-foreground">可选</span></span><Input aria-label="工作树目标目录" value={targetPath} onChange={(event) => setTargetPath(event.target.value)} placeholder={listing.suggestedPath} disabled={busy || disabled} /></label>
          <p className="rounded-lg bg-secondary/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground break-all">基准仓库：{sourcePath}<br />留空目标目录时自动生成独立路径，创建后可在列表中选择。</p>
          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={busy} onClick={() => setDialog(null)}>取消</Button>
            <Button type="submit" disabled={busy || disabled || !branch.trim()}>{busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}创建工作树</Button>
          </div>
        </form>}
        {dialog === 'manage' && preview && <div className="space-y-3 rounded-xl border border-destructive/30 p-4 text-sm">
          <div className="font-medium">删除预览</div>
          <p className="break-all">{preview.worktree.path}</p>
          {preview.blockers.map((blocker) => <p key={blocker} className="text-destructive">{blocker}</p>)}
          {preview.sessions.map((session) => <p key={session.sessionId} className="text-xs text-muted-foreground">引用会话：{session.title ?? session.sessionId}</p>)}
          {preview.ignoredCount > 0 && <>
            <p>包含 {preview.ignoredCount} 项忽略的本地文件或目录：</p>
            <div className="max-h-32 overflow-y-auto text-xs">{preview.ignoredPaths.map((path) => <div key={path} className="break-all">{path}</div>)}</div>
            <label className="flex items-start gap-2"><input type="checkbox" checked={confirmIgnored} disabled={busy} onChange={(event) => setConfirmIgnored(event.target.checked)} />同时删除这些忽略文件</label>
          </>}
          <p className="text-xs text-muted-foreground">删除工作树目录，保留 Git 分支；本地状态变化后需要重新预览。</p>
          <div className="flex gap-2"><Button variant="destructive" size="sm" disabled={busy || disabled || preview.blockers.length > 0 || preview.ignoredCount > 0 && !confirmIgnored}
            onClick={() => void act(async () => {
              await gatewayClient.removeProjectWorktree(project.id, { path: preview.worktree.path, revision: preview.revision, confirmIgnoredFiles: confirmIgnored })
              if (alive.current) setPreview(null)
              await refresh()
            })}>确认删除工作树</Button><Button variant="ghost" size="sm" disabled={busy} onClick={() => setPreview(null)}>取消</Button></div>
        </div>}
      </DialogContent>
    </Dialog>
  </>
}
