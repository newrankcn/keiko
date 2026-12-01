import { useEffect, useState } from 'react'
import type { SessionTaskGroup, SessionTaskGroupSummary, TaskGroupStatus, TodoItem } from '@keiko/protocol/domain'
import { ArrowLeft, Ban, Check, Circle, ListTodo, Loader2, Play, RefreshCw } from 'lucide-react'
import { GatewayConnectionError } from '@keiko/gateway-client'
import { gatewayClient } from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'

const GROUP_STATUS_META: Record<TaskGroupStatus, { label: string; variant: 'default' | 'secondary' | 'outline' | 'destructive' }> = {
  active: { label: '进行中', variant: 'default' },
  paused: { label: '已暂停', variant: 'secondary' },
  completed: { label: '已完成', variant: 'outline' },
  cancelled: { label: '已取消', variant: 'outline' },
}

const TODO_STATUS_LABELS: Record<TodoItem['status'], string> = {
  pending: '待办', in_progress: '进行中', completed: '已完成', cancelled: '已取消',
}

/**
 * 显式打开时分页加载当前会话的任务组列表与步骤详情；
 * 对暂停或未完成任务组提供“继续此任务”，仅填入明确草稿由用户发送，不自动执行。
 */
export function SessionTaskGroupsDialog({
  sessionId,
  activeRunId,
  isRunActive,
  canResume,
  onResume,
  onClose,
}: {
  sessionId: string
  activeRunId: string | null
  isRunActive: boolean
  canResume: boolean
  onResume: (group: SessionTaskGroup) => void
  onClose: () => void
}) {
  const [items, setItems] = useState<SessionTaskGroupSummary[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionTaskGroup | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setItems([])
    setNextCursor(null)
    void gatewayClient.listSessionTaskGroups(sessionId, undefined, controller.signal).then((page) => {
      if (controller.signal.aborted) return
      setItems([...page.taskGroups])
      setNextCursor(page.nextCursor)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取任务组列表')
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [sessionId, revision])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setDetailError('')
      setLoadingDetail(false)
      return
    }
    const controller = new AbortController()
    setLoadingDetail(true)
    setDetailError('')
    setDetail(null)
    void gatewayClient.getSessionTaskGroup(sessionId, selectedId, controller.signal).then((group) => {
      if (!controller.signal.aborted) setDetail(group)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setDetailError(cause instanceof Error ? cause.message : '无法读取任务组详情')
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingDetail(false)
    })
    return () => controller.abort()
  }, [sessionId, selectedId, revision])

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    setError('')
    try {
      const page = await gatewayClient.listSessionTaskGroups(sessionId, nextCursor)
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.groupId))
        return [...prev, ...page.taskGroups.filter((item) => !seen.has(item.groupId))]
      })
      setNextCursor(page.nextCursor)
    } catch (cause: unknown) {
      if (cause instanceof GatewayConnectionError && cause.code === 'TASK_GROUP_CURSOR_INVALID') {
        setRevision((value) => value + 1)
      } else {
        setError(cause instanceof Error ? cause.message : '加载更多任务失败')
      }
    } finally {
      setLoadingMore(false)
    }
  }

  const detailRunning = Boolean(
    detail && isRunActive && activeRunId && detail.status === 'active' && detail.lastRunId === activeRunId,
  )
  const showResumeAction = Boolean(detail && (detail.status === 'paused' || detail.status === 'active'))
  const totalSteps = detail ? detail.todos.filter((todo) => todo.status !== 'cancelled').length : 0
  const completedSteps = detail ? detail.todos.filter((todo) => todo.status === 'completed').length : 0

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <div className="flex items-center gap-2 pr-6">
          {selectedId && (
            <IconButton
              aria-label="返回任务组列表"
              tooltip="返回列表"
              size="icon-sm"
              onClick={() => setSelectedId(null)}
            >
              <ArrowLeft className="h-4 w-4" />
            </IconButton>
          )}
          <DialogTitle className="min-w-0 flex-1 truncate">
            {detail?.title ?? '会话任务规划'}
          </DialogTitle>
        </div>
        <DialogDescription>
          {selectedId
            ? '查看该任务组的完整步骤进度；暂停的任务可填入草稿继续推进。'
            : '当前会话记录的多阶段任务组，按最近更新时间排序。'}
        </DialogDescription>
      </DialogHeader>

      <div className="flex justify-end">
        <IconButton
          aria-label="刷新任务列表"
          tooltip="刷新"
          size="icon-sm"
          disabled={loading || loadingDetail}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw className={`h-4 w-4 ${loading || loadingDetail ? 'animate-spin' : ''}`} />
        </IconButton>
      </div>

      {selectedId ? (
        <div className="space-y-3">
          {loadingDetail && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />正在读取任务详情…
            </p>
          )}
          {detailError && (
            <div role="alert" className="space-y-2 text-sm">
              <p className="text-destructive">{detailError}</p>
              <Button variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>重试</Button>
            </div>
          )}
          {detail && (
            <>
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex items-center gap-2">
                  <Badge variant={GROUP_STATUS_META[detail.status].variant} className="text-[11px]">
                    {GROUP_STATUS_META[detail.status].label}
                  </Badge>
                  <span className="tabular-nums">{completedSteps}/{totalSteps}</span>
                </div>
                <time dateTime={detail.updatedAt}>
                  更新于 {new Date(detail.updatedAt).toLocaleString()}
                </time>
              </div>
              <ol className="space-y-1.5 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
                {detail.todos.map((todo, index) => {
                  const Icon = todo.status === 'completed' ? Check : todo.status === 'cancelled' ? Ban
                    : todo.status === 'in_progress' ? Loader2 : Circle
                  const statusLabel = todo.status === 'in_progress' && !detailRunning ? '已暂停' : TODO_STATUS_LABELS[todo.status]
                  return <li key={`${index}:${todo.content}`} className="flex min-w-0 items-start gap-2 py-0.5">
                    <span aria-hidden="true" className="w-5 shrink-0 text-right text-muted-foreground tabular-nums">{index + 1}.</span>
                    <Icon aria-hidden="true" className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${todo.status === 'completed' ? 'text-emerald-600 dark:text-emerald-400'
                      : todo.status === 'in_progress' ? `text-primary ${detailRunning ? 'animate-spin motion-reduce:animate-none' : ''}` : 'text-muted-foreground'}`} />
                    <span className={`min-w-0 flex-1 break-words ${todo.status === 'completed' || todo.status === 'cancelled' ? 'text-muted-foreground line-through' : ''}`}>
                      <span className="sr-only">{statusLabel}：</span>{todo.content}
                    </span>
                  </li>
                })}
              </ol>
              {showResumeAction && (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    disabled={!canResume || isRunActive}
                    onClick={() => onResume(detail)}
                    className="gap-1.5"
                  >
                    <Play className="h-3.5 w-3.5" />
                    继续此任务
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {loading && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />正在读取任务列表…
            </p>
          )}
          {error && (
            <div role="alert" className="space-y-2 text-sm">
              <p className="text-destructive">{error}</p>
              <Button variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>重试</Button>
            </div>
          )}
          {!loading && !error && !items.length && (
            <p className="py-6 text-center text-sm text-muted-foreground">此会话尚未创建任务规划。</p>
          )}
          {items.map((item) => (
            <button
              key={item.groupId}
              type="button"
              onClick={() => setSelectedId(item.groupId)}
              className="flex w-full items-start gap-3 rounded-lg border border-border p-3 text-left transition-colors hover:bg-accent/50"
            >
              <ListTodo className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="break-words text-sm font-medium">{item.title}</span>
                  <Badge variant={GROUP_STATUS_META[item.status].variant} className="shrink-0 text-[11px]">
                    {GROUP_STATUS_META[item.status].label}
                  </Badge>
                </span>
                <span className="mt-1 block text-xs text-muted-foreground">
                  更新于 {new Date(item.updatedAt).toLocaleString()}
                </span>
              </span>
            </button>
          ))}
          {nextCursor && (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore ? '正在加载更多…' : '加载更多任务'}
            </Button>
          )}
        </div>
      )}
    </DialogContent>
  </Dialog>
}
