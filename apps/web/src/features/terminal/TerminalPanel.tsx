import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ClipboardPaste, Copy, Eraser, LoaderCircle, Maximize2, Minimize2, Plus, SquareTerminal, X } from 'lucide-react'
import { useTheme } from '../../models/theme/theme-store.js'
import { IconButton } from '../../ui/icon-button.js'
import type { TerminalSession } from './terminal-session.js'
import { closeTerminal, workspaceKey, type TerminalGroup, type TerminalTab, type TerminalTarget } from './workspace.js'

const DEFAULT_HEIGHT = 260
const MIN_HEIGHT = 144

/** 只在用户首次打开时加载模拟器。隐藏标签保留 DOM、滚动区与连接，移除标签才释放。 */
function TerminalSurface({ tab, active, register, report }: {
  tab: TerminalTab
  active: boolean
  register: (id: number, session?: TerminalSession) => void
  report: (id: number, message: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const session = useRef<TerminalSession | null>(null)
  const { resolvedTheme } = useTheme()
  useLayoutEffect(() => {
    let disposed = false
    void import('./terminal-session.js').then(({ mountTerminal }) => {
      if (disposed || !host.current) return
      const instance = mountTerminal(host.current, tab.target, message => report(tab.id, message))
      session.current = instance
      register(tab.id, instance)
      instance.focus()
    }).catch(() => { if (!disposed) report(tab.id, '无法加载终端，请刷新页面后重试') })
    return () => {
      disposed = true
      register(tab.id)
      session.current?.dispose()
      session.current = null
    }
  }, [tab, register, report])
  useLayoutEffect(() => { session.current?.theme(resolvedTheme === 'dark') }, [resolvedTheme])
  useLayoutEffect(() => { if (active) session.current?.focus() }, [active])
  return <div id={'terminal-surface-' + tab.id} role="tabpanel" aria-label={'终端 ' + tab.id}
    className={active ? 'h-full min-h-0 w-full' : 'hidden'} ref={host} />
}

/** 当前登录者的各工作目录独立保存活动标签；在工作台卸载或身份变化时统一回收。 */
export function useTerminalWorkspace(owner: string | undefined, target: TerminalTarget | null) {
  const [state, setState] = useState(() => ({ owner, groups: new Map<string, TerminalGroup>() }))
  if (state.owner !== owner) setState({ owner, groups: new Map() })
  const key = target ? workspaceKey(target) : null
  const group = key ? state.groups.get(key) : undefined
  const nextId = useRef(0)
  const update = useCallback((change: (current?: TerminalGroup) => TerminalGroup | undefined) => {
    if (!key) return
    setState(previous => {
      const groups = new Map(previous.groups)
      const next = change(groups.get(key))
      if (next) groups.set(key, next)
      else groups.delete(key)
      return { ...previous, groups }
    })
  }, [key])
  const add = useCallback(() => {
    if (!target) return
    const tab = { id: ++nextId.current, target }
    update(current => ({ tabs: [...(current?.tabs ?? []), tab], active: tab.id, open: true }))
  }, [target, update])
  const toggle = useCallback(() => {
    if (!group) add()
    else update(current => current && { ...current, open: !current.open })
  }, [group, add, update])
  useEffect(() => {
    if (!target) return
    const shortcut = (event: KeyboardEvent) => {
      if (event.code !== 'Backquote' || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
          document.querySelector('[role="dialog"][data-state="open"]')) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (event.shiftKey) add()
      else toggle()
    }
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  }, [target, toggle, add])
  return {
    open: !!group?.open,
    toggle: target ? toggle : undefined,
    panel: state.groups.size > 0 && <TerminalPanel group={group} groups={state.groups} add={add} toggle={toggle}
      activate={id => update(current => current && { ...current, active: id })}
      close={id => update(current => current && closeTerminal(current, id))} />,
  }
}

/** 面板最大化只覆盖会话内容，保留顶栏和侧栏导航；拖动上沿时限制为可用高度。 */
function TerminalPanel({ group, groups, add, toggle, activate, close }: {
  group?: TerminalGroup
  groups: ReadonlyMap<string, TerminalGroup>
  add: () => void
  toggle: () => void
  activate: (id: number) => void
  close: (id: number) => void
}) {
  const [height, setHeight] = useState(DEFAULT_HEIGHT)
  const [maximized, setMaximized] = useState(false)
  const [messages, setMessages] = useState<Record<number, string>>({})
  const sessions = useRef(new Map<number, TerminalSession>())
  const register = useCallback((id: number, session?: TerminalSession) => {
    if (session) sessions.current.set(id, session)
    else sessions.current.delete(id)
  }, [])
  const report = useCallback((id: number, message: string) => {
    setMessages(values => ({ ...values, [id]: message }))
  }, [])
  const active = group?.open ? group.active : undefined
  const current = () => active === undefined ? undefined : sessions.current.get(active)
  const message = active === undefined ? undefined : messages[active]
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [active])
  const requestClose = (id: number) => {
    if (!messages[id] && !window.confirm('关闭终端 ' + id + ' 将结束此 Shell，确定关闭？')) return
    setMessages(values => { const next = { ...values }; delete next[id]; return next })
    close(id)
  }
  return <section aria-label="工作区终端" onKeyDown={event => event.stopPropagation()}
    className={(!group?.open ? 'hidden' : 'flex') + ' flex-col min-h-0 shrink-0 bg-background border-t border-border ' +
      (maximized ? 'absolute inset-x-0 bottom-0 top-12 z-20' : 'relative')}
    style={maximized ? undefined : { height, maxHeight: 'max(144px, calc(100% - 250px))' }}>
    {!maximized && <div role="separator" aria-label="调整终端高度" aria-orientation="horizontal" tabIndex={0}
      aria-valuenow={height} aria-valuemin={MIN_HEIGHT}
      className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize touch-none hover:bg-primary/20 focus-visible:bg-primary/20"
      onDoubleClick={() => setHeight(DEFAULT_HEIGHT)}
      onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId) }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
        const box = event.currentTarget.parentElement!.getBoundingClientRect()
        setHeight(Math.max(MIN_HEIGHT, Math.round(box.bottom - event.clientY)))
      }}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        setHeight(Math.max(MIN_HEIGHT, event.currentTarget.parentElement!.offsetHeight + (event.key === 'ArrowUp' ? 24 : -24)))
      }} />}
    {group && <div className="flex h-10 shrink-0 items-center gap-0.5 border-b border-border/60 px-2 text-muted-foreground">
      <div role="tablist" aria-label="终端标签" className="flex min-w-0 flex-1 items-center overflow-x-auto">
        {group.tabs.map(({ id, target }) => <div key={id} className={'flex shrink-0 items-center rounded-md ' +
            (active === id ? 'bg-accent text-foreground' : 'hover:bg-accent/60')}>
          <button type="button" role="tab" aria-controls={'terminal-surface-' + id} aria-selected={active === id}
            ref={active === id ? selected : undefined} title={'Gateway 起始目录：' + target.path}
            className="flex h-7 items-center gap-1.5 pl-2 pr-1 text-xs" onClick={() => {
              if (id === active) current()?.focus()
              else activate(id)
            }}>
            {messages[id] === undefined ? <LoaderCircle className="size-3.5 animate-spin" /> : <SquareTerminal className="size-3.5" />}
            终端 {id}{messages[id] && <span className="max-w-24 truncate text-muted-foreground">{messages[id]}</span>}
          </button>
          <IconButton aria-label={'关闭终端 ' + id} size="icon-sm" className="size-6" onClick={() => requestClose(id)}><X /></IconButton>
        </div>)}
      </div>
      <IconButton size="icon-sm" aria-label="新建终端" tooltip="新建终端 (Ctrl+Shift+&#96;)" onClick={add}><Plus /></IconButton>
      <IconButton size="icon-sm" aria-label="复制选中内容" onClick={() => void current()?.copy()}><Copy /></IconButton>
      <IconButton size="icon-sm" aria-label="粘贴" disabled={message !== ''} onClick={() => void current()?.paste()}><ClipboardPaste /></IconButton>
      <IconButton size="icon-sm" aria-label="清屏" onClick={() => current()?.clear()}><Eraser /></IconButton>
      <IconButton size="icon-sm" aria-label={maximized ? '还原终端' : '最大化终端'} onClick={() => setMaximized(value => !value)}>
        {maximized ? <Minimize2 /> : <Maximize2 />}
      </IconButton>
      <IconButton size="icon-sm" aria-label="收起终端" onClick={toggle}><ChevronDown /></IconButton>
    </div>}
    <div className="min-h-0 flex-1 overflow-hidden px-2 py-1">
      {Array.from(groups.values()).flatMap(item => item.tabs.map(tab => <TerminalSurface key={tab.id}
        tab={tab} active={active === tab.id} register={register} report={report} />))}
    </div>
    {message && <div role="status" className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-1 text-xs text-muted-foreground">
      <span className="truncate" title={message}>{message}</span>
      <button type="button" className="shrink-0 text-primary hover:underline" onClick={add}>新建终端</button>
    </div>}
  </section>
}
