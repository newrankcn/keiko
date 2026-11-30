import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Ellipsis, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { ResolvedSidebarProjectAction } from '@keiko/protocol/extension'
import { IconButton } from '../../ui/icon-button.js'

/** 项目行的编辑与删除入口；菜单保持在抽屉焦点范围内，操作不触发新建会话。 */
export function ProjectActionsMenu({ project, onEdit, onDelete, actions = [] }: {
  project: import('@keiko/protocol/domain').Project
  actions?: readonly ResolvedSidebarProjectAction[]
  onEdit: () => void
  onDelete: () => void
}) {
  const projectName = project.name
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const initialFocus = useRef<'first' | 'last'>('first')
  const menuId = useId()
  const portalContainer = triggerRef.current?.closest<HTMLElement>('[role="dialog"]') ?? document.body

  const close = (restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: Event) => {
      const target = event.target as Node
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) close()
    }
    // 先于抽屉的 Escape 监听处理菜单关闭，避免同一次按键关闭整个抽屉。
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    const item = initialFocus.current === 'last' ? items?.[items.length - 1] : items?.[0]
    item?.focus()
    window.addEventListener('keydown', closeOnEscape, true)
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('focusin', closeOutside)
    return () => {
      window.removeEventListener('keydown', closeOnEscape, true)
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('focusin', closeOutside)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const position = () => {
      const trigger = triggerRef.current
      const menu = menuRef.current
      if (!trigger || !menu) return
      const anchor = trigger.getBoundingClientRect()
      const bounds = portalContainer === document.body ? null : portalContainer.getBoundingClientRect()
      const margin = 8
      const gap = 4
      const width = Math.min(176, document.documentElement.clientWidth - margin * 2)
      const left = Math.max(margin, Math.min(anchor.right - width, document.documentElement.clientWidth - width - margin))
      const below = window.innerHeight - anchor.bottom - margin - gap
      const above = anchor.top - margin - gap
      const placeAbove = below < menu.scrollHeight && above > below
      const maxHeight = Math.max(0, placeAbove ? above : below)
      const top = placeAbove ? anchor.top - gap - Math.min(menu.scrollHeight, maxHeight) : anchor.bottom + gap
      Object.assign(menu.style, {
        position: bounds ? 'absolute' : 'fixed',
        width: `${width}px`, left: `${left - (bounds?.left ?? 0)}px`,
        top: `${top - (bounds?.top ?? 0)}px`, maxHeight: `${maxHeight}px`, visibility: 'visible',
      })
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open, portalContainer])

  /** 方向键移动选项，Escape 返回按钮；Tab 关闭菜单并继续页面焦点顺序。 */
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation() }
      close(true)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    const index = items.findIndex((item) => item === document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }

  const itemClassName = 'flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:outline-none'

  return <>
    <IconButton ref={triggerRef} type="button" aria-label={`项目操作 ${projectName}`} tooltip="更多项目操作"
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      size="icon-sm"
      className={`h-5 w-5 text-muted-foreground hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 ${open ? 'opacity-100 bg-accent' : 'opacity-0'}`}
      onClick={(event) => { event.stopPropagation(); initialFocus.current = 'first'; setOpen(!open) }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        event.stopPropagation()
        initialFocus.current = event.key === 'ArrowUp' ? 'last' : 'first'
        setOpen(true)
      }}>
      <Ellipsis className="h-3.5 w-3.5" />
    </IconButton>
    {open && createPortal(<div ref={menuRef} id={menuId} role="menu" aria-label={`${projectName} 的项目操作`}
      style={{ visibility: 'hidden' }} onKeyDown={handleKeyDown} onClick={(event) => event.stopPropagation()}
      className="fixed z-[60] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
      <button type="button" role="menuitem" tabIndex={-1} className={itemClassName}
        onClick={() => { close(true); onEdit() }}><Pencil className="h-3.5 w-3.5" />编辑</button>
      <button type="button" role="menuitem" tabIndex={-1} className={`${itemClassName} text-destructive`}
        onClick={() => { close(true); onDelete() }}><Trash2 className="h-3.5 w-3.5" />删除</button>
      {actions.map((action) => <button key={JSON.stringify([action.extensionId, action.contributionId])} type="button" role="menuitem"
        tabIndex={-1} className={itemClassName} onClick={() => {
          close(true)
          void action.run().catch(() => toast.error('项目操作失败'))
        }}>{action.title}</button>)}
    </div>, portalContainer)}
  </>
}
