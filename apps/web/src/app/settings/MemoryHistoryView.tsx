import React, { useEffect, useRef, useState } from 'react'
import type { HistoryFragment, MemoryRecallAudit, MemoryExplanation, MemoryFragment, RecallSearchResult } from '@keiko/protocol/gateway'
import { explainMemory, getMemoryRecallAudit, getMemoryFragment, searchMemory } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'

type Match = RecallSearchResult['matches'][number]
/** 管理下钻仅显示当前 Agent 有权原文，切换筛选/Agent 即取消旧请求。 */
export function MemoryHistoryView({ agentId }: { agentId: string }) {
  const [query, setQuery] = useState('')
  const [sources, setSources] = useState('all')
  const [sessionId, setSessionId] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [type, setType] = useState('')
  const [entity, setEntity] = useState('')
  const [auditRunId, setAuditRunId] = useState('')
  const [audit, setAudit] = useState<MemoryRecallAudit | null>(null)
  const [result, setResult] = useState<RecallSearchResult | null>(null)
  const [selected, setSelected] = useState<Match | null>(null)
  const [fragment, setFragment] = useState<MemoryFragment | HistoryFragment | null>(null)
  const [content, setContent] = useState('')
  const [explanation, setExplanation] = useState<MemoryExplanation | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    pending.current?.abort(); setResult(null); setSelected(null); setFragment(null); setContent(''); setExplanation(null); setProblem(''); setBusy(false); setAudit(null)
    return () => { pending.current?.abort() }
  }, [agentId, query, sources, sessionId, from, to, type, entity, auditRunId])

  const execute = async (action: (signal: AbortSignal) => Promise<void>) => {
    pending.current?.abort(); const controller = new AbortController(); pending.current = controller
    setBusy(true); setProblem('')
    try { await action(controller.signal) } catch (error) { if (!controller.signal.aborted) setProblem((error as Error).message) }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  const search = (cursor?: string) => void execute(async (signal) => {
    const loaded = await searchMemory(agentId, { query, ...(type ? { type: type as 'fact' | 'preference' | 'decision' | 'commitment' } : {}), ...(entity ? { entity } : {}), ...(sources !== 'all' ? { sources: [sources as 'files' | 'history'] } : {}),
      ...(sessionId ? { sessionId } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(cursor ? { cursor, sources: ['history'] } : {}) }, signal)
    if (signal.aborted) return
    setResult(cursor && result ? { ...loaded, matches: [...result.matches, ...loaded.matches].filter((match, index, all) => all.findIndex((other) => identity(other) === identity(match)) === index) } : loaded)
    if (!cursor) { setSelected(null); setFragment(null); setContent(''); setExplanation(null) }
  })
  const read = (match: Match, continuation = false) => void execute(async (signal) => {
    const location = match.source === 'history' ? { sourceRef: match.sourceRef } : { path: match.path }
    const loaded = await getMemoryFragment(agentId, { ...location, expectedRevision: match.revision,
      ...(continuation && fragment?.nextCursor ? { cursor: fragment.nextCursor } : match.source === 'file' ? { startLine: match.line } : {}) }, signal)
    if (signal.aborted) return
    setSelected(match); setFragment(loaded); setContent(continuation ? content + loaded.content : loaded.content); setExplanation(null)
  })
  const explain = () => { if (!selected) return; void execute(async (signal) => {
    const loaded = await explainMemory(agentId, { ...(selected.source === 'history' ? { sourceRef: selected.sourceRef } : { path: selected.path, startLine: selected.line }), expectedRevision: selected.revision }, signal)
    if (!signal.aborted) setExplanation(loaded)
  }) }

  return <div className="space-y-4 p-6">
    <p className="text-xs text-muted-foreground">历史只证明当时说过。先定位，再读取原文；助手回答与失败／取消任务不能证明用户确认或动作完成。</p>
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); search() }}>
      <div className="flex gap-2"><Input aria-label="召回关键词" placeholder="人名、型号、项目或当时原话" value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label="召回来源" className="rounded border bg-card px-2 text-xs" value={sources} onChange={(event) => setSources(event.target.value)}><option value="all">文件和历史</option><option value="files">记忆文件</option><option value="history">原始历史</option></select>
        <Button size="sm" disabled={busy || !query.trim()}>搜索</Button></div>
      <div className="flex gap-2"><Input aria-label="限定会话" placeholder="会话 ID（可选，仅历史）" value={sessionId} onChange={(event) => setSessionId(event.target.value)} />
        <Input aria-label="起始日期" type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        <Input aria-label="结束日期（不包含）" type="date" value={to} onChange={(event) => setTo(event.target.value)} /></div>
      <div className="flex gap-2"><Input aria-label="实体名称" placeholder="实体词（可选，字面匹配）" value={entity} onChange={(event) => setEntity(event.target.value)} /><select aria-label="结论类型" className="rounded border bg-card px-2 text-xs" value={type} onChange={(event) => setType(event.target.value)}><option value="">全部类型</option>{['fact', 'preference', 'decision', 'commitment'].map((value) => <option key={value} value={value}>{value}</option>)}</select></div>
    </form>
    <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void execute(async (signal) => { const loaded = await getMemoryRecallAudit(agentId, auditRunId, signal); if (!signal.aborted) setAudit(loaded) }) }}>
      <Input aria-label="召回诊断的 Run ID" placeholder="Run ID：核对实际检索、读取和回答引用" value={auditRunId} onChange={(event) => setAuditRunId(event.target.value)} />
      <Button size="sm" variant="outline" disabled={busy || !auditRunId.trim()}>查看使用记录</Button>
    </form>
    {audit && <div className="space-y-2 rounded border p-3 text-xs"><p>现有执行事实 · {audit.incomplete ? '覆盖不完整' : '当前可用范围'}；调用／引用次数不代表正确性。</p>{audit.calls.map((call) => <div key={call.toolCallId} className="break-all"><strong>{call.name} · {call.status} · {call.range}</strong><p>{call.query ? `查询：${call.query}；` : ''}命中 {call.hits.length}；实际读取 {call.reads.join('；') || '无'}{call.errorCode ? `；${call.errorCode}` : ''}</p>{call.coverage !== undefined && <p className="text-muted-foreground">实际覆盖：{JSON.stringify(call.coverage)}</p>}</div>)}{audit.answerReferences.map((entry) => <p key={entry.reference} className="break-all">回答引用：{entry.reference} · {entry.read ? '存在对应实际读取' : '未找到对应读取事实'}</p>)}</div>}
    {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
    {result && <>
      <p className="text-xs text-muted-foreground">本次扫描文件 {result.scanned.files} 个／{result.scanned.bytes} 字节；历史 {result.history?.sessions ?? 0} 会话／{result.history?.messages ?? 0} 消息／{result.history?.bytes ?? 0} 字节；排除 {result.history?.excluded ?? 0}，超大原文未覆盖 {result.history?.oversized ?? 0}。{result.incomplete ? '覆盖不完整。' : ''}{result.truncated ? '命中或响应已达上限。' : ''}无命中不能证明从未发生。</p>
      <div className="space-y-2">{result.matches.map((match) => <button key={identity(match)} disabled={busy} className="block w-full rounded border p-3 text-left text-xs hover:bg-secondary" onClick={() => read(match)}>
        <strong>{match.source === 'file' ? `${match.path.startsWith('memory/archive/') ? '归档' : '记忆文件'} · ${match.path}:${match.line} · ${match.evidence ?? 'uncertain'}` : `历史 · ${match.role === 'user' ? '用户' : '助手'} · ${match.createdAt} · ${match.runStatus}`}</strong>
        <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{match.excerpt}</p>
      </button>)}</div>
      {result.nextCursor && <Button variant="outline" size="sm" disabled={busy} onClick={() => search(result.nextCursor!)}>继续查历史</Button>}
    </>}
    {fragment && selected && <div className="space-y-2 rounded border p-3">
      <p className="text-xs">已读取原文 · revision {fragment.revision.slice(0, 12)}{fragment.complete ? ' · 完整' : ' · 有界段落'}。读取与引用均不代表结论正确。</p>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs leading-6">{content}</pre>
      <div className="flex gap-2">{fragment.nextCursor && <Button size="sm" variant="outline" disabled={busy} onClick={() => read(selected, true)}>同版本继续读取</Button>}
        <Button size="sm" variant="outline" disabled={busy} onClick={explain}>解释依据与时间</Button></div>
      {selected.source === 'history' && <p className="break-all text-[11px] text-muted-foreground">来源引用：{selected.sourceRef}</p>}
    </div>}
    {explanation && <div className="space-y-2 rounded border p-3 text-xs">
      <p>核对时间：{explanation.retrievedAt}；{explanation.incomplete ? '解释覆盖不完整' : '当前段落核对完成'}</p>
      {explanation.evidence.map((item, index) => <div key={index}><strong>{item.title} · {item.type ?? '类型未知'} · {item.status}</strong><p>适用：{item.applicability ?? '未记录'}；事件：{item.eventTime ?? '未知'}；确认：{item.confirmedAt ?? '未知'}；有效至：{item.validUntil ?? '未知'}</p>{!item.references.length && <p>人工维护或来源未记录。</p>}</div>)}
      {explanation.sources.map((source) => <p key={source.reference} className="break-all">{source.available ? '原文当前可核对' : `依据当前不可读取（${source.reason}）`} · {source.reference}</p>)}
    </div>}
  </div>
}
function identity(match: Match): string { return match.source === 'history' ? match.sourceRef : `${match.path}:${match.revision}:${match.line}` }
