import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { ClipboardPaste, Globe, Maximize2, Minimize2, PanelRight, Plus, X } from 'lucide-react'
import { BROWSER_INPUT_TEXT_MAX_BYTES, type BrowserControlAction, type BrowserEnvironmentIssue, type BrowserPageDialogView, type BrowserStateView } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Textarea } from '../../ui/textarea.js'
import { browserPagePoint, useBrowserCanvas } from './useBrowserCanvas.js'
import { useManagedBrowser } from './useManagedBrowser.js'

/** 工作台中共享浏览器的三种摆放位置。 */
export type BrowserPlacement = 'floating' | 'sidebar' | 'expanded'

const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', other: '其他平台' }
const processLabels: Record<BrowserStateView['status'], string> = {
  unavailable: '环境不可用', stopped: '未启动', starting: '正在启动', running: '运行中', stopping: '正在关闭', error: '浏览器进程异常',
}
const issueLabels: Record<BrowserEnvironmentIssue, string> = {
  'unsupported-platform': '当前宿主平台无法运行托管浏览器。',
  'platform-unverified': '当前宿主组合待实机验证。',
  'browser-not-found': 'Gateway 主机上未找到 Chrome。',
  'executable-invalid': '请检查 Gateway 的 browser.executablePath。',
  'browser-incompatible': 'Chrome 版本、签名或安装布局未通过校验。',
  'interactive-session-required': '请从 Gateway 机器上当前登录用户的图形会话启动 Keiko。',
  'display-unavailable': 'Gateway 主机的图形显示不可用。',
  'virtual-display-missing': 'Gateway 主机缺少虚拟显示服务。',
  'sandbox-unavailable': 'Chrome 沙箱未通过校验。',
}

function modifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}

/** 工作台只渲染一个受管网页视图。切换位置时由宿主移动整个面板。 */
export function ManagedBrowserPanel({ placement, canOperate, onPlacement, onClose }: {
  placement: BrowserPlacement
  canOperate: boolean
  onPlacement: (placement: BrowserPlacement) => void
  onClose: () => void
}) {
  const { canvas, painted, onFrame, setPage } = useBrowserCanvas()
  const browser = useManagedBrowser(canOperate, onFrame)
  const { state, writer, connected, busy, error } = browser
  const page = state?.page
  const tab = page?.tabs.find(item => item.id === page.activeTabId)
  const dialog = page?.dialog
  const [address, setAddress] = useState('')
  const [showPaste, setShowPaste] = useState(false)
  const [paste, setPaste] = useState('')
  const keyboard = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const motion = useRef<{ action: BrowserControlAction; epoch: number }>(undefined)
  const animation = useRef<number>(undefined)
  const primary = useRef<{ pointerId: number; button: 'left' | 'right' | 'middle'; clicks: number }>(undefined)
  const lastClick = useRef<{ time: number; x: number; y: number; button: number; clicks: number }>(undefined)
  const canSend = writer && connected && Boolean(page?.epoch)
  const canPoint = canSend && !dialog && painted !== undefined && painted.pageEpoch === page?.epoch

  useLayoutEffect(() => { setPage(connected && state?.status === 'running' ? page?.epoch : undefined) }, [connected, page?.epoch, setPage, state?.status])
  useEffect(() => setAddress(tab?.url === 'about:blank' ? '' : tab?.url ?? ''), [tab?.id, tab?.url])
  useEffect(() => () => {
    if (animation.current !== undefined) cancelAnimationFrame(animation.current)
  }, [])
  useEffect(() => {
    primary.current = undefined
    motion.current = undefined
    lastClick.current = undefined
    composing.current = false
    if (!canPoint) keyboard.current?.blur()
  }, [canPoint, page?.epoch])

  const send = (action: BrowserControlAction, epoch?: number) => {
    if (!canSend) return false
    return browser.send(action, epoch)
  }
  const insertText = (text: string) => {
    if (!text) return false
    if (new TextEncoder().encode(text).length > BROWSER_INPUT_TEXT_MAX_BYTES || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      browser.setError('请使用 8 KiB 以内的纯文本。')
      return false
    }
    return send({ kind: 'text', text })
  }

  const wheel = useRef<(event: WheelEvent) => void>(undefined)
  wheel.current = event => {
    const node = canvas.current
    if (!canPoint || !painted || !node) return
    const point = browserPagePoint(node.getBoundingClientRect(), painted, event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? painted.height : 1
    const limit = (value: number) => Math.max(-10_000, Math.min(10_000, value))
    send({ kind: 'wheel', ...point, deltaX: limit(event.deltaX * scale), deltaY: limit(event.deltaY * scale), modifiers: modifiers(event) }, painted.pageEpoch)
  }
  useEffect(() => {
    const element = canvas.current
    const handler = (event: WheelEvent) => wheel.current?.(event)
    element?.addEventListener('wheel', handler, { passive: false })
    return () => element?.removeEventListener('wheel', handler)
  }, [canvas])

  const pointer = (event: PointerEvent<HTMLCanvasElement>, phase: 'down' | 'up' | 'move') => {
    if (!canPoint || !painted || !event.isPrimary) return
    const point = browserPagePoint(event.currentTarget.getBoundingClientRect(), painted, event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    const base = { kind: 'pointer' as const, ...point, modifiers: modifiers(event), buttons: event.buttons & 7 }
    if (phase === 'move') {
      motion.current = { action: { ...base, phase }, epoch: painted.pageEpoch }
      animation.current ??= requestAnimationFrame(() => {
        animation.current = undefined
        const pending = motion.current
        motion.current = undefined
        if (pending) browser.send(pending.action, pending.epoch)
      })
      return
    }
    motion.current = undefined
    if (phase === 'down') {
      if (primary.current) return
      const button = event.button === 0 ? 'left' : event.button === 1 ? 'middle' : event.button === 2 ? 'right' : undefined
      if (!button) return
      const last = lastClick.current
      const clicks = last && event.timeStamp - last.time < 420 && last.button === event.button &&
        Math.hypot(last.x - event.clientX, last.y - event.clientY) < 5 ? last.clicks % 3 + 1 : 1
      if (!send({ ...base, phase, button, clickCount: clicks }, painted.pageEpoch)) return
      primary.current = { pointerId: event.pointerId, button, clicks }
      lastClick.current = { time: event.timeStamp, x: event.clientX, y: event.clientY, button: event.button, clicks }
      event.currentTarget.setPointerCapture(event.pointerId)
      if (keyboard.current) {
        keyboard.current.style.left = `${point.x / painted.width * 100}%`
        keyboard.current.style.top = `${point.y / painted.height * 100}%`
        keyboard.current.focus({ preventScroll: true })
      }
      return
    }
    const pressed = primary.current
    if (pressed?.pointerId !== event.pointerId) return
    primary.current = undefined
    const mask = pressed.button === 'left' ? 1 : pressed.button === 'right' ? 2 : 4
    send({ ...base, phase, button: pressed.button, clickCount: pressed.clicks, buttons: base.buttons & ~mask }, painted.pageEpoch)
  }

  const key = (event: KeyboardEvent<HTMLTextAreaElement>, phase: 'down' | 'up') => {
    if (!canPoint || !painted || composing.current || event.nativeEvent.isComposing || ['Process', 'Dead'].includes(event.key) || event.keyCode === 229) return
    const modifierBits = modifiers(event)
    if ((event.metaKey || event.ctrlKey) && event.code === 'KeyV') return
    if (event.shiftKey && event.key === 'Escape') { event.currentTarget.blur(); return }
    event.preventDefault()
    event.stopPropagation()
    const text = phase === 'down' && !(modifierBits & 7) && Array.from(event.key).length === 1 ? event.key : undefined
    send({ kind: 'key', phase, key: event.key, code: event.code, keyCode: event.keyCode, modifiers: modifierBits,
      ...(phase === 'down' ? { repeat: event.repeat, text } : {}),
    }, painted.pageEpoch)
  }

  const navigate = () => {
    const url = address.trim()
    if (!/^https?:\/\//i.test(url)) return browser.setError('请输入以 http:// 或 https:// 开头的网址。')
    try {
      const target = new URL(url)
      if (target.username || target.password || new TextEncoder().encode(target.href).length > 4096) throw new Error()
      send({ kind: 'navigate', url: target.href })
    } catch { browser.setError('网址无效。') }
  }

  return <section aria-label="托管浏览器" className="flex h-full min-h-0 w-full flex-col bg-card text-card-foreground">
    <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-border px-2">
      <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="shrink-0 text-sm font-medium">托管浏览器</span>
      <span className="flex-1 truncate text-xs text-muted-foreground" role="status">{state ? processLabels[state.status] : '连接状态'}</span>
      {placement !== 'sidebar' && <IconButton aria-label="移至右侧栏" tooltip="移至右侧栏" size="icon-sm" onClick={() => onPlacement('sidebar')}><PanelRight className="size-4" /></IconButton>}
      {placement !== 'floating' && <IconButton aria-label="缩至浮窗" tooltip="缩至浮窗" size="icon-sm" onClick={() => onPlacement('floating')}><Minimize2 className="size-4" /></IconButton>}
      {placement !== 'expanded' && <IconButton aria-label="放大托管浏览器" tooltip="放大" size="icon-sm" onClick={() => onPlacement('expanded')}><Maximize2 className="size-4" /></IconButton>}
      <IconButton aria-label="关闭浏览器面板" tooltip="关闭面板" size="icon-sm" onClick={onClose}><X className="size-4" /></IconButton>
    </div>
    {error && <div role="alert" className="flex shrink-0 items-center gap-2 border-b px-2 py-1 text-xs text-destructive">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      {(!state || state.status === 'running' && !connected) && <Button variant="outline" size="sm" onClick={browser.reconnect}>重新连接</Button>}
    </div>}
    {state?.status === 'running' ? <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b px-2 py-1.5">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {state.viewerCount} 路画面 · {writer ? '你正在接管' : state.owner.kind === 'user' ? `${state.owner.label} 正在接管` : '无人接管'}
        </span>
        {writer ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void browser.release()}>释放控制</Button> : canOperate &&
          <Button size="sm" disabled={!connected || busy} onClick={() => {
            const force = state.owner.kind === 'user'
            if (!force || window.confirm(`接管后将断开「${state.owner.kind === 'user' ? state.owner.label : ''}」的控制连接。确定接管？`)) void browser.takeOver(force)
          }}>{state.owner.kind === 'user' ? '抢占控制' : '接管'}</Button>}
        {canOperate && <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
          if (window.confirm('关闭 Gateway 上的共享浏览器？所有观看和控制连接将断开。')) void browser.stop()
        }}>关闭实例</Button>}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto" aria-label="网页标签">
          {page?.tabs.map(item => <Button key={item.id} size="sm" variant={item.id === page.activeTabId ? 'secondary' : 'ghost'}
            className="max-w-40 shrink-0" disabled={!canSend || Boolean(dialog)} aria-current={item.id === page.activeTabId || undefined}
            title={item.title || item.url} onClick={() => send({ kind: 'activate-tab', tabId: item.id })}>
            <span className="truncate">{item.title || (item.url === 'about:blank' ? '空白页' : item.url)}</span>
          </Button>)}
        </div>
        <IconButton aria-label="新建网页标签" tooltip="新建网页标签" size="icon-sm" disabled={!canSend || Boolean(dialog)}
          onClick={() => send({ kind: 'new-tab' })}><Plus className="size-4" /></IconButton>
      </div>
      <form className="flex shrink-0 items-center gap-1 border-b px-2 py-1" onSubmit={event => { event.preventDefault(); navigate() }}>
        <Input aria-label="网页地址" placeholder="https://…" className="h-7 min-w-0 flex-1 text-xs" value={address}
          readOnly={!canSend || Boolean(dialog)} onChange={event => setAddress(event.target.value)} spellCheck={false} />
        {writer && <>
          <Button size="sm" type="submit" variant="secondary" disabled={!canSend || !tab || Boolean(dialog)}>转到</Button>
          <IconButton type="button" aria-label="输入或粘贴纯文本" tooltip="输入或粘贴纯文本" size="icon-sm"
            disabled={!canPoint} onClick={() => setShowPaste(value => !value)}><ClipboardPaste className="size-4" /></IconButton>
        </>}
      </form>
      {showPaste && canPoint && <form className="flex shrink-0 items-end gap-2 border-b p-2" onSubmit={event => {
        event.preventDefault()
        if (insertText(paste)) { setPaste(''); setShowPaste(false); keyboard.current?.focus({ preventScroll: true }) }
      }}>
        <Textarea value={paste} onChange={event => setPaste(event.target.value)} aria-label="待发送的纯文本" rows={2} className="min-h-10 flex-1 text-xs" />
        <Button type="submit" size="sm" disabled={!paste}>发送</Button>
      </form>}
    </> : <div className="flex-1 overflow-y-auto p-4 text-sm" aria-live="polite">
      {!state ? <p className="text-muted-foreground">正在读取 Gateway 上的浏览器状态…</p> : <>
        <p className="mb-1 font-medium">{state.environment ? `${platformNames[state.environment.platform]} · ${state.environment.arch}${state.environment.osVersion ? ` · ${state.environment.osVersion}` : ''}` : processLabels[state.status]}</p>
        <p className="mb-3 text-xs text-muted-foreground">检测结果来自运行 Keiko Gateway 的机器。</p>
        {state.status === 'unavailable' && !state.environment && <p className="mb-2">托管浏览器已关闭。可检查 Gateway 的 browser.enabled 设置。</p>}
        {state.environment?.browser && <p className="mb-2 text-muted-foreground">Chrome {state.environment.browser.version}</p>}
        {state.environment?.issues.map(issue => <p key={issue} className="mb-2">{issueLabels[issue]}</p>)}
        {state.environment?.platform === 'darwin' && state.environment.issues.includes('browser-not-found') &&
          <p className="mb-3 text-xs">在 Gateway 所在的 Mac 上打开 <a className="text-primary underline" href="https://www.google.com/chrome/" target="_blank" rel="noreferrer">Chrome 官方下载页</a>，将 Chrome 拖入「应用程序」，然后重新检测。</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy || ['starting', 'stopping'].includes(state.status)} onClick={() => void browser.detect()}>重新检测</Button>
          {canOperate && ['stopped', 'error'].includes(state.status) && <Button size="sm" disabled={busy} onClick={() => void browser.open()}>打开托管浏览器</Button>}
          {canOperate && state.status === 'error' && <Button variant="outline" size="sm" disabled={busy} onClick={() => void browser.stop()}>重试回收</Button>}
        </div>
        {!canOperate && state.status === 'stopped' && <p className="mt-3 text-xs text-muted-foreground">等待有操作权限的用户启动浏览器。</p>}
      </>}
    </div>}
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/50 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring"
      hidden={state?.status !== 'running'} style={state?.status === 'running' ? undefined : { display: 'none' }}>
      <div className="relative flex max-h-full max-w-full items-center justify-center">
        <canvas ref={canvas} aria-label="共享网页画面" className="block max-h-[var(--browser-viewport-height,60dvh)] max-w-full object-contain touch-none"
          style={{ visibility: painted && !dialog ? 'visible' : 'hidden' }}
          onPointerDown={event => pointer(event, 'down')} onPointerUp={event => pointer(event, 'up')}
          onPointerCancel={event => pointer(event, 'up')} onLostPointerCapture={event => pointer(event, 'up')}
          onPointerMove={event => pointer(event, 'move')} onContextMenu={event => { if (canPoint) event.preventDefault() }} />
        <textarea ref={keyboard} aria-label="浏览器网页键盘输入" tabIndex={canPoint ? 0 : -1} disabled={!canPoint}
          className="pointer-events-none absolute left-0 top-0 size-4 resize-none overflow-hidden opacity-0"
          onKeyDown={event => key(event, 'down')} onKeyUp={event => key(event, 'up')}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={event => {
            if (composing.current && canPoint) insertText(event.data)
            composing.current = false
            event.currentTarget.value = ''
          }} onBlur={() => { composing.current = false; if (keyboard.current) keyboard.current.value = '' }}
          onPaste={event => { event.preventDefault(); if (canPoint) insertText(event.clipboardData.getData('text/plain')) }} />
      </div>
      {dialog && page ? <PageDialog key={page.epoch} dialog={dialog} canRespond={canSend} respond={(accept, promptText) => send({ kind: 'dialog', accept, promptText })} /> :
        !painted && <p className="absolute p-3 text-center text-xs text-muted-foreground" role="status">
          {!connected ? '正在连接画面…' : !tab ? '请选择或新建网页标签。' : '正在等待网页画面…'}
        </p>}
    </div>
  </section>
}

function PageDialog({ dialog, canRespond, respond }: {
  dialog: BrowserPageDialogView; canRespond: boolean; respond: (accept: boolean, promptText?: string) => void
}) {
  const [text, setText] = useState(dialog.defaultPrompt ?? '')
  return <form className="absolute inset-x-3 top-1/2 mx-auto max-w-md -translate-y-1/2 space-y-2 rounded-xl border bg-card p-3 shadow-md"
    onSubmit={event => { event.preventDefault(); respond(true, dialog.type === 'prompt' ? text : undefined) }} aria-label="网页对话框">
    <p className="whitespace-pre-wrap break-words text-sm">{dialog.message || '网页请求确认'}</p>
    {dialog.type === 'prompt' && <Input aria-label="网页对话框文本" readOnly={!canRespond} value={text} maxLength={2000} onChange={event => setText(event.target.value)} />}
    <div className="flex justify-end gap-2">
      {dialog.type !== 'alert' && <Button type="button" size="sm" variant="outline" disabled={!canRespond} onClick={() => respond(false)}>取消</Button>}
      <Button size="sm" type="submit" disabled={!canRespond}>确定</Button>
    </div>
  </form>
}
