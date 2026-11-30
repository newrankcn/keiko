import { useEffect, useRef, useState } from 'react'
import { createUuid } from '../../ui/uuid.js'
import type { AgentDeletionPreview, AgentSummary, JobSummary } from '@keiko/protocol/gateway'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { deleteAgent, findAgentDeletion, getAgentDeletionPreview, retryJob } from '../../models/gateway/api.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { Button } from '../../ui/button.js'

/** 普通删除直接等待最终响应；只有断线时才按原身份核对，不把超时当作回滚。 */
export function AgentDeletionDialog({ agent, onClose, onDeleted, onChanged }: {
  agent: AgentSummary; onClose: () => void; onDeleted: (id: string) => void; onChanged: () => void
}) {
  const [preview, setPreview] = useState<AgentDeletionPreview | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const [job, setJob] = useState<JobSummary | null>(null)
  const [revision, setRevision] = useState(0)
  const key = useRef(createUuid())
  const busy = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    let disposed = false
    setPreview(null)
    getAgentDeletionPreview(agent.id).then((value) => { if (!disposed) { setPreview(value); setError('') } })
      .catch((failure: Error) => { if (!disposed) setError(failure.message) })
    return () => { disposed = true }
  }, [agent.id, revision])

  const complete = () => {
    onDeleted(agent.id)
    onChanged()
    toast.success('智能体及专属数据已删除')
    if (mounted.current) onClose()
  }
  const run = async (checkOnly = false) => {
    if (busy.current) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      if (checkOnly) {
        const found = await findAgentDeletion(agent.id, key.current)
        if (!mounted.current) return
        setJob(found)
        onChanged()
        if (found?.status === 'succeeded') { complete(); return }
        setUnknown(!found || found.status === 'running' || found.status === 'queued')
        setError(found ? '已核对操作记录，清理尚未完成。' : '暂未查到原请求，结果仍待确认，请稍后再次核对。')
        return
      }
      const result = job ? await retryJob(job.id) : (await deleteAgent(agent.id, {
        impactRevision: preview!.impactRevision, idempotencyKey: key.current,
      })).job
      if (result.status === 'succeeded') complete()
    } catch (failure) {
      const detail = failure as Error & { job?: JobSummary; status?: number; code?: string }
      onChanged()
      if (!mounted.current) return
      if (detail.job) { setJob(detail.job); setUnknown(false) }
      else if (!detail.status || detail.status >= 500 || ['GATEWAY_INVALID_JSON', 'GATEWAY_PROTOCOL_MISMATCH'].includes(detail.code ?? '')) setUnknown(true)
      setError(detail.job ? '智能体已停止使用，清理未完成。可同步重试原操作。' : detail.message)
    } finally {
      busy.current = false
      if (mounted.current) setPending(false)
    }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy.current) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>删除智能体及专属数据</DialogTitle>
        <DialogDescription>永久删除「{agent.name ?? agent.id}」（{agent.id}）的档案、记忆、专属技能、全部会话、附件、计划、数据库、系统默认工作目录及其全部内容。此操作无法撤销。</DialogDescription>
      </DialogHeader>
      {!preview && !error && <p role="status" className="text-xs text-muted-foreground">正在核对删除影响…</p>}
      {preview && <div className="space-y-3 text-xs leading-5">
        {!!preview.blockers.length && <ul className="list-disc space-y-1 pl-4 text-destructive">{preview.blockers.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
        <div><p className="font-medium">将清理</p><ul className="list-disc break-all pl-4">{preview.remove.map((item) => <li key={item}>{item}</li>)}</ul></div>
        {!!preview.preserve.length && <div><p className="font-medium">保留目录及内容</p><ul className="list-disc break-all pl-4 text-muted-foreground">{preview.preserve.map((item) => <li key={item}>{item}</li>)}</ul></div>}
        {!!preview.accounts.length && <p className="rounded-md bg-destructive/5 p-3">将停用渠道账号：{preview.accounts.join('、')}。所有指向此智能体的绑定会被移除；账号配置和 Secret 保留，请重新确认路由后显式启用。</p>}
      </div>}
      {job && <p className="break-all text-xs text-muted-foreground">操作记录：{job.id} · {job.status}</p>}
      {unknown && <p role="status" className="text-xs text-muted-foreground">结果待确认。连接中断不会取消服务端删除，请核对原操作。</p>}
      {error && <p role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="outline" disabled={pending} onClick={onClose}>{job || unknown ? '关闭' : '取消'}</Button>
        {!job && !unknown && <Button variant="outline" disabled={pending} onClick={() => setRevision((value) => value + 1)}>刷新预览</Button>}
        <Button variant="destructive" disabled={pending || !unknown && (job ? !['failed', 'blocked', 'retry_wait'].includes(job.status) : !preview?.canDelete)} onClick={() => { void run(unknown) }}>
          {pending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}{pending ? '正在等待清理结果…' : unknown ? '核对原操作结果' : job ? '同步重试清理' : '确认永久删除'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
