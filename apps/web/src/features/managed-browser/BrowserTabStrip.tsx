import { useCallback, useId, useLayoutEffect, useMemo, useState } from 'react'
import type { BrowserPageView } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { formatBrowserTabAddress } from './browser-address.js'
import { createBrowserTabHover } from './browser-tab-hover.js'

interface BrowserTabPreview {
  tabId: string
  left: number
}

/** 网页标签在观看态也可提示详情。信息卡放在横向滚动区外，保留画面高度。 */
export function BrowserTabStrip({ page, canSwitchTab, showFullUrl, suppressPreview, onSwitchTab }: {
  page: Pick<BrowserPageView, 'tabs' | 'activeTabId'>
  canSwitchTab: boolean
  showFullUrl: boolean
  suppressPreview: boolean
  onSwitchTab: (tabId: string) => void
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
    <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto p-0.5 scrollbar-thin" aria-label="网页标签"
      onScroll={clearPreview} onPointerLeave={clearPreview}>
      {page.tabs.map(tab => {
        const label = tab.url === 'about:blank' ? '空白页' : tab.title || formatBrowserTabAddress(tab.url, false)
        const active = tab.id === page.activeTabId
        return <Button key={tab.id} type="button" size="sm" variant={active ? 'secondary' : 'ghost'}
          className="h-7 max-w-40 shrink-0 aria-disabled:cursor-default"
          aria-disabled={!canSwitchTab} aria-current={active || undefined}
          aria-describedby={previewTab?.id === tab.id ? previewId : undefined}
          onPointerEnter={event => {
            if (event.pointerType !== 'mouse' || suppressPreview) return
            const node = event.currentTarget
            const left = node.getBoundingClientRect().left - (node.parentElement?.getBoundingClientRect().left ?? 0)
            clearPreview()
            hover.schedule({ tabId: tab.id, left })
          }}
          onPointerLeave={clearPreview} onPointerDown={clearPreview}
          onClick={() => { clearPreview(); if (canSwitchTab && !active) onSwitchTab(tab.id) }}>
          <span className="truncate">{label}</span>
        </Button>
      })}
    </div>
    {preview && previewTab && <div id={previewId} role="tooltip"
      className="pointer-events-none absolute top-full z-10 mt-1 w-[min(20rem,calc(100%-1rem))] select-none space-y-1 rounded-xl border border-border bg-popover px-3 py-2.5 text-popover-foreground shadow-[var(--shadow-keiko-float)]"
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
