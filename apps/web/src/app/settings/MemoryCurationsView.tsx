import React, { useEffect, useRef, useState } from 'react'
import { createUuid } from '../../ui/uuid.js'
import type { CreateCurationInput, CurationControlSummary, CurationJobSummary, CurationPreview } from '@keiko/protocol/gateway'
import { applyMemoryCuration, createMemoryCuration, getMemoryHistory, listMemoryCurations, previewMemoryCuration, rebaselineMemoryCurations, updateMemoryCuration } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'

/** 草稿按需刷新，全文并列审核；接受按文件执行，冲突不自动覆盖或重放。 */
export function MemoryCurationsView({ agentId, onSaved, onEdit }: { agentId: string; onSaved: () => void; onEdit: (path: string, content: string) => void }) {
  const [jobs, setJobs] = useState<CurationJobSummary[]>([])
  const [control, setControl] = useState<CurationControlSummary | null>(null)
  const [preview, setPreview] = useState<CurationPreview | null>(null)
  const [mode, setMode] = useState<CreateCurationInput['mode']>('record')
  const [sessionId, setSessionId] = useState('')
  const [query, setQuery] = useState('')
  const [paths, setPaths] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [sourceText, setSourceText] = useState('')
  const [sourceNext, setSourceNext] = useState<{ reference: string; revision: string; cursor: string } | null>(null)
  const [reload, setReload] = useState(0)
  const lifecycle = useRef<AbortController | null>(null)
  const pending = useRef<AbortController | null>(null)
  const poll = useRef<AbortController | null>(null)
  const activeJob = useRef<string | null>(null)
  useEffect(() => {
    const controller = new AbortController(); lifecycle.current = controller
    if (reload === 0) {
      setJobs([]); setControl(null); setPreview(null); setSourceText(''); setProblem(''); setBusy(false); activeJob.current = null
    }
    const refresh = async () => {
      poll.current?.abort(); const request = new AbortController(); poll.current = request
      try {
        const loaded = await listMemoryCurations(agentId, request.signal)
        if (request.signal.aborted || controller.signal.aborted) return
        setJobs(loaded.jobs); setControl(loaded.control)
        if (activeJob.current && loaded.jobs.some((job) => job.id === activeJob.current && ['stale', 'cancelled', 'failed', 'interrupted'].includes(job.status))) { activeJob.current = null; setPreview(null); setSourceText(''); setSourceNext(null) }
      } catch (error) { if (!request.signal.aborted && !controller.signal.aborted) setProblem((error as Error).message) }
    }
    void refresh()
    return () => { controller.abort(); pending.current?.abort(); poll.current?.abort() }
  }, [agentId, reload])

  useEffect(() => { pending.current?.abort(); setBusy(false); return () => { pending.current?.abort() } }, [mode, query, paths, sessionId, from, to])

  const execute = async (action: (signal: AbortSignal) => Promise<void>) => {
    if (busy) return
    const controller = new AbortController(); pending.current = controller; const parent = lifecycle.current
    setBusy(true); setProblem('')
    try { await action(controller.signal); if (controller.signal.aborted || parent?.signal.aborted) return
      const loaded = await listMemoryCurations(agentId, controller.signal)
      if (!controller.signal.aborted && !parent?.signal.aborted) { setJobs(loaded.jobs); setControl(loaded.control) }
    } catch (error) { if (!controller.signal.aborted && !parent?.signal.aborted) { setProblem(`${(error as Error).message}；结果未知时请刷新核对，勿直接重放。`); setPreview(null); activeJob.current = null } }
    finally { if (!controller.signal.aborted && !parent?.signal.aborted) setBusy(false) }
  }
  const show = (job: CurationJobSummary) => void execute(async (signal) => {
    const loaded = await previewMemoryCuration(agentId, job.id, signal)
    if (!signal.aborted) { activeJob.current = job.id; setPreview(loaded); setSourceText(''); setSourceNext(null) }
  })
  const readSource = (reference: string, continuation = false) => void execute(async (signal) => {
    const loaded = await getMemoryHistory(agentId, { sourceRef: reference, ...(continuation && sourceNext ? { expectedRevision: sourceNext.revision, cursor: sourceNext.cursor } : {}) }, signal)
    if (!signal.aborted) { setSourceText(continuation ? sourceText + loaded.content : loaded.content); setSourceNext(loaded.nextCursor ? { reference, revision: loaded.revision, cursor: loaded.nextCursor } : null) }
  })

  return <div className="space-y-4 p-6 text-xs">
    <p className="text-muted-foreground">模型只生成候选。接受后对当前 Agent 全部会话及已授权渠道生效；历史推导和语义保留需核对来源及全文。遗忘不删除原始聊天，也不保证查尽同义副本。</p>
    <div className="flex flex-wrap items-center gap-3 rounded border p-3"><span>自动整理：{control?.state ?? '读取中'}{control?.reason ? ` · ${control.reason}` : ''} · 今日已调用 {control?.dailyCalls ?? 0}/3 次 · 上批排除／跳过 {control?.lastSkippedMessages ?? 0} 条</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setReload((value) => value + 1)}>刷新</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void execute(async (signal) => { await rebaselineMemoryCurations(agentId, signal); if (!signal.aborted) { setPreview(null); activeJob.current = null } })}>从现在继续</Button></div>
    <p className="text-muted-foreground">“从现在继续”会废止旧草稿，放弃尚未整理的旧输入。普通编辑／删除也会建立新起点；外部编辑会暂停。失败、中断或取消的未消费批次不会自动重提，可主动重建起点。</p>
    <form className="space-y-2 rounded border p-3" onSubmit={(event) => {
      event.preventDefault(); void execute(async (signal) => {
        const job = await createMemoryCuration(agentId, { requestId: createUuid(), mode, ...(query.trim() ? { query: query.trim() } : {}),
          ...(sessionId.trim() ? { sessionId: sessionId.trim() } : {}), ...(paths.trim() ? { paths: paths.split(',').map((path) => path.trim()).filter(Boolean) } : {}),
          ...(from ? { from } : {}), ...(to ? { to } : {}) }, signal)
        if (!signal.aborted) { activeJob.current = job.id; setPreview(null) }
      })
    }}>
      <div className="flex gap-2"><select aria-label="整理类型" value={mode} onChange={(event) => setMode(event.target.value as CreateCurationInput['mode'])} className="rounded border bg-card px-2"><option value="record">从历史生成记录</option><option value="refine">精简／归档</option><option value="forget">遗忘影响清单</option></select>
        <Input aria-label="整理主题" placeholder={mode === 'forget' ? '明确要移除的词或内容（必填）' : '筛选关键词／整理要求（可选）'} value={query} onChange={(event) => setQuery(event.target.value)} /></div>
      <Input aria-label="整理目标文件" placeholder="完整文件路径，逗号分隔；默认 MEMORY.md，遗忘默认查找全部合法文件" value={paths} onChange={(event) => setPaths(event.target.value)} />
      {mode === 'record' && <div className="flex gap-2"><Input aria-label="整理会话 ID" placeholder="会话 ID（可选）" value={sessionId} onChange={(event) => setSessionId(event.target.value)} /><Input aria-label="整理起始日期" type="date" value={from} onChange={(event) => setFrom(event.target.value)} /><Input aria-label="整理结束日期（不含）" type="date" value={to} onChange={(event) => setTo(event.target.value)} /></div>}
      <p className="text-muted-foreground">主动选择旧历史可能再次提出曾移除内容。归档先保存再修改原文件；遗忘不创建正文备份。生成遗忘清单时会先废止旧草稿并从现在建立来源起点；生成上限为完整输入 64 KiB、5 个目标。</p>
      <Button size="sm" disabled={busy || mode === 'forget' && !query.trim()}>生成审核草稿</Button>
    </form>
    {problem && <p role="alert" className="text-destructive">{problem}</p>}
    <div className="space-y-2">{jobs.map((job) => <div key={job.id} className="flex flex-wrap items-center gap-2 rounded border p-3">
      <span className="min-w-0 flex-1 break-all">{job.automatic ? '自动' : '显式'} · {job.status} · {job.createdAt} · {job.coverage.messages} 条来源{job.coverage.incomplete ? '（覆盖不完整）' : ''}{job.errorCode ? ` · ${job.errorCode}` : ''}<br />{job.candidates.map((candidate) => `${candidate.path}：${candidate.status}`).join('；') || '暂无候选'} · 用量 {job.usage ? `${job.usage.input}/${job.usage.output}` : '未知'}</span>
      <Button size="sm" variant="outline" disabled={busy || job.status !== 'ready' || !job.candidates.some((candidate) => candidate.status !== 'discarded')} onClick={() => show(job)}>查看完整差异</Button>
      {['queued', 'generating'].includes(job.status) ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void execute(async (signal) => { await updateMemoryCuration(agentId, job.id, 'cancel', job.revision, signal) })}>取消</Button> :
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void execute(async (signal) => { await updateMemoryCuration(agentId, job.id, 'discard', job.revision, signal); if (!signal.aborted) { setPreview(null); activeJob.current = null } })}>丢弃未接受项</Button>}
    </div>)}</div>
    {preview && <div className="space-y-4">
      <p>审核任务 {preview.job.id}；时间按 {preview.job.timeZone} 固化。多文件独立保存，部分完成会逐项显示。</p>
      {preview.candidates.map(({ candidate, before, after }) => <section key={candidate.index} className="space-y-2 rounded border p-3">
        <div className="flex items-center justify-between gap-2"><strong>{candidate.path} · {candidate.action} · {candidate.status}</strong>
          <Button size="sm" disabled={busy || candidate.status !== 'pending'} onClick={() => void execute(async (signal) => {
            const loaded = await applyMemoryCuration(agentId, preview.job.id, { expectedRevision: preview.job.revision, indices: [candidate.index] }, signal)
            if (!signal.aborted) { setPreview(loaded); onSaved() }
          })}>接受此文件{candidate.action === 'delete' ? '删除' : '修改'}</Button></div>
        <p>{candidate.reason}{candidate.errorCode ? ` · ${candidate.errorCode}` : ''}</p>
        {candidate.action === 'write' && candidate.status === 'pending' && <Button size="sm" variant="outline" disabled={busy} onClick={() => onEdit(candidate.path, after)}>转为人工编辑</Button>}
        <div className="grid gap-3 lg:grid-cols-2"><div><p className="mb-1 text-muted-foreground">当前全文</p><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-secondary/30 p-3 leading-6">{before || '（不存在或空）'}</pre></div><div><p className="mb-1 text-muted-foreground">接受后的全文</p><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-secondary/30 p-3 leading-6">{after || '（删除或空）'}</pre></div></div>
        {candidate.references.map((reference) => <Button key={reference} size="sm" variant="outline" disabled={busy} onClick={() => readSource(reference)}>读取依据 {preview.job.sources.findIndex((source) => source.sourceRef === reference) + 1}</Button>)}
      </section>)}
      {sourceText && <div className="rounded border p-3"><p>实际读取的原始依据</p><pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words leading-6">{sourceText}</pre>{sourceNext && <Button size="sm" variant="outline" disabled={busy} onClick={() => readSource(sourceNext.reference, true)}>继续读原文</Button>}</div>}
    </div>}
  </div>
}
