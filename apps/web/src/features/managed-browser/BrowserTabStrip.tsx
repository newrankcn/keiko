import { useCallback, useId, useLayoutEffect, useMemo, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import type { BrowserPageView } from '@keiko/protocol/gateway'
import { formatBrowserTabAddress } from './browser-address.js'
import { createBrowserTabHover } from './browser-tab-hover.js'

interface BrowserTabPreview {
  tabId: string
  left: number
}

/** 网页标签在观看态也可提示详情；接管态支持切换、加载态展示与关闭标签。信息卡放在横向滚动区外，保留画面高度。 */
export function BrowserTabStrip({
  page,
  loading,
  canSwitchTab,
  showFullUrl,
  suppressPreview,
  onSwitchTab,
  onCloseTab,
}: {
  page: Pick<BrowserPageView, 'tabs' | 'activeTabId'>
  loading: boolean
  canSwitchTab: boolean
  showFullUrl: boolean
  suppressPreview: boolean
  onSwitchTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
}) {
  const previewId = useId()
  const [preview, setPreview] = useState<BrowserTabPreview>()
  const hover = useMemo(() => createBrowserTabHover<BrowserTabPreview>(setPreview), [])
  const clearPreview = useCallback(() => {
    hover.cancel()
    setPreview(undefined)
  }, [hover])

  useLayoutEffect(() => {
    clearPreview()
    return hover.cancel
  }, [clearPreview, hover, page.activeTabId, suppressPreview])

  const previewTab = preview && !suppressPreview ? page.tabs.find(tab => tab.id === preview.tabId) : undefined
  return <>
    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" aria-label="网页标签"
      onScroll={clearPreview} onPointerLeave={clearPreview}>
      {page.tabs.map(tab => {
        const label = tab.url === 'about:blank' ? '空白页' : tab.title || formatBrowserTabAddress(tab.url, false)
        const active = tab.id === page.activeTabId
        return (
          <div
            key={tab.id}
            className={`group flex h-7 max-w-44 shrink-0 items-center rounded-lg transition-colors ${
              active
                ? 'bg-background text-foreground shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70'
                : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground'
            }`}
            onPointerEnter={event => {
              if (event.pointerType !== 'mouse' || suppressPreview) return
              const node = event.currentTarget
              const left = node.getBoundingClientRect().left - (node.parentElement?.getBoundingClientRect().left ?? 0)
              clearPreview()
              hover.schedule({ tabId: tab.id, left })
            }}
            onPointerLeave={clearPreview}
            onPointerDown={clearPreview}
          >
            <button
              type="button"
              aria-disabled={!canSwitchTab}
              aria-current={active || undefined}
              aria-describedby={previewTab?.id === tab.id ? previewId : undefined}
              onMouseDown={event => {
                if (event.button === 1 && canSwitchTab) event.preventDefault()
              }}
              onAuxClick={event => {
                if (event.button === 1 && canSwitchTab) {
                  event.preventDefault()
                  clearPreview()
                  onCloseTab(tab.id)
                }
              }}
              onClick={() => {
                clearPreview()
                if (canSwitchTab && !active) onSwitchTab(tab.id)
              }}
              className={`flex h-full min-w-0 items-center gap-1.5 text-xs ${
                canSwitchTab ? 'cursor-pointer pl-2 pr-1' : 'cursor-default px-2.5'
              } ${active ? 'font-medium' : ''}`}
            >
              {active && loading && (
                <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
              )}
              <span className="truncate">{label}</span>
            </button>
            {canSwitchTab && (
              <button
                type="button"
                aria-label={`关闭网页标签：${label}`}
                title={`关闭 ${label}`}
                onClick={event => {
                  event.stopPropagation()
                  clearPreview()
                  onCloseTab(tab.id)
                }}
                className={`mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground/80 transition-opacity hover:bg-accent hover:text-foreground cursor-pointer ${
                  active ? 'opacity-80 hover:opacity-100' : 'opacity-0 group-hover:opacity-80 focus-visible:opacity-100 hover:opacity-100'
                }`}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        )
      })}
    </div>
    {preview && previewTab && <div id={previewId} role="tooltip"
      className="pointer-events-none absolute top-full z-20 mt-1 w-[min(20rem,calc(100%-1rem))] select-none space-y-1 rounded-xl border border-border bg-popover px-3 py-2.5 text-popover-foreground shadow-[var(--shadow-keiko-float)]"
      style={{ left: `clamp(0.5rem, calc(0.5rem + ${preview.left}px), max(0.5rem, calc(100% - 20.5rem)))` }}>
      <p className="break-words text-sm font-medium">
        {previewTab.url === 'about:blank' ? '空白页' : previewTab.title || formatBrowserTabAddress(previewTab.url, false)}
      </p>
      {previewTab.url !== 'about:blank' && <p className="break-all text-xs text-muted-foreground">
        {formatBrowserTabAddress(previewTab.url, showFullUrl)}
      </p>}
    </div>}
  </>
}
