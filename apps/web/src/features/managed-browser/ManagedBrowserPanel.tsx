import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ClipboardPaste, Ellipsis, Globe, Link, Plus, Power } from 'lucide-react'
import { BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserPageDialogView } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Textarea } from '../../ui/textarea.js'
import { BrowserAddressPopover } from './BrowserAddressPopover.js'
import { BrowserEnvironmentDetails, browserProcessLabels } from './BrowserDiagnostics.js'
import { BrowserTabStrip } from './BrowserTabStrip.js'
import { isCurrentBrowserAddressTarget } from './browser-address.js'
import type { BrowserAddressTarget } from './browser-address.js'
import { browserPagePoint, useBrowserCanvas } from './useBrowserCanvas.js'
import { useBrowserTabShowFullUrl } from './useBrowserTabUrlPreference.js'
import { useManagedBrowser } from './useManagedBrowser.js'

function modifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}

/** 右栏浏览器标签，画面与网页操作共享当前 Gateway 的页面状态。 */
export function ManagedBrowserPanel({ canOperate }: { canOperate: boolean }) {
  const showFullTabUrl = useBrowserTabShowFullUrl()
  const { canvas, painted, onFrame, setPage } = useBrowserCanvas()
  const browser = useManagedBrowser(canOperate, onFrame)
  const { state, writer, connected, busy, error } = browser
  const running = state?.status === 'running'
  const page = state?.page
  const tab = page?.tabs.find(item => item.id === page.activeTabId)
  const dialog = page?.dialog
  const [menuOpen, setMenuOpen] = useState(false)
  const [popover, setPopover] = useState<{ kind: 'address'; target: BrowserAddressTarget } | { kind: 'paste' }>()
  const [paste, setPaste] = useState('')
  const moreButton = useRef<HTMLButtonElement>(null)
  const focusPopover = useRef(false)
  const keyboard = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const motion = useRef<{ action: BrowserControlAction; epoch: number }>(undefined)
  const animation = useRef<number>(undefined)
  const primary = useRef<{ pointerId: number; button: 'left' | 'right' | 'middle'; clicks: number }>(undefined)
  const lastClick = useRef<{ time: number; x: number; y: number; button: number; clicks: number }>(undefined)
  const canSend = writer && connected && Boolean(page?.epoch)
  const canNavigate = canSend && !dialog
  const canPoint = canNavigate && painted !== undefined && painted.pageEpoch === page?.epoch
  const addressTarget = popover?.kind === 'address' ? popover.target : undefined
  const showAddress = isCurrentBrowserAddressTarget(addressTarget, page)
  const showPaste = popover?.kind === 'paste' && canPoint

  useLayoutEffect(() => { setPage(connected && running ? page?.epoch : undefined) }, [connected, page?.epoch, running, setPage])
  useLayoutEffect(() => {
    if (!running) setMenuOpen(false)
    if (popover && (!running || !showAddress && !showPaste)) setPopover(undefined)
  }, [popover, running, showAddress, showPaste])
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

  const navigate = (url: string) => {
    if (!canNavigate || !isCurrentBrowserAddressTarget(addressTarget, page)) return false
    if (!send({ kind: 'navigate', url }, addressTarget.pageEpoch)) return false
    setPopover(undefined)
    return true
  }

  const restoreMenuFocus = () => {
    if (document.activeElement === document.body) moreButton.current?.focus({ preventScroll: true })
  }
  const reconnect = (!state || state.status === 'running' && !connected) && error
    ? <Button variant="outline" size="sm" onClick={browser.reconnect}>重新连接</Button> : null
  let controlLabel = state?.owner.kind === 'user' ? `${state.owner.label} 正在操作` : '仅观看'
  if (writer) {
    controlLabel = connected ? '你正在操作' : error ? '控制连接未建立' : '正在连接控制…'
  }

  return <section aria-label="浏览器" className="flex h-full min-h-0 w-full flex-col bg-card text-card-foreground">
    {running ? (
      <div className="relative z-10 flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
        <BrowserTabStrip page={state.page} canSwitchTab={canNavigate} showFullUrl={showFullTabUrl}
          suppressPreview={menuOpen || showAddress || showPaste} onSwitchTab={tabId => send({ kind: 'activate-tab', tabId })} />
        <IconButton aria-label="新建网页标签" type="button" size="icon-sm" tooltipSide="bottom" disabled={!canNavigate}
          onClick={() => send({ kind: 'new-tab' })}><Plus className="size-4" /></IconButton>
        <span role="status" title={controlLabel} className="max-w-28 truncate px-0.5 text-xs text-muted-foreground">
          {controlLabel}
        </span>
        {writer ? (
          <Button type="button" variant="outline" size="sm" className="shrink-0 px-2" disabled={busy}
            onClick={() => void browser.release()}>释放控制</Button>
        ) : canOperate && (
          <Button type="button" size="sm" className="shrink-0 px-2" disabled={!connected || busy} onClick={() => {
            const owner = state.owner
            if (owner.kind === 'idle') void browser.takeOver(false)
            else if (window.confirm(`确定接管？这会断开「${owner.label}」的控制连接。`)) void browser.takeOver(true)
          }}>接管</Button>
        )}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <IconButton ref={moreButton} aria-label="浏览器更多操作" tooltip="更多" type="button" size="icon-sm" tooltipSide="bottom">
              <Ellipsis className="size-4" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={event => {
            if (focusPopover.current) {
              event.preventDefault()
              focusPopover.current = false
            }
          }}>
            <DropdownMenuItem disabled={!tab} onSelect={() => {
              if (!tab) return
              focusPopover.current = true
              setPopover({ kind: 'address', target: { tabId: tab.id, pageEpoch: state.page.epoch } })
            }}><Link className="size-4" aria-hidden="true" />网页地址…</DropdownMenuItem>
            {writer && <DropdownMenuItem disabled={!canPoint} onSelect={() => {
              focusPopover.current = true
              setPaste('')
              setPopover({ kind: 'paste' })
            }}><ClipboardPaste className="size-4" aria-hidden="true" />发送纯文本…</DropdownMenuItem>}
            {canOperate && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-destructive" disabled={busy} onSelect={() => {
                if (window.confirm('确定停止 Gateway 上的共享浏览器？所有观看和控制连接将断开。')) void browser.stop()
              }}><Power className="size-4" aria-hidden="true" />停止共享浏览器</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
        {showAddress && tab && <BrowserAddressPopover key={String(canNavigate)} url={tab.url} editable={canNavigate}
          onNavigate={navigate} onClose={() => setPopover(undefined)} onRestoreFocus={restoreMenuFocus} />}
        {showPaste && <form className="absolute inset-x-2 top-full z-20 ml-auto mt-1 max-w-96 space-y-2 rounded-xl border border-border bg-popover p-3 shadow-[var(--shadow-keiko-float)]"
          aria-label="发送纯文本" onKeyDown={event => {
            if (event.key === 'Escape') { event.stopPropagation(); setPopover(undefined); moreButton.current?.focus() }
          }} onSubmit={event => {
            event.preventDefault()
            if (insertText(paste)) { setPopover(undefined); keyboard.current?.focus({ preventScroll: true }) }
          }}>
          <Textarea autoFocus value={paste} onChange={event => setPaste(event.target.value)} aria-label="待发送的纯文本" rows={2} className="min-h-10 text-xs" />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => { setPopover(undefined); moreButton.current?.focus() }}>取消</Button>
            <Button type="submit" size="sm" disabled={!paste}>发送</Button>
          </div>
        </form>}
      </div>
    ) : <div className="flex flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-5 text-center text-sm" aria-live="polite">
      <Globe className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p className="font-medium">{state?.status === 'unavailable' && !state.environment ? '浏览器已停用'
        : state ? browserProcessLabels[state.status] : error ? '无法读取浏览器状态' : '正在读取浏览器状态…'}</p>
      {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {state?.status === 'stopped' && <div className="space-y-1 text-xs text-muted-foreground">
        <p>浏览器运行在 Gateway 主机，授权用户共享网页和登录状态。</p>
        {!canOperate && <p>请等待有操作权限的用户启动浏览器。</p>}
      </div>}
      {state && (state.status === 'unavailable' || state.status === 'error') && <div className="text-xs text-muted-foreground">
        <BrowserEnvironmentDetails state={state} />
      </div>}
      <div className="flex flex-wrap justify-center gap-2">
        {reconnect}
        {state && ['stopped', 'unavailable', 'error'].includes(state.status) && <Button type="button" variant="outline" size="sm"
          disabled={busy || state.status === 'unavailable' && !state.environment} onClick={() => void browser.detect()}>重新检测</Button>}
        {canOperate && (state?.status === 'stopped' || state?.status === 'error') && <Button type="button" size="sm" disabled={busy}
          onClick={() => void browser.startAndTakeOver()}>{state.status === 'error' ? '重试启动' : '启动并接管'}</Button>}
        {canOperate && state?.status === 'error' && <Button type="button" variant="outline" size="sm" disabled={busy}
          onClick={() => void browser.stop()}>重试回收</Button>}
      </div>
    </div>}
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/50 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring"
      hidden={!running} style={{ containerType: 'size', display: running ? undefined : 'none' }}>
      <div className="relative shrink-0" style={painted ? {
        width: `min(100cqw, ${100 * painted.width / painted.height}cqh)`,
        aspectRatio: `${painted.width} / ${painted.height}`,
      } : undefined}>
        <canvas ref={canvas} aria-label="共享网页画面" className="absolute inset-0 size-full touch-none"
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
      {error && <div role="alert" className="absolute inset-x-2 top-2 flex items-center gap-2 rounded-lg border border-border bg-popover p-2 text-xs text-destructive">
        <span className="min-w-0 flex-1 break-words">{error}</span>{reconnect}
      </div>}
      {dialog && page ? <PageDialog key={page.epoch} dialog={dialog} canRespond={canSend} respond={(accept, promptText) => send({ kind: 'dialog', accept, promptText })} /> :
        !painted && (connected || !error) && <p className="absolute p-3 text-center text-xs text-muted-foreground" role="status">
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
