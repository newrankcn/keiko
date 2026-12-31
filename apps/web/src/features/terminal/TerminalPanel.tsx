import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { ClipboardPaste, Copy, Eraser, LoaderCircle, Plus, SquareTerminal, X } from 'lucide-react'
import { useTheme } from '../../models/theme/theme-store.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import type { TerminalSession } from './terminal-session.js'
import { closeTerminal, workspaceKey, type TerminalGroup, type TerminalStatus, type TerminalTab, type TerminalTarget } from './workspace.js'

const tabLabels: Record<TerminalStatus['phase'], string> = {
  connecting: '正在连接', ready: '', reconnecting: '正在重新连接', waiting: '未连接', ended: '已结束', unavailable: '不可用',
}

/** 只在新建标签后加载模拟器。隐藏标签保留 DOM、滚动区与连接，移除标签才释放。 */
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
  return <div id={'terminal-surface-' + tab.id} role="tabpanel" aria-label={'终端 ' + tab.id} hidden={!active}
    className={active ? 'h-full min-h-0 w-full' : 'hidden'} ref={host} />
}

interface TerminalWorkspaceOptions {
  owner?: string
  target: TerminalTarget | null
  canCreate: boolean
  panelOpen: boolean
  onPanelOpenChange: (open: boolean) => void
  onAuthenticationRequired?: () => void | Promise<unknown>
}

/** 当前登录者的各工作目录独立保存标签，面板显隐由工作台控制。菜单与快捷键仍可直接创建终端。 */
export function useTerminalWorkspace({ owner, target, canCreate, panelOpen, onPanelOpenChange, onAuthenticationRequired }: TerminalWorkspaceOptions) {
  const [state, setState] = useState(() => ({ owner, groups: new Map<string, TerminalGroup>() }))
  if (state.owner !== owner) setState({ owner, groups: new Map() })
  const key = owner && target ? workspaceKey(target) : null
  const group = key ? state.groups.get(key) : undefined
  const panelAvailable = key !== null
  const canAdd = panelAvailable && canCreate
  const canToggleTerminal = Boolean(group) || canAdd
  const visible = panelOpen && panelAvailable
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
    if (!target || !canAdd) return
    const tab = { id: ++nextId.current, target }
    update(current => ({ tabs: [...(current?.tabs ?? []), tab], active: tab.id }))
    onPanelOpenChange(true)
  }, [target, canAdd, update, onPanelOpenChange])
  const toggle = useCallback(() => {
    if (!group) add()
    else onPanelOpenChange(!visible)
  }, [group, add, onPanelOpenChange, visible])
  useEffect(() => {
    if (!canToggleTerminal) return
    const shortcut = (event: KeyboardEvent) => {
      if (event.code !== 'Backquote' || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
          (event.shiftKey && !canAdd) || document.querySelector('[role="dialog"][data-state="open"]')) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (event.shiftKey) add()
      else toggle()
    }
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  }, [canToggleTerminal, canAdd, toggle, add])
  return {
    panelAvailable,
    visible,
    terminalOpen: visible && Boolean(group),
    toggle: canToggleTerminal ? toggle : undefined,
    renderContent: (layoutActions: ReactNode) => (state.groups.size > 0 || visible) &&
      <TerminalPanel group={group} groups={state.groups} visible={visible} add={canAdd ? add : undefined} layoutActions={layoutActions}
        onAuthenticationRequired={onAuthenticationRequired}
        activate={id => update(current => current && { ...current, active: id })}
        close={id => update(current => current && closeTerminal(current, id))} />,
  }
}

/** 右侧会话列表切换左侧终端；隐藏面板或切换会话都不卸载已打开的模拟器。 */
export function TerminalPanel({ group, groups, visible, add, layoutActions, activate, close, onAuthenticationRequired }: {
  group?: TerminalGroup
  groups: ReadonlyMap<string, TerminalGroup>
  visible: boolean
  add?: () => void
  layoutActions: ReactNode
  activate: (id: number) => void
  close: (id: number) => void
  onAuthenticationRequired?: () => void | Promise<unknown>
}) {
  const [statuses, setStatuses] = useState<Record<number, TerminalStatus>>({})
  const sessions = useRef(new Map<number, TerminalSession>())
  const register = useCallback((id: number, session?: TerminalSession) => {
    if (session) sessions.current.set(id, session)
    else sessions.current.delete(id)
  }, [])
  const report = useCallback((id: number, status: TerminalStatus) => {
    setStatuses(values => ({ ...values, [id]: status }))
  }, [])
  const active = visible ? group?.active : undefined
  const current = () => active === undefined ? undefined : sessions.current.get(active)
  const status = active === undefined ? undefined : statuses[active]
  const message = status?.phase === 'ended'
    ? `${status.message}。重新连接会在当前标签打开新会话。`
    : status?.phase === 'reconnecting'
      ? status.message ? `${status.message}，正在重新连接` : tabLabels.reconnecting
      : status?.message ?? (status ? tabLabels[status.phase] : '')
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [active])
  // 方向键只移动列表焦点，回车或空格才切换并将焦点交给终端。
  const moveTabFocus = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!group || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const count = group.tabs.length
    const next = event.key === 'ArrowDown' ? (index + 1) % count
      : event.key === 'ArrowUp' ? (index + count - 1) % count
      : event.key === 'Home' ? 0
      : event.key === 'End' ? count - 1 : null
    if (next === null) return
    event.preventDefault()
    event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }
  const requestClose = (id: number) => {
    const phase = statuses[id]?.phase
    if (phase !== 'ended' && phase !== 'unavailable' &&
        !window.confirm(`关闭终端 ${id} 将结束仍在运行的 Shell，确定关闭？`)) return
    setStatuses(values => { const next = { ...values }; delete next[id]; return next })
    close(id)
  }
  return <div className="flex min-h-0 flex-1 flex-col" onKeyDown={event => event.stopPropagation()}>
    <div className="flex h-10 shrink-0 items-center gap-0.5 border-b border-border/60 px-2 text-muted-foreground">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 px-2 text-xs font-medium text-foreground">
        <SquareTerminal aria-hidden="true" className="size-3.5 shrink-0" /><span className="truncate">终端</span>
      </div>
      {group && <>
        <IconButton size="icon-sm" aria-label="新建终端" tooltip="新建终端 (Ctrl+Shift+&#96;)" disabled={!add} onClick={add}><Plus className="size-4" /></IconButton>
        <IconButton size="icon-sm" aria-label="复制选中内容" onClick={() => void current()?.copy()}><Copy className="size-4" /></IconButton>
        <IconButton size="icon-sm" aria-label="粘贴" disabled={status?.phase !== 'ready'} onClick={() => void current()?.paste()}><ClipboardPaste className="size-4" /></IconButton>
        <IconButton size="icon-sm" aria-label="清屏" onClick={() => current()?.clear()}><Eraser className="size-4" /></IconButton>
      </>}
      {layoutActions}
    </div>
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-hidden px-2 py-1">
          {!group && <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <p>{add ? '终端在 Gateway 主机上运行。' : '当前无法新建终端。'}</p>
            <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={!add} onClick={add}>
              <Plus aria-hidden="true" className="size-3.5" />新建终端
            </Button>
          </div>}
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
      </div>
      {group && <div role="tablist" aria-label="终端会话" aria-orientation="vertical"
        className="flex w-[clamp(6.5rem,26%,11rem)] max-w-[40%] shrink-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto border-l border-border/60 px-1 py-1">
        {group.tabs.map(({ id, target }, index) => {
          const phase = statuses[id]?.phase ?? 'connecting'
          const pending = phase === 'connecting' || phase === 'reconnecting'
          const isActive = active === id
          const label = `终端 ${id}`
          const stateLabel = tabLabels[phase]
          return <div key={id} className={'flex shrink-0 items-center rounded-md border-l-2 ' +
            (isActive ? 'border-primary bg-accent text-foreground' : 'border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground')}>
            <button type="button" role="tab" aria-controls={'terminal-surface-' + id} aria-selected={isActive} tabIndex={isActive ? 0 : -1}
              ref={isActive ? selected : undefined} title={`${label}${stateLabel ? ' · ' + stateLabel : ''}\nGateway 起始目录：${target.path}`}
              className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm pl-1.5 pr-1 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
              onKeyDown={event => moveTabFocus(event, index)} onClick={() => {
                if (isActive) current()?.focus()
                else activate(id)
              }}>
              {pending ? <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" /> : <SquareTerminal aria-hidden="true" className="size-3.5 shrink-0" />}
              <span className="truncate">{label}{stateLabel && <span className="ml-1 text-muted-foreground">{stateLabel}</span>}</span>
            </button>
            <IconButton type="button" aria-label={'关闭' + label} size="icon-sm" className="mr-0.5 size-6 text-muted-foreground hover:text-foreground"
              onClick={() => requestClose(id)}><X aria-hidden="true" className="size-3.5" /></IconButton>
          </div>
        })}
      </div>}
    </div>
  </div>
}
