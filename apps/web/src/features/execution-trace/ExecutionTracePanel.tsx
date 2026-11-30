import { useState } from 'react'
import { Activity, RefreshCw, X } from 'lucide-react'
import { appStore } from '../../models/workspace/app-store.js'
import { useStore } from 'zustand'
import { RunTraceDetails } from './RunTraceDetails.js'
import { IconButton } from '../../ui/icon-button.js'
import { Button } from '../../ui/button.js'

/** 当前会话的链路侧栏复用对话分页；收起任务时不请求其 Span。 */
export function ExecutionTracePanel({ sessionId, loading, loadingHistory, error, onLoadHistory, onRefresh, onClose }: {
  sessionId: string | null
  loading: boolean
  loadingHistory: boolean
  error: string | null
  onLoadHistory: () => Promise<void>
  onRefresh: () => Promise<void>
  onClose?: () => void
}) {
  const loadedSessionId = useStore(appStore, (state) => state.conversationSessionId)
  const runs = useStore(appStore, (state) => state.conversationRuns)
  const cursor = useStore(appStore, (state) => state.conversationCursor)
  const [refreshKey, setRefreshKey] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const visibleRuns = sessionId && loadedSessionId === sessionId ? [...runs].reverse() : []
  const refresh = async () => {
    setRefreshing(true)
    setRefreshKey((current) => current + 1)
    try { await onRefresh() } catch { /* 会话连接统一展示刷新错误。 */ }
    finally { setRefreshing(false) }
  }
  return <aside aria-label="执行链路" className="flex h-full min-h-0 w-full flex-col bg-card">
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
      <Activity aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 text-[13px] font-semibold">执行链路</h2>
      <IconButton aria-label="刷新执行链路" tooltip="刷新执行链路" size="icon-sm" disabled={refreshing || loading || !sessionId} onClick={() => void refresh()}>
        <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
      </IconButton>
      {onClose && <IconButton aria-label="关闭执行链路" tooltip="关闭执行链路" size="icon-sm" onClick={onClose}>
        <X className="h-4 w-4" />
      </IconButton>}
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {error && <p role="alert" className="break-words border-b border-border px-4 py-3 text-[12px] text-destructive">{error}</p>}
      {visibleRuns.length === 0 ? <p role={loading ? 'status' : undefined} className="px-4 py-8 text-center text-[12px] text-muted-foreground">
        {loading ? '正在加载执行记录…' : '暂无执行记录'}
      </p> : visibleRuns.map((view, index) => <RunTraceDetails key={view.run.id} view={view} defaultOpen={index === 0} refreshKey={refreshKey} />)}
      {sessionId && loadedSessionId === sessionId && cursor && <div className="p-4 text-center">
        <Button variant="ghost" size="sm" disabled={loadingHistory} onClick={() => void onLoadHistory().catch(() => undefined)}>
          {loadingHistory ? '正在加载…' : '加载更早执行记录'}
        </Button>
      </div>}
    </div>
  </aside>
}
