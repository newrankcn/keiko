import { useEffect, useId, useRef, useState } from 'react'
import type { ConversationContextUsage } from '@keiko/protocol/gateway'
import { appStore } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'

const formatTokens = (value: number | null | undefined) => value == null ? '未知' : value.toLocaleString('en-US')

/** 顶栏上下文用量固定占宽；完整数值可悬停、聚焦或点击查看。 */
export function ContextUsageIndicator({ contextWindow }: { contextWindow?: number }) {
  const usage = useStore(appStore, (state) => state.contextUsage)
  const sessionId = useStore(appStore, (state) => state.currentSessionId)
  const snapshotSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const current: ConversationContextUsage | null = sessionId === snapshotSessionId ? usage : null
  const windowTokens = current ? current.contextWindow : contextWindow ?? null
  const used = current?.contextTokens ?? null
  const ratio = used !== null && windowTokens !== null && windowTokens > 0 ? used / windowTokens : null
  const percentage = windowTokens === null ? '不限制' : ratio === null ? '未知' : `${Math.round(ratio * 100)}%`
  const cacheRate = current?.totalCacheReadTokens != null && current.totalInputTokens != null && current.totalInputTokens > 0
    ? `${Math.round(current.totalCacheReadTokens / current.totalInputTokens * 100)}%` : '未知'
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()

  useEffect(() => { setOpen(false) }, [sessionId])
  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  const rows = [
    ['Token', `${current?.measurement === 'estimate' ? '约 ' : ''}${formatTokens(used)} Token / ${windowTokens === null ? '不限制' : `${formatTokens(windowTokens)} Token`}`],
    ['配置窗口使用率', percentage],
    ['近期缓存率', cacheRate],
    ['近期模型请求', current ? `${formatTokens(current.modelCalls)} 次` : '未知'],
    ['最近缓存读取', `${formatTokens(current?.cacheReadTokens)} Token`],
    ['最近缓存写入', `${formatTokens(current?.cacheWriteTokens)} Token`],
  ]
  const color = ratio !== null && ratio >= 0.9 ? 'text-destructive' : ratio !== null && ratio >= 0.7 ? 'text-amber-500' : 'text-primary'

  return (
    <div ref={rootRef} data-slot="conversation-header-context-usage" data-desktop-no-drag
      className="w-7 shrink-0 @min-[28rem]/conversation-header:w-20 @min-[42rem]/conversation-header:relative" onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => { if (!rootRef.current?.contains(document.activeElement)) setOpen(false) }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false) }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); triggerRef.current?.focus() }
      }}>
      <button ref={triggerRef} type="button" aria-label={`上下文使用：${percentage}`}
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
        className="flex h-7 w-full items-center justify-center gap-1.5 rounded-full bg-secondary/70 px-1.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <svg viewBox="0 0 20 20" className={`size-4 shrink-0 -rotate-90 ${color}`} aria-hidden="true">
          <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-muted-foreground/20" />
          {ratio !== null && <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2.5"
            pathLength="100" strokeDasharray={`${Math.min(100, Math.max(0, ratio * 100))} 100`} strokeLinecap="round" />}
        </svg>
        <span className="hidden min-w-0 truncate tabular-nums @min-[28rem]/conversation-header:block">{windowTokens !== null && ratio === null ? '--' : percentage}</span>
      </button>
      {/* 窄主栏按顶栏居中展开，避免浮层的左侧被对话区裁切。 */}
      {open && <div className="absolute left-0 right-0 top-[calc(50%+0.875rem)] z-50 mx-auto w-[min(340px,calc(100%-1rem))] pt-2 @min-[42rem]/conversation-header:left-auto @min-[42rem]/conversation-header:top-full @min-[42rem]/conversation-header:w-[340px]">
        <section id={panelId} aria-label="上下文使用统计"
          className="rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg">
          <h2 className="mb-3 text-sm font-semibold">上下文使用</h2>
          <dl className="space-y-2 text-xs">
            {rows.map(([label, value]) => <div key={label} className="flex items-center justify-between gap-4">
              <dt className="shrink-0 text-muted-foreground">{label}</dt>
              <dd className="text-right tabular-nums">{value}</dd>
            </div>)}
          </dl>
          {ratio !== null && ratio > 1 && <p className="mt-3 text-xs leading-relaxed text-destructive">
            最近记录的用量高于当前配置窗口，仅供参考。
          </p>}
          <p className="mt-3 border-t border-border pt-2 text-[11px] leading-relaxed text-muted-foreground">
            显示本会话最近有效用量，压缩后显示估算值；使用率按当前配置窗口计算，仅供参考。未设置窗口时不限制，也不自动压缩。近期缓存率为有效样本的累计缓存读取 / 累计输入。统计可能随清理减少；无有效样本或缓存率分母为零时显示未知。
          </p>
        </section>
      </div>}
    </div>
  )
}
