import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ClipboardPaste, Ellipsis, Globe, Maximize2, Minimize2, Plus, Power } from 'lucide-react'
import { BROWSER_INPUT_TEXT_MAX_BYTES } from '@keiko/protocol/gateway'
import type { BrowserControlAction, BrowserPageDialogView } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Textarea } from '../../ui/textarea.js'
import { BrowserAddressBar } from './BrowserAddressBar.js'
import type { BrowserAddressBarHandle } from './BrowserAddressBar.js'
import { BrowserEnvironmentDetails, browserProcessLabels } from './BrowserDiagnostics.js'
import { BrowserInstallCard } from './BrowserInstallCard.js'
import { BrowserSelector } from './BrowserSelector.js'
import { BrowserVideoStats } from './BrowserVideoStats.js'
import { BrowserTabStrip } from './BrowserTabStrip.js'
import { BROWSER_ZOOM_LEVELS, resolveBrowserShortcut, stepBrowserZoom } from './browser-address.js'
import type { BrowserZoomMode } from './browser-address.js'
import {
  browserKeyModifiers, createPointerMoveThrottler, createWheelCoalescer,
  isMacBrowserClient, resolveRemoteKeyboardAction, scaleWheelDelta,
} from './browser-input.js'
import {
  browserPagePoint, measureInitialBrowserViewport, resolveAdaptiveBrowserViewport,
} from './useBrowserCanvas.js'
import { useBrowserTabShowFullUrl } from './useBrowserTabUrlPreference.js'
import { useManagedBrowser } from './useManagedBrowser.js'

/** 托管浏览器面板，支持标签管理、常驻地址栏、自适应视口、前端缩放与大视图切换。 */
export function ManagedBrowserPanel({ canOperate, expanded = false, onToggleExpanded }: {
  canOperate: boolean
  expanded?: boolean
  onToggleExpanded?: () => void
}) {
  const showFullTabUrl = useBrowserTabShowFullUrl()
  const browser = useManagedBrowser(canOperate)
  const { state, writer, connected, busy, error, cursor, canvas, painted } = browser
  const running = state?.status === 'running'
  const captureUnsupported = state?.environment?.issues.includes('video-capture-unavailable')
  const installing = Boolean(state && ['downloading', 'verifying', 'extracting'].includes(state.install.status))
  const page = state?.page
  const tab = page?.tabs.find(item => item.id === page.activeTabId)
  const dialog = page?.dialog
  const [menuOpen, setMenuOpen] = useState(false)
  const [showPaste, setShowPaste] = useState(false)
  const [paste, setPaste] = useState('')
  const [zoom, setZoom] = useState<BrowserZoomMode>('fit')
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const panelRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const lastResizeRef = useRef<{ width: number; height: number; pageEpoch: number } | undefined>(undefined)
  const canvasRectRef = useRef<DOMRect | null>(null)
  const addressBar = useRef<BrowserAddressBarHandle>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const focusPopover = useRef(false)
  const keyboard = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const compositionEndedAt = useRef(-Infinity)
  const clientIsMac = useRef<boolean | undefined>(undefined)
  clientIsMac.current ??= isMacBrowserClient()
  const sendRef = useRef<(action: BrowserControlAction, epoch?: number) => boolean>(() => false)
  const wheelCoalescer = useRef<ReturnType<typeof createWheelCoalescer>>(undefined)
  wheelCoalescer.current ??= createWheelCoalescer(item => {
    sendRef.current({
      kind: 'wheel', x: item.x, y: item.y, deltaX: item.deltaX, deltaY: item.deltaY, modifiers: item.modifiers,
    }, item.pageEpoch)
  })
  const pointerMoveThrottler = useRef<ReturnType<typeof createPointerMoveThrottler>>(undefined)
  pointerMoveThrottler.current ??= createPointerMoveThrottler(item => {
    sendRef.current(item.action, item.pageEpoch)
  })
  const primary = useRef<{ pointerId: number; button: 'left' | 'right' | 'middle'; clicks: number }>(undefined)
  const lastClick = useRef<{ time: number; x: number; y: number; button: number; clicks: number }>(undefined)
  const canSend = writer && connected && Boolean(page?.epoch)
  const displaySize = browser.videoSize ?? painted ?? page?.viewport ?? undefined
  const canNavigate = canSend && !dialog
  const canPoint = canNavigate && painted !== undefined && painted.pageEpoch === page?.epoch
  const pasteOpen = showPaste && canPoint

  useLayoutEffect(() => {
    if (!running) setMenuOpen(false)
    if (showPaste && (!running || !canPoint)) setShowPaste(false)
  }, [canPoint, running, showPaste])
  useEffect(() => () => {
    wheelCoalescer.current?.cancel()
    pointerMoveThrottler.current?.cancel()
  }, [])
  useEffect(() => {
    primary.current = undefined
    wheelCoalescer.current?.cancel()
    pointerMoveThrottler.current?.cancel()
    lastClick.current = undefined
    composing.current = false
    if (!canPoint) keyboard.current?.blur()
  }, [canPoint, page?.epoch])

  // 监测舞台尺寸用于前端缩放步进与操作者自适应远端分辨率，同时作废画布坐标缓存。
  useEffect(() => {
    canvasRectRef.current = null
    const node = stageRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const invalidateRect = () => { canvasRectRef.current = null }
    const update = () => {
      canvasRectRef.current = null
      const rect = node.getBoundingClientRect()
      setStageSize(current =>
        Math.abs(current.width - rect.width) < 1 && Math.abs(current.height - rect.height) < 1
          ? current
          : { width: rect.width, height: rect.height },
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    if (canvas.current) observer.observe(canvas.current)
    node.addEventListener('scroll', invalidateRect, { passive: true })
    window.addEventListener('resize', invalidateRect, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', invalidateRect)
      window.removeEventListener('resize', invalidateRect)
    }
  }, [canvas, running, expanded, zoom, displaySize])

  // 仅接管操作者在「适应」缩放模式下防抖同步远端视口，避免多观看者互相争抢或手动缩放时改动远端尺寸。
  useEffect(() => {
    if (!running || !canNavigate || zoom !== 'fit') {
      lastResizeRef.current = undefined
      return
    }
    const currentViewport = page?.viewport
    const currentEpoch = page?.epoch
    if (!currentViewport || !currentEpoch) return
    const target = resolveAdaptiveBrowserViewport(stageSize, currentViewport)
    if (!target) {
      lastResizeRef.current = undefined
      return
    }
    const previous = lastResizeRef.current
    if (previous && previous.pageEpoch === currentEpoch && previous.width === target.width && previous.height === target.height) {
      return
    }
    const timer = setTimeout(() => {
      if (sendRef.current({ kind: 'resize', width: target.width, height: target.height }, currentEpoch)) {
        lastResizeRef.current = { width: target.width, height: target.height, pageEpoch: currentEpoch }
      }
    }, 250)
    return () => clearTimeout(timer)
  }, [canNavigate, page?.epoch, page?.viewport, running, stageSize, zoom])

  const getCanvasRect = useCallback((node: HTMLCanvasElement): DOMRect => {
    const cached = canvasRectRef.current
    if (cached && cached.width > 0 && cached.height > 0) return cached
    const fresh = node.getBoundingClientRect()
    if (fresh.width > 0 && fresh.height > 0) canvasRectRef.current = fresh
    return fresh
  }, [])

  const send = useCallback((action: BrowserControlAction, epoch?: number) => {
    if (!canSend) return false
    return browser.send(action, epoch)
  }, [browser, canSend])
  sendRef.current = send

  const insertText = (text: string) => {
    if (!text) return false
    if (new TextEncoder().encode(text).length > BROWSER_INPUT_TEXT_MAX_BYTES || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      browser.setError('请使用 8 KiB 以内的纯文本。')
      return false
    }
    return send({ kind: 'text', text })
  }

  const fitScale = displaySize && stageSize.width > 0 && stageSize.height > 0
    ? Math.min(stageSize.width / displaySize.width, stageSize.height / displaySize.height)
    : undefined
  const effectiveScale = zoom === 'fit' ? (fitScale ?? 1) : zoom
  const canZoomIn = Boolean(displaySize) && effectiveScale < BROWSER_ZOOM_LEVELS[BROWSER_ZOOM_LEVELS.length - 1]! - 0.01
  const canZoomOut = Boolean(displaySize) && effectiveScale > BROWSER_ZOOM_LEVELS[0]! + 0.01
  const handleZoomIn = () => { if (canZoomIn) setZoom(current => stepBrowserZoom(current, 'in', fitScale)) }
  const handleZoomOut = () => { if (canZoomOut) setZoom(current => stepBrowserZoom(current, 'out', fitScale)) }
  const handleZoomReset = () => setZoom('fit')

  const wheel = useRef<(event: WheelEvent) => void>(undefined)
  wheel.current = event => {
    const node = canvas.current
    if (!canPoint || !painted || !node) return
    const point = browserPagePoint(getCanvasRect(node), painted, event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    wheelCoalescer.current?.push({
      ...point,
      deltaX: scaleWheelDelta(event.deltaX, event.deltaMode, painted.height),
      deltaY: scaleWheelDelta(event.deltaY, event.deltaMode, painted.height),
      modifiers: browserKeyModifiers(event),
      pageEpoch: painted.pageEpoch,
    })
  }
  useEffect(() => {
    const element = canvas.current
    const handler = (event: WheelEvent) => wheel.current?.(event)
    element?.addEventListener('wheel', handler, { passive: false })
    return () => element?.removeEventListener('wheel', handler)
  }, [canvas])

  const pointer = (event: PointerEvent<HTMLCanvasElement>, phase: 'down' | 'up' | 'move') => {
    if (!canPoint || !painted || !event.isPrimary) return
    const point = browserPagePoint(getCanvasRect(event.currentTarget), painted, event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    const base = { kind: 'pointer' as const, ...point, modifiers: browserKeyModifiers(event), buttons: event.buttons & 7 }
    if (phase === 'move') {
      pointerMoveThrottler.current?.push({ action: { ...base, phase }, pageEpoch: painted.pageEpoch })
      return
    }
    if (phase === 'down') {
      pointerMoveThrottler.current?.cancel()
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
    pointerMoveThrottler.current?.flush()
    const mask = pressed.button === 'left' ? 1 : pressed.button === 'right' ? 2 : 4
    send({ ...base, phase, button: pressed.button, clickCount: pressed.clicks, buttons: base.buttons & ~mask }, painted.pageEpoch)
  }

  const key = (event: KeyboardEvent<HTMLTextAreaElement>, phase: 'down' | 'up') => {
    if (!canPoint || !painted) return
    const resolved = resolveRemoteKeyboardAction({
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      repeat: event.repeat,
      isComposing: event.nativeEvent.isComposing,
    }, {
      phase,
      composing: composing.current,
      clientIsMac: Boolean(clientIsMac.current),
      remotePlatform: state?.environment?.platform,
      sinceCompositionEndMs: performance.now() - compositionEndedAt.current,
    })
    if (resolved.kind === 'ignore') return
    if (resolved.kind === 'blur') { event.currentTarget.blur(); return }
    event.preventDefault()
    event.stopPropagation()
    if (resolved.kind === 'copy') {
      send({ kind: 'copy' }, painted.pageEpoch)
      return
    }
    send(resolved.action, painted.pageEpoch)
  }

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target
    const isForeignInput = (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target !== keyboard.current
    if (event.key === 'Escape' && expanded && onToggleExpanded && !pasteOpen && !dialog && target !== keyboard.current && !isForeignInput) {
      event.preventDefault()
      onToggleExpanded()
      return
    }
    if (!running || isForeignInput) return
    const shortcut = resolveBrowserShortcut(event)
    if (!shortcut) return
    switch (shortcut) {
      case 'focus-address':
        event.preventDefault()
        event.stopPropagation()
        addressBar.current?.focus()
        return
      case 'toggle-expand':
        if (!onToggleExpanded) return
        event.preventDefault()
        event.stopPropagation()
        onToggleExpanded()
        return
      case 'zoom-in':
        event.preventDefault()
        event.stopPropagation()
        handleZoomIn()
        return
      case 'zoom-out':
        event.preventDefault()
        event.stopPropagation()
        handleZoomOut()
        return
      case 'zoom-reset':
        event.preventDefault()
        event.stopPropagation()
        handleZoomReset()
        return
      case 'back':
        if (!canNavigate || !page?.canGoBack) return
        event.preventDefault()
        event.stopPropagation()
        send({ kind: 'go-back' })
        return
      case 'forward':
        if (!canNavigate || !page?.canGoForward) return
        event.preventDefault()
        event.stopPropagation()
        send({ kind: 'go-forward' })
        return
      case 'reload':
        if (!canNavigate || !tab) return
        event.preventDefault()
        event.stopPropagation()
        send({ kind: 'reload' })
        return
      case 'new-tab':
        if (!canNavigate) return
        event.preventDefault()
        event.stopPropagation()
        send({ kind: 'new-tab' })
        return
      case 'close-tab':
        if (!canNavigate || !tab) return
        event.preventDefault()
        event.stopPropagation()
        send({ kind: 'close-tab', tabId: tab.id })
        return
    }
  }

  const navigate = (url: string) => {
    if (!canNavigate || !tab) return false
    return send({ kind: 'navigate', url })
  }

  const reconnect = browser.canReconnect && error
    ? <Button variant="outline" size="sm" onClick={browser.reconnect}>重新连接</Button> : null
  let controlLabel = state?.owner.kind === 'user' ? `${state.owner.label} 正在操作` : '仅观看'
  let compactControlLabel = state?.owner.kind === 'user' ? state.owner.label : '仅观看'
  if (writer) {
    controlLabel = connected ? '你正在操作' : error ? '控制连接未建立' : '正在连接控制…'
    compactControlLabel = connected ? '操作中' : error ? '未连接' : '连接中…'
  }

  return (
    <section
      ref={panelRef}
      aria-label="浏览器"
      onKeyDownCapture={handlePanelKeyDown}
      className="flex h-full min-h-0 w-full flex-col bg-card text-card-foreground"
    >
      {running ? (
        <div className="relative z-10 shrink-0">
          <div className="relative z-20 flex h-9 items-center gap-1 border-b border-border/60 bg-muted/30 px-2">
            <BrowserTabStrip
              page={state.page}
              loading={Boolean(page?.loading)}
              canSwitchTab={canNavigate}
              showFullUrl={showFullTabUrl}
              suppressPreview={menuOpen || pasteOpen}
              onSwitchTab={tabId => send({ kind: 'activate-tab', tabId })}
              onCloseTab={tabId => send({ kind: 'close-tab', tabId })}
            />
            <IconButton
              aria-label="新建网页标签"
              tooltip="新建网页标签 (Alt+T)"
              type="button"
              size="icon-sm"
              tooltipSide="bottom"
              disabled={!canNavigate}
              onClick={() => send({ kind: 'new-tab' })}
            >
              <Plus className="size-4" />
            </IconButton>
            <div className="flex shrink-0 items-center gap-1 border-l border-border/60 pl-1.5">
              <BrowserVideoStats peer={browser.peer} />
              <span
                role="status"
                title={controlLabel}
                className="max-w-20 truncate text-[11px] text-muted-foreground"
              >
                {compactControlLabel}
              </span>
              {writer ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs"
                  disabled={busy}
                  onClick={() => void browser.release()}
                >
                  释放控制
                </Button>
              ) : canOperate && (
                <Button
                  type="button"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs"
                  disabled={!connected || busy}
                  onClick={() => {
                    const owner = state.owner
                    if (owner.kind === 'idle') void browser.takeOver(false)
                    else if (window.confirm(`确定接管？这会断开「${owner.label}」的控制连接。`)) void browser.takeOver(true)
                  }}
                >
                  接管
                </Button>
              )}
              {onToggleExpanded && (
                <IconButton
                  aria-label={expanded ? '返回侧栏' : '展开大视图'}
                  tooltip={expanded ? '返回侧栏 (Alt+F)' : '展开大视图 (Alt+F)'}
                  tooltipSide="bottom"
                  type="button"
                  size="icon-sm"
                  onClick={onToggleExpanded}
                >
                  {expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                </IconButton>
              )}
              {(writer || canOperate) && (
                <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    <Button
                      ref={moreButton}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="浏览器更多操作"
                      title="更多"
                      className="shrink-0 rounded-full"
                    >
                      <Ellipsis className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onCloseAutoFocus={event => {
                    if (focusPopover.current) {
                      event.preventDefault()
                      focusPopover.current = false
                    }
                  }}>
                    {writer && (
                      <DropdownMenuItem disabled={!canPoint} onSelect={() => {
                        focusPopover.current = true
                        setPaste('')
                        setShowPaste(true)
                      }}>
                        <ClipboardPaste className="size-4" aria-hidden="true" />发送纯文本…
                      </DropdownMenuItem>
                    )}
                    {canOperate && <>
                      {writer && <DropdownMenuSeparator />}
                      <DropdownMenuItem className="text-destructive" disabled={busy} onSelect={() => {
                        if (window.confirm('确定停止 Gateway 上的共享浏览器？所有观看和控制连接将断开。')) void browser.stop()
                      }}>
                        <Power className="size-4" aria-hidden="true" />
                        停止共享浏览器
                      </DropdownMenuItem>
                    </>}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            {pasteOpen && (
              <form
                className="absolute inset-x-2 top-full z-30 ml-auto mt-1 max-w-96 space-y-2 rounded-xl border border-border bg-popover p-3 shadow-[var(--shadow-keiko-float)]"
                aria-label="发送纯文本"
                onKeyDown={event => {
                  if (event.key === 'Escape') { event.stopPropagation(); setShowPaste(false); moreButton.current?.focus() }
                }}
                onSubmit={event => {
                  event.preventDefault()
                  if (insertText(paste)) { setShowPaste(false); keyboard.current?.focus({ preventScroll: true }) }
                }}
              >
                <Textarea autoFocus value={paste} onChange={event => setPaste(event.target.value)} aria-label="待发送的纯文本" rows={2} className="min-h-10 text-xs" />
                <div className="flex justify-end gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => { setShowPaste(false); moreButton.current?.focus() }}>取消</Button>
                  <Button type="submit" size="sm" disabled={!paste}>发送</Button>
                </div>
              </form>
            )}
          </div>
          <BrowserAddressBar
            ref={addressBar}
            tabId={tab?.id ?? null}
            url={tab?.url ?? ''}
            loading={Boolean(page?.loading)}
            canGoBack={Boolean(page?.canGoBack)}
            canGoForward={Boolean(page?.canGoForward)}
            canNavigate={canNavigate}
            zoom={zoom}
            canZoomIn={canZoomIn}
            canZoomOut={canZoomOut}
            onBack={() => { send({ kind: 'go-back' }) }}
            onForward={() => { send({ kind: 'go-forward' }) }}
            onReload={() => { send({ kind: 'reload' }) }}
            onStopLoading={() => { send({ kind: 'stop-loading' }) }}
            onNavigate={navigate}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onZoomReset={handleZoomReset}
            onAfterNavigate={() => keyboard.current?.focus({ preventScroll: true })}
          />
        </div>
      ) : (
        <div className="relative flex flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-5 text-center text-sm" aria-live="polite">
          {expanded && onToggleExpanded && (
            <div className="absolute right-3 top-3">
              <Button type="button" variant="outline" size="sm" onClick={onToggleExpanded}>
                <Minimize2 className="mr-1.5 size-3.5" aria-hidden="true" />返回侧栏
              </Button>
            </div>
          )}
          <Globe className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <p className="font-medium">{state?.status === 'unavailable' && !state.environment ? '浏览器已停用'
            : state ? browserProcessLabels[state.status] : error ? '无法读取浏览器状态' : '正在读取浏览器状态…'}</p>
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
          {state?.environment && !captureUnsupported && state.environment.browsers.length > 0 && (
            <BrowserSelector
              state={state}
              canOperate={canOperate}
              busy={busy}
              compact
              onSelect={input => void browser.select(input)}
            />
          )}
          {state?.environment && state.install.supported && !captureUnsupported && (
            installing || state.install.status === 'failed' || !state.environment?.browsers.length
          ) && (
            <BrowserInstallCard
              state={state}
              canOperate={canOperate}
              busy={busy}
              compact
              onInstall={input => void browser.install(input)}
              onCancelInstall={() => void browser.cancelInstall()}
            />
          )}
          {state?.status === 'stopped' && !state.environment?.browsers.length && !installing && <div className="space-y-1 text-xs text-muted-foreground">
            <p>浏览器运行在 Gateway 主机，授权用户共享网页和登录状态。</p>
            {!canOperate && <p>请等待有操作权限的用户启动浏览器。</p>}
          </div>}
          {state && (state.status === 'unavailable' || state.status === 'error') && <div className="w-full max-w-md text-xs text-muted-foreground">
            <BrowserEnvironmentDetails state={state} />
          </div>}
          <div className="flex flex-wrap justify-center gap-2">
            {reconnect}
            {state && ['stopped', 'unavailable', 'error'].includes(state.status) && !installing && <Button type="button" variant="outline" size="sm"
              disabled={busy || state.status === 'unavailable' && !state.environment} onClick={() => void browser.detect()}>重新检测</Button>}
            {canOperate && (state?.status === 'stopped' || state?.status === 'error') && !installing && <Button type="button" size="sm" disabled={busy || !browser.canPlay}
              onClick={() => {
                const initialViewport = measureInitialBrowserViewport(panelRef.current?.getBoundingClientRect())
                void browser.startAndTakeOver(initialViewport ?? undefined)
              }}>
              {state.status === 'error' ? '重试启动' : '启动并接管'}
            </Button>}
            {canOperate && state?.status === 'error' && !installing && <Button type="button" variant="outline" size="sm" disabled={busy}
              onClick={() => void browser.stop()}>重试回收</Button>}
          </div>
        </div>
      )}
      <div
        ref={stageRef}
        className={`relative flex min-h-0 flex-1 bg-muted/50 focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring ${
          zoom === 'fit' ? 'items-center justify-center overflow-hidden' : 'overflow-auto'
        }`}
        hidden={!running}
        style={{
          containerType: zoom === 'fit' ? 'size' : undefined,
          display: running ? undefined : 'none',
        }}
      >
        <div
          className={`relative shrink-0 ${zoom === 'fit' ? '' : 'm-auto'}`}
          style={displaySize
            ? zoom === 'fit'
              ? {
                  width: `min(100cqw, ${100 * displaySize.width / displaySize.height}cqh)`,
                  aspectRatio: `${displaySize.width} / ${displaySize.height}`,
                }
              : {
                  width: `${Math.round(displaySize.width * zoom)}px`,
                  height: `${Math.round(displaySize.height * zoom)}px`,
                }
            : undefined}
        >
          <video
            ref={browser.video}
            autoPlay muted playsInline disablePictureInPicture
            aria-label="共享网页视频"
            className="pointer-events-none absolute inset-0 size-full object-fill"
            style={{ opacity: browser.hasVideo && !dialog ? 1 : 0 }}
          />
          <canvas
            ref={canvas}
            aria-label="共享网页画面"
            className="absolute inset-0 size-full touch-none"
            style={{
              // WebRTC 由原生视频层直接合成，透明画布仅承接现有输入和本地光标。
              opacity: 0,
              visibility: browser.hasVideo && !dialog ? 'visible' : 'hidden',
              cursor: canPoint ? cursor : 'default',
            }}
            onPointerDown={event => pointer(event, 'down')}
            onPointerUp={event => pointer(event, 'up')}
            onPointerCancel={event => pointer(event, 'up')}
            onLostPointerCapture={event => pointer(event, 'up')}
            onPointerMove={event => pointer(event, 'move')}
            onContextMenu={event => { if (canPoint) event.preventDefault() }}
          />
          <textarea
            ref={keyboard}
            aria-label="浏览器网页键盘输入"
            tabIndex={canPoint ? 0 : -1}
            disabled={!canPoint}
            className="pointer-events-none absolute left-0 top-0 size-4 resize-none overflow-hidden opacity-0"
            onKeyDown={event => key(event, 'down')}
            onKeyUp={event => key(event, 'up')}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={event => {
              if (composing.current && canPoint) insertText(event.data)
              composing.current = false
              compositionEndedAt.current = performance.now()
              event.currentTarget.value = ''
            }}
            onBlur={() => { composing.current = false; if (keyboard.current) keyboard.current.value = '' }}
            onPaste={event => { event.preventDefault(); if (canPoint) insertText(event.clipboardData.getData('text/plain')) }}
          />
        </div>
        {error && <div role="alert" className="absolute inset-x-2 top-2 z-20 flex items-center gap-2 rounded-lg border border-border bg-popover p-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>{reconnect}
        </div>}
        {dialog && page ? <PageDialog key={page.epoch} dialog={dialog} canRespond={canSend} respond={(accept, promptText) => send({ kind: 'dialog', accept, promptText })} /> :
          !browser.hasVideo && !error && <p className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 p-3 text-center text-xs text-muted-foreground" role="status">
            {!connected ? '正在连接画面…' : !tab ? '请选择或新建网页标签。' : '正在等待网页画面…'}
          </p>}
      </div>
    </section>
  )
}

function PageDialog({ dialog, canRespond, respond }: {
  dialog: BrowserPageDialogView; canRespond: boolean; respond: (accept: boolean, promptText?: string) => void
}) {
  const [text, setText] = useState(dialog.defaultPrompt ?? '')
  return <form className="absolute inset-x-3 top-1/2 z-20 mx-auto max-w-md -translate-y-1/2 space-y-2 rounded-xl border bg-card p-3 shadow-md"
    onSubmit={event => { event.preventDefault(); respond(true, dialog.type === 'prompt' ? text : undefined) }} aria-label="网页对话框">
    <p className="whitespace-pre-wrap break-words text-sm">{dialog.message || '网页请求确认'}</p>
    {dialog.type === 'prompt' && <Input aria-label="网页对话框文本" readOnly={!canRespond} value={text} maxLength={2000} onChange={event => setText(event.target.value)} />}
    <div className="flex justify-end gap-2">
      {dialog.type !== 'alert' && <Button type="button" size="sm" variant="outline" disabled={!canRespond} onClick={() => respond(false)}>取消</Button>}
      <Button size="sm" type="submit" disabled={!canRespond}>确定</Button>
    </div>
  </form>
}
