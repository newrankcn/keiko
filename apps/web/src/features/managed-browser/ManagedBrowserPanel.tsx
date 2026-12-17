import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ClipboardPaste, Ellipsis, Globe, Maximize2, Minimize2, Minus, Plus, Power, X } from 'lucide-react'
import type { BrowserControlAction } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../ui/dropdown-menu.js'
import { IconButton } from '../../ui/icon-button.js'
import { Textarea } from '../../ui/textarea.js'
import { BrowserNotices, browserProcessLabels, isBrowserHostUnsupported, isBrowserInstalling } from './BrowserDiagnostics.js'
import { BrowserInstallCard } from './BrowserInstallCard.js'
import { BrowserSelector } from './BrowserSelector.js'
import { BrowserVideoStats } from './BrowserVideoStats.js'
import {
  BROWSER_ZOOM_LEVELS, formatBrowserZoomLabel, resolveBrowserShortcut, stepBrowserZoom,
} from './browser-address.js'
import type { BrowserZoomMode } from './browser-address.js'
import {
  browserKeyModifiers, createWheelCoalescer,
  isMacBrowserClient, resolveRemoteKeyboardAction, scaleWheelDelta,
} from './browser-input.js'
import { bindBrowserIme, isBrowserInputText } from './browser-ime.js'
import { createBrowserPointerInput } from './browser-pointer.js'
import {
  browserPagePoint, formatBrowserCursorCss, measureInitialBrowserViewport, resolveAdaptiveBrowserViewport,
} from './useBrowserCanvas.js'
import { useManagedBrowser } from './useManagedBrowser.js'

/** 托管浏览器面板，提供单行精简控制栏、原生浏览器界面画面、Wayland 键鼠/IME/剪贴板、自适应视口与大视图切换。 */
export function ManagedBrowserPanel({ canOperate, expanded = false, onToggleExpanded }: {
  canOperate: boolean
  expanded?: boolean
  onToggleExpanded?: () => void
}) {
  const [pointerActive, setPointerActive] = useState(false)
  const [compositionActive, setCompositionActive] = useState(false)
  const ime = useRef<ReturnType<typeof bindBrowserIme>>(undefined)
  const onInputRejected = useCallback(() => {
    if (ime.current?.composing) ime.current.interrupt()
  }, [])
  const browser = useManagedBrowser(canOperate, onInputRejected)
  const { state, writer, connected, busy, error, cursor, canvas, painted } = browser
  const running = state?.status === 'running'
  const captureUnsupported = isBrowserHostUnsupported(state?.environment)
  const installing = isBrowserInstalling(state?.install.status)
  const page = state?.page
  const [menuOpen, setMenuOpen] = useState(false)
  const [showPaste, setShowPaste] = useState(false)
  const [paste, setPaste] = useState('')
  const [zoom, setZoom] = useState<BrowserZoomMode>('fit')
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const panelRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const lastResizeRef = useRef<{ width: number; height: number; pageEpoch: number } | undefined>(undefined)
  const canvasRectRef = useRef<DOMRect | null>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const focusPopover = useRef(false)
  const keyboard = useRef<HTMLTextAreaElement>(null)
  const imeTarget = useRef({ pageEpoch: 0, preview: false })
  imeTarget.current = { pageEpoch: page?.epoch ?? 0, preview: state?.supportsTextReplacement === true }
  const clientIsMac = useRef<boolean | undefined>(undefined)
  clientIsMac.current ??= isMacBrowserClient()
  const sendRef = useRef<(action: BrowserControlAction, epoch?: number) => boolean>(() => false)
  const wheelCoalescer = useRef<ReturnType<typeof createWheelCoalescer>>(undefined)
  wheelCoalescer.current ??= createWheelCoalescer(item => {
    sendRef.current({
      kind: 'wheel', x: item.x, y: item.y, deltaX: item.deltaX, deltaY: item.deltaY, modifiers: item.modifiers,
    }, item.pageEpoch)
  })
  const pointerRef = useRef<ReturnType<typeof createBrowserPointerInput>>(undefined)
  const pointerInput = pointerRef.current ??= createBrowserPointerInput(
    (action, epoch) => sendRef.current(action, epoch), setPointerActive, browser.setError,
  )
  const canSend = writer && connected && Boolean(page?.epoch)
  const displaySize = browser.videoSize ?? painted ?? page?.viewport ?? undefined
  const canPoint = canSend && painted !== undefined && painted.pageEpoch === page?.epoch
  // 视口切换期间画面可能暂未跟上状态，已有组字仍可在原控制连接上收尾。
  const canType = canPoint || (canSend && compositionActive)
  const pasteOpen = showPaste && canPoint

  useLayoutEffect(() => {
    if (!running) setMenuOpen(false)
    if (showPaste && (!running || !canPoint)) setShowPaste(false)
  }, [canPoint, running, showPaste])
  useLayoutEffect(() => {
    const node = keyboard.current
    if (!node || !canSend) {
      node?.blur()
      return
    }
    const input = bindBrowserIme(node, {
      target: () => {
        const { pageEpoch, preview } = imeTarget.current
        // 已发出的 resize 可能先于本次组字生效，等待新视口时仅提交选词结果。
        return { pageEpoch, preview: preview && lastResizeRef.current?.pageEpoch !== pageEpoch }
      },
      send: (action, epoch) => sendRef.current(action, epoch),
      setComposing: setCompositionActive,
      reportError: browser.setError,
    })
    ime.current = input
    return () => {
      ime.current = undefined
      input.dispose()
    }
  }, [browser.setError, canSend, state?.owner.epoch])
  useLayoutEffect(() => {
    const release = () => {
      pointerInput.finish()
      ime.current?.interrupt()
    }
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('blur', release)
      pointerInput.reset()
      wheelCoalescer.current?.cancel()
    }
  }, [canPoint, page?.epoch, pointerInput])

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
    if (!running || !canSend || zoom !== 'fit') {
      lastResizeRef.current = undefined
      return
    }
    // resize 会推进页面代际，拖动和组字期间均保留原视口。
    if (pointerActive || compositionActive) return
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
      if (!ime.current?.composing && sendRef.current({ kind: 'resize', width: target.width, height: target.height }, currentEpoch)) {
        lastResizeRef.current = { width: target.width, height: target.height, pageEpoch: currentEpoch }
      }
    }, 250)
    return () => clearTimeout(timer)
  }, [canSend, compositionActive, page?.epoch, page?.viewport, pointerActive, running, stageSize, zoom])

  const getCanvasRect = useCallback((node: HTMLCanvasElement): DOMRect => {
    const cached = canvasRectRef.current
    if (cached && cached.width > 0 && cached.height > 0) return cached
    const fresh = node.getBoundingClientRect()
    if (fresh.width > 0 && fresh.height > 0) canvasRectRef.current = fresh
    return fresh
  }, [])

  const send = useCallback((action: BrowserControlAction, epoch?: number) => {
    if (!canSend) return false
    // 离散事件不得越过仍在合并窗口内的滚轮位移。
    if (action.kind !== 'wheel' && !(action.kind === 'pointer' && action.phase === 'move')) wheelCoalescer.current?.flush()
    return browser.send(action, epoch)
  }, [browser, canSend])
  sendRef.current = send

  const validatePlainText = (text: string): boolean => {
    if (!text) return false
    if (!isBrowserInputText(text)) {
      browser.setError('请使用 8 KiB 以内的纯文本。')
      return false
    }
    return true
  }

  const insertText = (text: string) => {
    if (!validatePlainText(text)) return false
    return send({ kind: 'text', text })
  }

  const pasteLocalText = (text: string, epoch: number) => {
    if (text) {
      if (!validatePlainText(text)) return
      if (!send({ kind: 'clipboard-write', text }, epoch)) return
    }
    send({ kind: 'key', phase: 'down', key: 'v', code: 'KeyV', keyCode: 86, modifiers: 2 }, epoch)
    send({ kind: 'key', phase: 'up', key: 'v', code: 'KeyV', keyCode: 86, modifiers: 2 }, epoch)
    send({ kind: 'key', phase: 'up', key: 'Control', code: 'ControlLeft', keyCode: 17, modifiers: 0 }, epoch)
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

  const pointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!canPoint || !painted || !event.isPrimary) return
    event.preventDefault()
    const node = event.currentTarget
    const point = browserPagePoint(getCanvasRect(node), painted, event.clientX, event.clientY)
    const sample = point && { ...point, modifiers: browserKeyModifiers(event) }
    if (!sample) return
    // 在远端移动光标之前结束本地组字，防止旧预览的退格落到新输入框。
    if (ime.current?.composing) keyboard.current?.blur()
    if (!pointerInput.down(event.nativeEvent, sample, painted.pageEpoch)) return
    pointerInput.capture(node, () => getCanvasRect(node), painted)
    if (keyboard.current) {
      keyboard.current.style.left = `${sample.x / painted.width * 100}%`
      keyboard.current.style.top = `${sample.y / painted.height * 100}%`
      keyboard.current.focus({ preventScroll: true })
    }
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
      composing: Boolean(ime.current?.composing),
      clientIsMac: Boolean(clientIsMac.current),
      remotePlatform: state?.environment?.platform,
      sinceCompositionEndMs: performance.now() - (ime.current?.endedAt ?? -Infinity),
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
    if (event.key === 'Escape' && expanded && onToggleExpanded && !pasteOpen && target !== keyboard.current && !isForeignInput) {
      event.preventDefault()
      onToggleExpanded()
      return
    }
    if (!running || isForeignInput) return
    if (target === keyboard.current && (ime.current?.composing || event.nativeEvent.isComposing || event.keyCode === 229)) return
    const shortcut = resolveBrowserShortcut(event)
    if (!shortcut) return
    switch (shortcut) {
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
    }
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
          <div className="text-xs text-muted-foreground" role="status"><BrowserNotices state={state} /></div>
          <div className="relative z-20 flex h-9 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <BrowserVideoStats connected={connected} readCounters={browser.readVideoCounters} />
              <span
                role="status"
                title={controlLabel}
                className="max-w-28 truncate text-[11px] text-muted-foreground"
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
              ) : canOperate && state.restrictions === 'verified' && (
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
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <div className="flex items-center rounded-md border border-border/60 bg-background/60 px-0.5">
                <IconButton
                  aria-label="缩小画布"
                  tooltip="缩小画布 (Alt+-)"
                  tooltipSide="bottom"
                  type="button"
                  size="icon-sm"
                  className="size-6"
                  disabled={!canZoomOut}
                  onClick={handleZoomOut}
                >
                  <Minus className="size-3" />
                </IconButton>
                <button
                  type="button"
                  aria-label="重置画布缩放"
                  title="点击恢复适应窗口 (Alt+0)"
                  className="min-w-10 px-1 text-center text-[11px] tabular-nums text-muted-foreground hover:text-foreground disabled:opacity-50"
                  disabled={!displaySize}
                  onClick={handleZoomReset}
                >
                  {formatBrowserZoomLabel(zoom)}
                </button>
                <IconButton
                  aria-label="放大画布"
                  tooltip="放大画布 (Alt++)"
                  tooltipSide="bottom"
                  type="button"
                  size="icon-sm"
                  className="size-6"
                  disabled={!canZoomIn}
                  onClick={handleZoomIn}
                >
                  <Plus className="size-3" />
                </IconButton>
              </div>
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
            : state ? browserProcessLabels[captureUnsupported ? 'unsupported' : state.status] : error ? '无法读取浏览器状态' : '正在读取浏览器状态…'}</p>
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
          {state && <div className="w-full max-w-md text-xs text-muted-foreground">
            <BrowserNotices state={state} />
          </div>}
          <div className="flex flex-wrap justify-center gap-2">
            {reconnect}
            {state && ['stopped', 'unavailable', 'error'].includes(state.status) && !installing && <Button type="button" variant="outline" size="sm"
              disabled={busy || state.status === 'unavailable' && !state.environment} onClick={() => void browser.detect()}>重新检测</Button>}
            {canOperate && !captureUnsupported && state?.restrictions === 'unconfirmed' && state.lifecycle?.canRestart !== false && (state.status === 'stopped' || state.status === 'error') && !installing && <Button type="button" size="sm" disabled={busy || !browser.canPlay}
              onClick={() => {
                const initialViewport = measureInitialBrowserViewport(panelRef.current?.getBoundingClientRect())
                void browser.startAndTakeOver(initialViewport ?? undefined)
              }}>
              {state.lifecycle?.reason === 'browser-interrupted' || state.lifecycle?.reason === 'selkies-interrupted' ? '重新启动并接管' : state.status === 'error' ? '重试启动' : '启动并接管'}
            </Button>}
            {canOperate && state?.lifecycle?.cleanup === 'failed' && !installing && <Button type="button" variant="outline" size="sm" disabled={busy}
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
          <canvas
            ref={canvas}
            aria-label="共享网页画面"
            className="absolute inset-0 size-full touch-none"
            style={{
              opacity: browser.hasVideo ? 1 : 0,
              visibility: browser.hasVideo ? 'visible' : 'hidden',
              cursor: canPoint ? formatBrowserCursorCss(cursor) : 'default',
            }}
            onPointerDown={pointerDown}
            onPointerMove={event => {
              if (!canPoint || !painted || !event.isPrimary || pointerActive || event.buttons) return
              pointerInput.move(event.nativeEvent, getCanvasRect(event.currentTarget), painted)
            }}
            onContextMenu={event => { if (canPoint) event.preventDefault() }}
          />
          <textarea
            ref={keyboard}
            aria-label="浏览器网页键盘输入"
            tabIndex={canPoint ? 0 : -1}
            disabled={!canType}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            className="pointer-events-none absolute left-0 top-0 size-4 resize-none overflow-hidden opacity-0"
            onKeyDown={event => key(event, 'down')}
            onKeyUp={event => key(event, 'up')}
            onPaste={event => {
              event.preventDefault()
              if (!canPoint || !painted) return
              ime.current?.interrupt()
              pasteLocalText(event.clipboardData.getData('text/plain'), painted.pageEpoch)
            }}
          />
        </div>
        {error && <div role="alert" className="absolute inset-x-2 top-2 z-20 flex items-center gap-2 rounded-lg border border-border bg-popover p-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {reconnect ?? (browser.dismissError && (
            <button
              type="button"
              aria-label="关闭错误提示"
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={browser.dismissError}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ))}
        </div>}
        {!browser.hasVideo && !error && <p className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 p-3 text-center text-xs text-muted-foreground" role="status">
          {!connected ? '正在连接画面…' : '正在等待浏览器画面…'}
        </p>}
      </div>
    </section>
  )
}
