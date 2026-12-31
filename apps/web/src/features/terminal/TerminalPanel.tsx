import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ClipboardPaste, Copy, Eraser, LoaderCircle, Maximize2, Minimize2, Plus, SquareTerminal, X } from 'lucide-react'
import { useTheme } from '../../models/theme/theme-store.js'
import { IconButton } from '../../ui/icon-button.js'
import type { TerminalSession } from './terminal-session.js'
import { closeTerminal, workspaceKey, type TerminalGroup, type TerminalStatus, type TerminalTab, type TerminalTarget } from './workspace.js'

const DEFAULT_HEIGHT = 260
const MIN_HEIGHT = 144
const tabLabels: Record<TerminalStatus['phase'], string> = {
  connecting: '正在连接', ready: '', reconnecting: '正在重新连接', waiting: '未连接', ended: '已结束', unavailable: '不可用',
}

/** 只在用户首次打开时加载模拟器。隐藏标签保留 DOM、滚动区与连接，移除标签才释放。 */
function TerminalSurface({ tab, active, register, report, onAuthenticationRequired }: {
  tab: TerminalTab
  active: boolean
  register: (id: number, session?: TerminalSession) => void
  report: (id: number, status: TerminalStatus) => void
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const host = useRef<HTMLDivElement>(null)
  const session = useRef<TerminalSession | null>(null)
  const { resolvedTheme } = useTheme()
  useLayoutEffect(() => {
    let disposed = false
    void import('./terminal-session.js').then(({ mountTerminal }) => {
      if (disposed || !host.current) return
      const instance = mountTerminal(host.current, tab.target, status => report(tab.id, status), onAuthenticationRequired)
      session.current = instance
      register(tab.id, instance)
      instance.focus()
    }).catch(() => {
      if (!disposed) report(tab.id, { phase: 'unavailable', message: '无法加载终端，请刷新页面后重试' })
    })
    return () => {
      disposed = true
      register(tab.id)
      session.current?.dispose()
      session.current = null
    }
  }, [tab, register, report, onAuthenticationRequired])
  useLayoutEffect(() => { session.current?.theme(resolvedTheme === 'dark') }, [resolvedTheme])
  useLayoutEffect(() => { if (active) session.current?.focus() }, [active])
  return <div id={'terminal-surface-' + tab.id} role="tabpanel" aria-label={'终端 ' + tab.id}
    className={active ? 'h-full min-h-0 w-full' : 'hidden'} ref={host} />
}

/** 当前登录者的各工作目录独立保存标签；临时无法新建时仍显示原标签的重连状态。 */
export function useTerminalWorkspace(
  owner: string | undefined, target: TerminalTarget | null, canOpen: boolean,
  onAuthenticationRequired?: () => void | Promise<unknown>,
) {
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
    if (!target || !canOpen) return
    const tab = { id: ++nextId.current, target }
    update(current => ({ tabs: [...(current?.tabs ?? []), tab], active: tab.id, open: true }))
  }, [target, canOpen, update])
  const canToggle = Boolean(target && (group || canOpen))
  const toggle = useCallback(() => {
    if (!group) add()
    else update(current => current && { ...current, open: !current.open })
  }, [group, add, update])
  useEffect(() => {
    if (!canToggle) return
    const shortcut = (event: KeyboardEvent) => {
      if (event.code !== 'Backquote' || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
          (event.shiftKey && !canOpen) || document.querySelector('[role="dialog"][data-state="open"]')) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (event.shiftKey) add()
      else toggle()
    }
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  }, [canToggle, canOpen, toggle, add])
  return {
    open: !!group?.open,
    toggle: canToggle ? toggle : undefined,
    panel: state.groups.size > 0 && <TerminalPanel group={group} groups={state.groups} add={canOpen ? add : undefined} toggle={toggle}
      onAuthenticationRequired={onAuthenticationRequired}
      activate={id => update(current => current && { ...current, active: id })}
      close={id => update(current => current && closeTerminal(current, id))} />,
  }
}

/** 面板最大化只覆盖会话内容，保留顶栏和侧栏导航；拖动上沿时限制为可用高度。 */
function TerminalPanel({ group, groups, add, toggle, activate, close, onAuthenticationRequired }: {
  group?: TerminalGroup
  groups: ReadonlyMap<string, TerminalGroup>
  add?: () => void
  toggle: () => void
  activate: (id: number) => void
  close: (id: number) => void
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const [height, setHeight] = useState(DEFAULT_HEIGHT)
  const [maximized, setMaximized] = useState(false)
  const [statuses, setStatuses] = useState<Record<number, TerminalStatus>>({})
  const sessions = useRef(new Map<number, TerminalSession>())
  const register = useCallback((id: number, session?: TerminalSession) => {
    if (session) sessions.current.set(id, session)
    else sessions.current.delete(id)
  }, [])
  const report = useCallback((id: number, status: TerminalStatus) => {
    setStatuses(values => ({ ...values, [id]: status }))
  }, [])
  const active = group?.open ? group.active : undefined
  const current = () => active === undefined ? undefined : sessions.current.get(active)
  const status = active === undefined ? undefined : statuses[active]
  const message = status?.phase === 'ended'
    ? `${status.message}。重新连接会在当前标签打开新会话。`
    : status?.phase === 'reconnecting'
      ? status.message ? `${status.message}，正在重新连接` : tabLabels.reconnecting
      : status?.message ?? (status ? tabLabels[status.phase] : '')
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [active])
  const requestClose = (id: number) => {
    const phase = statuses[id]?.phase
    if (phase !== 'ended' && phase !== 'unavailable' &&
        !window.confirm(`关闭终端 ${id} 将结束仍在运行的 Shell，确定关闭？`)) return
    setStatuses(values => { const next = { ...values }; delete next[id]; return next })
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
        {group.tabs.map(({ id, target }) => {
          const phase = statuses[id]?.phase ?? 'connecting'
          const pending = phase === 'connecting' || phase === 'reconnecting'
          return <div key={id} className={'flex shrink-0 items-center rounded-md ' +
              (active === id ? 'bg-accent text-foreground' : 'hover:bg-accent/60')}>
            <button type="button" role="tab" aria-controls={'terminal-surface-' + id} aria-selected={active === id}
              ref={active === id ? selected : undefined} title={'Gateway 起始目录：' + target.path}
              className="flex h-7 items-center gap-1.5 pl-2 pr-1 text-xs" onClick={() => {
                if (id === active) current()?.focus()
                else activate(id)
              }}>
              {pending ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <SquareTerminal aria-hidden="true" className="size-3.5" />}
              终端 {id}{tabLabels[phase] && <span className="text-muted-foreground">{tabLabels[phase]}</span>}
            </button>
            <IconButton aria-label={'关闭终端 ' + id} size="icon-sm" className="size-6" onClick={() => requestClose(id)}><X className="size-3.5" /></IconButton>
          </div>
        })}
      </div>
      <IconButton size="icon-sm" aria-label="新建终端" tooltip="新建终端 (Ctrl+Shift+&#96;)" disabled={!add} onClick={add}><Plus className="size-4" /></IconButton>
      <IconButton size="icon-sm" aria-label="复制选中内容" onClick={() => void current()?.copy()}><Copy className="size-4" /></IconButton>
      <IconButton size="icon-sm" aria-label="粘贴" disabled={status?.phase !== 'ready'} onClick={() => void current()?.paste()}><ClipboardPaste className="size-4" /></IconButton>
      <IconButton size="icon-sm" aria-label="清屏" onClick={() => current()?.clear()}><Eraser className="size-4" /></IconButton>
      <IconButton size="icon-sm" aria-label={maximized ? '还原终端' : '最大化终端'} onClick={() => setMaximized(value => !value)}>
        {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
      </IconButton>
      <IconButton size="icon-sm" aria-label="收起终端" onClick={toggle}><ChevronDown className="size-4" /></IconButton>
    </div>}
    <div className="min-h-0 flex-1 overflow-hidden px-2 py-1">
      {Array.from(groups.values()).flatMap(item => item.tabs.map(tab => <TerminalSurface key={tab.id}
        tab={tab} active={active === tab.id} register={register} report={report} onAuthenticationRequired={onAuthenticationRequired} />))}
    </div>
    {(message || status?.outputGap) && <div className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-1 text-xs text-muted-foreground">
      <div role="status" className="min-w-0 flex-1 break-words">
        {message && <div>{message}</div>}
        {status?.outputGap && <div>部分离线输出已超出保留范围；全屏程序可能需要重绘。</div>}
      </div>
      {status?.canReconnect && <button type="button" className="shrink-0 text-primary hover:underline" onClick={() => current()?.reconnect()}>重新连接</button>}
    </div>}
  </section>
}
