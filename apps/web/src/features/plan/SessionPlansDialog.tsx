import { useEffect, useState } from 'react'
import type { SessionPlanSummary } from '@keiko/protocol/domain'
import { FileText, Loader2, RefreshCw } from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'

/** 显式打开时读取当前会话计划；离开或切换会话取消请求，不在后台轮询。 */
export function SessionPlansDialog({ sessionId, onSelect, onClose }: {
  sessionId: string
  onSelect: (plan: SessionPlanSummary) => void
  onClose: () => void
}) {
  const [plans, setPlans] = useState<SessionPlanSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setPlans([])
    void gatewayClient.listSessionPlans(sessionId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPlans(result)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取计划列表')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [sessionId, revision])

  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>会话计划文档</DialogTitle>
        <DialogDescription>由 Keiko 保存，随当前会话删除。选择文档后可查看和下载。</DialogDescription>
      </DialogHeader>
      <div className="flex justify-end">
        <IconButton aria-label="刷新计划列表" tooltip="刷新计划列表" size="icon-sm" disabled={loading} onClick={() => setRevision((value) => value + 1)}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </IconButton>
      </div>
      {loading && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取计划…</p>}
      {error && <div role="alert" className="space-y-2 text-sm"><p className="text-destructive">{error}</p><Button variant="outline" size="sm" onClick={() => setRevision((value) => value + 1)}>重试</Button></div>}
      {!loading && !error && !plans.length && <p className="py-6 text-center text-sm text-muted-foreground">此会话尚未保存计划文档。</p>}
      <div className="space-y-2">{plans.map((plan) => <button key={plan.id} type="button" onClick={() => onSelect(plan)}
        className="flex w-full items-start gap-3 rounded-lg border border-border p-3 text-left hover:bg-accent/50">
        <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium text-foreground">{plan.title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span>更新于 {new Date(plan.updatedAt).toLocaleString()}</span>
            <span aria-hidden="true">·</span>
            <span className="break-all font-mono text-[11px]">{plan.fileName}</span>
          </span>
        </span>
      </button>)}</div>
    </DialogContent>
  </Dialog>
}
