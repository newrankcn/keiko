import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Copy, CornerDownLeft, Globe, Loader2, Lock, RotateCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { IconButton } from '../../ui/icon-button.js'
import { formatBrowserZoomLabel, parseBrowserAddress } from './browser-address.js'
import type { BrowserZoomMode } from './browser-address.js'

export interface BrowserAddressBarHandle {
  focus(): void
}

export interface BrowserAddressBarProps {
  tabId: string | null
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  canNavigate: boolean
  zoom: BrowserZoomMode
  canZoomIn: boolean
  canZoomOut: boolean
  onBack: () => void
  onForward: () => void
  onReload: () => void
  onStopLoading: () => void
  onNavigate: (url: string) => boolean
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomReset: () => void
  onAfterNavigate?: () => void
}

/** 常驻浏览器导航栏与智能地址栏；观看态只读可复制，接管态支持补全导航与历史操作。 */
export const BrowserAddressBar = forwardRef<BrowserAddressBarHandle, BrowserAddressBarProps>(function BrowserAddressBar({
  tabId,
  url,
  loading,
  canGoBack,
  canGoForward,
  canNavigate,
  zoom,
  canZoomIn,
  canZoomOut,
  onBack,
  onForward,
  onReload,
  onStopLoading,
  onNavigate,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onAfterNavigate,
}, ref) {
  const inputRef = useRef<HTMLInputElement>(null)
  const selectOnMouseUp = useRef(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const displayUrl = url === 'about:blank' ? '' : url
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(displayUrl)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  useImperativeHandle(ref, () => ({
    focus() {
      const node = inputRef.current
      if (!node) return
      if (canNavigate) {
        setEditing(true)
        setDraft(displayUrl)
        setError('')
      }
      node.focus()
      requestAnimationFrame(() => node.select())
    },
  }), [canNavigate, displayUrl])

  useEffect(() => {
    setEditing(false)
    setError('')
  }, [tabId])

  useEffect(() => {
    if (!canNavigate && editing) {
      setEditing(false)
      setError('')
    }
  }, [canNavigate, editing])

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
  }, [])

  const shownValue = editing ? draft : displayUrl
  const isSecure = !editing && url.startsWith('https://')

  const copyAddress = async () => {
    const text = shownValue.trim()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    setCopied(true)
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="relative flex h-10 shrink-0 items-center gap-1 border-b border-border bg-card px-2">
      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          aria-label="后退"
          tooltip="后退 (Alt+←)"
          tooltipSide="bottom"
          type="button"
          size="icon-sm"
          disabled={!canNavigate || !canGoBack}
          onClick={onBack}
        >
          <ArrowLeft className="size-3.5" />
        </IconButton>
        <IconButton
          aria-label="前进"
          tooltip="前进 (Alt+→)"
          tooltipSide="bottom"
          type="button"
          size="icon-sm"
          disabled={!canNavigate || !canGoForward}
          onClick={onForward}
        >
          <ArrowRight className="size-3.5" />
        </IconButton>
        {loading ? (
          <IconButton
            aria-label="停止加载"
            tooltip="停止加载"
            tooltipSide="bottom"
            type="button"
            size="icon-sm"
            disabled={!canNavigate}
            onClick={onStopLoading}
          >
            <X className="size-3.5" />
          </IconButton>
        ) : (
          <IconButton
            aria-label="刷新"
            tooltip="刷新 (Alt+R)"
            tooltipSide="bottom"
            type="button"
            size="icon-sm"
            disabled={!canNavigate || !tabId}
            onClick={onReload}
          >
            <RotateCw className="size-3.5" />
          </IconButton>
        )}
      </div>

      <form
        className="relative flex min-w-0 flex-1 items-center"
        onSubmit={event => {
          event.preventDefault()
          if (!canNavigate) return
          const result = parseBrowserAddress(draft)
          if ('error' in result) {
            setError(result.error)
            return
          }
          if (!onNavigate(result.url)) {
            setError('当前网页或控制连接已变化，请重试。')
            return
          }
          setError('')
          setEditing(false)
          inputRef.current?.blur()
          onAfterNavigate?.()
        }}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 flex items-center text-muted-foreground"
        >
          {loading
            ? <Loader2 className="size-3.5 animate-spin text-primary motion-reduce:animate-none" />
            : isSecure
              ? <Lock className="size-3.5" />
              : <Globe className="size-3.5" />}
        </span>
        <input
          ref={inputRef}
          aria-label="网页网址"
          type="text"
          inputMode="url"
          value={shownValue}
          readOnly={!canNavigate}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={Boolean(error)}
          placeholder={canNavigate ? '输入网址，例如 example.com 或 https://…' : '当前仅观看，接管后可输入网址'}
          className={`h-7 w-full min-w-0 rounded-full border bg-muted/50 pl-7 text-xs text-foreground placeholder:text-muted-foreground/80 transition-colors focus:border-ring focus:bg-background focus:outline-none ${
            editing && canNavigate ? 'pr-14' : 'pr-8'
          } ${error ? 'border-destructive focus:border-destructive' : 'border-border/80'}`}
          onFocus={event => {
            if (canNavigate) {
              setEditing(true)
              setDraft(displayUrl)
              setError('')
            }
            selectOnMouseUp.current = true
            event.currentTarget.select()
          }}
          onMouseUp={event => {
            if (selectOnMouseUp.current) {
              selectOnMouseUp.current = false
              event.preventDefault()
            }
          }}
          onBlur={() => {
            selectOnMouseUp.current = false
            setEditing(false)
            setError('')
          }}
          onChange={event => {
            setDraft(event.target.value)
            if (error) setError('')
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setEditing(false)
              setDraft(displayUrl)
              setError('')
              event.currentTarget.blur()
            }
          }}
        />
        <div className="absolute right-1 flex items-center gap-0.5">
          {editing && canNavigate && (
            <button
              type="submit"
              aria-label="转到网址"
              title="转到 (Enter)"
              disabled={!draft.trim()}
              onMouseDown={event => event.preventDefault()}
              className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
            >
              <CornerDownLeft className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label={copied ? '已复制网址' : '复制网址'}
            title={copied ? '已复制网址' : '复制网址'}
            disabled={!shownValue.trim()}
            onMouseDown={event => event.preventDefault()}
            onClick={() => void copyAddress()}
            className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
          >
            {copied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
          </button>
        </div>
        {error && (
          <p
            role="alert"
            className="absolute inset-x-0 top-full z-30 mt-1 rounded-lg border border-destructive/30 bg-popover px-2.5 py-1.5 text-xs text-destructive shadow-[var(--shadow-keiko-float)]"
          >
            {error}
          </p>
        )}
      </form>

      <div className="flex shrink-0 items-center gap-0.5 border-l border-border/60 pl-1" aria-label="画面缩放">
        <IconButton
          aria-label="缩小画面"
          tooltip="缩小画面 (Alt+-)"
          tooltipSide="bottom"
          type="button"
          size="icon-sm"
          disabled={!canZoomOut}
          onClick={onZoomOut}
        >
          <ZoomOut className="size-3.5" />
        </IconButton>
        <button
          type="button"
          aria-label={`当前缩放 ${formatBrowserZoomLabel(zoom)}，点击恢复适应画布`}
          title={zoom === 'fit' ? '自动适应画布 (Alt+0)' : '点击恢复适应画布 (Alt+0)'}
          onClick={onZoomReset}
          className="h-6 min-w-10 rounded-md px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
        >
          {formatBrowserZoomLabel(zoom)}
        </button>
        <IconButton
          aria-label="放大画面"
          tooltip="放大画面 (Alt++)"
          tooltipSide="bottom"
          type="button"
          size="icon-sm"
          disabled={!canZoomIn}
          onClick={onZoomIn}
        >
          <ZoomIn className="size-3.5" />
        </IconButton>
      </div>

      {loading && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/15">
          <div className="h-full w-full animate-pulse bg-primary/70 motion-reduce:animate-none" />
        </div>
      )}
    </div>
  )
})
