import { useEffect, useState } from 'react'
import type { JobSummary } from '@keiko/protocol/gateway'
import { listJobs, retryJob } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'

/** 名单移除后仍可查看和同步重试未完成清理；由用户刷新，不自动轮询。 */
export function AgentDeletionJobs({ revision, onChanged }: { revision: number; onChanged: () => void }) {
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    const load = async () => {
      const pending: JobSummary[] = []
      let before: string | undefined
      do {
        const result = await listJobs({ type: 'agent.delete', limit: 100, ...(before ? { before } : {}) })
        if (disposed) return
        pending.push(...result.jobs.filter((job) => !['succeeded', 'cancelled'].includes(job.status)))
        before = result.nextCursor ?? undefined
      } while (before)
      setJobs(pending)
    }
    void load().catch((failure: Error) => { if (!disposed) setError(failure.message) })
    return () => { disposed = true }
  }, [revision, reload])
  if (!jobs.length && !error) return null
  return <div className="space-y-2 border-b border-border bg-card px-6 py-3 text-xs">
    <div className="flex items-center justify-between gap-2"><span>未完成的智能体清理</span><Button variant="outline" size="sm" disabled={!!pending} onClick={() => { setError(''); setReload((value) => value + 1) }}>刷新记录</Button></div>
    {jobs.map((job) => <div key={job.id} className="flex flex-wrap items-center justify-between gap-2">
      <span className="break-all">{label(job)} · {job.status} <span className="text-muted-foreground">{job.id}</span></span>
      {['failed', 'blocked'].includes(job.status) && <Button variant="outline" size="sm" disabled={!!pending} onClick={() => {
        setPending(job.id); setError('')
        void retryJob(job.id).then(onChanged).catch((failure: Error) => { setError(failure.message); onChanged() })
          .finally(() => { setPending(null); setReload((value) => value + 1) })
      }}>{pending === job.id ? '正在等待清理结果…' : '同步重试'}</Button>}
    </div>)}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>
}
function label(job: JobSummary): string {
  return job.result && typeof job.result === 'object' && !Array.isArray(job.result) && typeof job.result.agentId === 'string' ? job.result.agentId : '智能体'
}
