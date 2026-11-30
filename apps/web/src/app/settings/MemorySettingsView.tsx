import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentSummary, MemoryDocumentSummary, MemoryInfo } from '@keiko/protocol/gateway'
import { MEMORY_LIMITS, RESIDENT_MEMORY_PATHS } from '@keiko/protocol'
import { Brain, FileText, Loader2, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  deleteMemoryDocument, getMemoryDocument, getMemoryInfo, listMemoryDocuments, writeMemoryDocument,
} from '../../models/gateway/api.js'
import { isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Button } from '../../ui/button.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Textarea } from '../../ui/textarea.js'
import { MemoryHistoryView } from './MemoryHistoryView.js'
import { MemoryCurationsView } from './MemoryCurationsView.js'

/** 设置页只接收 Agent 摘要，正文与 revision 始终从当前鉴权 Gateway 读取。 */
export interface MemorySettingsViewProps {
  agents: readonly AgentSummary[]
  searchQuery?: string
}

const SUMMARY_TEMPLATE = '# MEMORY\n\nKeep it tight — 只保存长期有效的事实、偏好、决策和承诺；详细背景放入 memory/ 详情文件。\n'

/** 按 Agent 管理始终启用的记忆，版本冲突保留草稿，删除源文件须明确选择。 */
export function MemorySettingsView({ agents, searchQuery = '' }: MemorySettingsViewProps) {
  const [selectedAgentId, setSelectedAgentId] = useState(agents[0]?.id ?? '')
  const agentId = agents.find((agent) => agent.id === selectedAgentId)?.id ?? agents[0]?.id ?? ''
  const [tab, setTab] = useState<'files' | 'history' | 'curations'>('files')
  const currentAgent = useRef(agentId)
  currentAgent.current = agentId
  const [info, setInfo] = useState<MemoryInfo | null>(null)
  const [documents, setDocuments] = useState<MemoryDocumentSummary[]>([])
  const [selectedPath, setSelectedPath] = useState('MEMORY.md')
  const [content, setContent] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [revision, setRevision] = useState<string | null | undefined>(undefined)
  const [newPath, setNewPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const editorDraft = useRef<{ agentId: string; path: string; content: string } | null>(null)
  const mounted = useRef(true)
  const dirty = content !== savedContent

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    editorDraft.current = null
    setSelectedPath('MEMORY.md')
    setContent('')
    setSavedContent('')
    setRevision(undefined)
    setProblem(null)
  }, [agentId])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setInfo(null)
    setDocuments([])
    if (!agentId) return
    Promise.all([getMemoryInfo(agentId, controller.signal), listMemoryDocuments(agentId, controller.signal)])
      .then(([loadedInfo, loadedDocuments]) => {
        if (!active) return
        setInfo(loadedInfo)
        setDocuments(loadedDocuments)
      })
      .catch((error: Error) => { if (active) setProblem(error.message) })
    return () => { active = false; controller.abort() }
  }, [agentId, reload])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    setRevision(undefined)
    setLoading(true)
    if (!agentId) { setLoading(false); return }
    getMemoryDocument(agentId, selectedPath, controller.signal)
      .then((document) => {
        if (!active) return
        const draft = editorDraft.current
        setContent(draft?.agentId === agentId && draft.path === selectedPath ? draft.content : document.content)
        editorDraft.current = null
        setSavedContent(document.content)
        setRevision(document.revision)
      })
      .catch((error: Error & { code?: string }) => {
        if (!active) return
        if (error.code === 'MEMORY_NOT_FOUND') {
          const initial = selectedPath === 'MEMORY.md' ? SUMMARY_TEMPLATE : ''
          const draft = editorDraft.current
          setContent(draft?.agentId === agentId && draft.path === selectedPath ? draft.content : initial)
          editorDraft.current = null
          setSavedContent(initial)
          setRevision(null)
        } else {
          setContent('')
          setSavedContent('')
          setProblem(error.message)
        }
      })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false; controller.abort() }
  }, [agentId, selectedPath, reload])

  const paths = useMemo(() => [...new Set<string>([
    ...RESIDENT_MEMORY_PATHS, ...documents.map((document) => document.path), selectedPath,
  ])].filter((entry) => entry.toLowerCase().includes(searchQuery.trim().toLowerCase())), [documents, selectedPath, searchQuery])
  const bytes = new TextEncoder().encode(content).byteLength
  const resident = RESIDENT_MEMORY_PATHS.some((entry) => entry === selectedPath)
  const limit = selectedPath === 'MEMORY.md' ? MEMORY_LIMITS.summaryBytes
    : resident ? MEMORY_LIMITS.indexBytes : MEMORY_LIMITS.detailBytes
  const residentBytes = documents.filter((document) => document.resident).reduce((total, document) => total + document.bytes, 0)

  const canNavigate = () => {
    if (busy || loading) return false
    if (dirty) { toast.info('有未保存的修改，请先保存或重新加载'); return false }
    return true
  }

  const refreshDocuments = async () => {
    const loaded = await listMemoryDocuments(agentId)
    if (mounted.current && currentAgent.current === agentId) setDocuments(loaded)
  }

  const runAction = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setProblem(null)
    try {
      await action()
    } catch (error) {
      if (!mounted.current || currentAgent.current !== agentId) return
      const detail = error as Error & { code?: string }
      const conflict = isVersionConflictError(detail)
      const message = conflict
        ? '文件已被其他会话或编辑器修改。当前草稿已保留，请复制需要的内容，再重新加载。'
        : detail.message
      setProblem(conflict ? `__CONFLICT__${message}` : message)
      toast.error(message)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const save = () => {
    if (revision === undefined || bytes > limit) return
    void runAction(async () => {
      const result = await writeMemoryDocument(agentId, { path: selectedPath, content, expectedRevision: revision })
      if (!mounted.current || currentAgent.current !== agentId) return
      setRevision(result.revision)
      setSavedContent(content)
      toast.success('记忆已保存，后续新任务采用新内容')
      await refreshDocuments()
    })
  }

  const remove = () => {
    if (!revision || !window.confirm(`删除 ${selectedPath}？其他文件中的摘要、引用和会话历史需分别清理。`)) return
    void runAction(async () => {
      await deleteMemoryDocument(agentId, selectedPath, revision)
      if (!mounted.current || currentAgent.current !== agentId) return
      const initial = selectedPath === 'MEMORY.md' ? SUMMARY_TEMPLATE : ''
      setRevision(null)
      setContent(initial)
      setSavedContent(initial)
      toast.success('源文件已删除')
      await refreshDocuments()
    })
  }

  if (!agents.length) return <div className="p-8 text-sm text-muted-foreground">暂无可管理的 Agent</div>

  return (
    <>
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-border bg-background/40">
        <div className="space-y-3 border-b border-border p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Brain className="h-4 w-4" />Agent 记忆</h2>
          <label className="block text-xs text-muted-foreground" htmlFor="memory-agent">选择 Agent</label>
          <select id="memory-agent" value={agentId} disabled={busy || loading}
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            onChange={(event) => { if (canNavigate()) setSelectedAgentId(event.target.value) }}>
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name ?? agent.id}</option>)}
          </select>
          <p className="text-xs leading-5 text-muted-foreground">记忆对这个 Agent 的全部会话和已授权渠道生效。</p>
        </div>
        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2" aria-label="记忆文件">
          {paths.map((entry) => {
            const document = documents.find((item) => item.path === entry)
            return (
              <button key={entry} type="button" disabled={busy || loading}
                aria-current={entry === selectedPath ? 'page' : undefined}
                onClick={() => { if (entry !== selectedPath && canNavigate()) { setSelectedPath(entry); setTab('files'); setProblem(null) } }}
                className={`w-full rounded-md px-3 py-2 text-left text-xs ${entry === selectedPath ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-secondary'}`}>
                <span className="flex items-start gap-2"><FileText className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="break-all">{entry}</span></span>
                <span className="mt-1 block pl-5 text-[11px] opacity-75">{document ? `${document.bytes.toLocaleString()} 字节` : '未创建'} · {RESIDENT_MEMORY_PATHS.some((item) => item === entry) ? '全量注入' : '按需读取'}</span>
              </button>
            )
          })}
        </nav>
        <form className="space-y-2 border-t border-border p-3" onSubmit={(event) => {
          event.preventDefault()
          const raw = newPath.trim()
          const target = RESIDENT_MEMORY_PATHS.find((entry) => entry.toLowerCase() === raw.toLowerCase()) ?? raw
          if (!target || !canNavigate()) return
          setSelectedPath(target)
          setTab('files')
          setNewPath('')
          setProblem(null)
        }}>
          <Input aria-label="新记忆文件相对路径" placeholder="memory/people/姓名.md" value={newPath}
            disabled={busy || loading} onChange={(event) => setNewPath(event.target.value)} className="text-xs" />
          <Button type="submit" variant="outline" size="sm" disabled={!newPath.trim() || busy || loading} className="w-full gap-1">
            <Plus className="h-3 w-3" />新建记忆文件
          </Button>
          <p className="text-[11px] leading-4 text-muted-foreground">支持 memory/日期.md、people／groups 详情及 archive/日期-名称.md。</p>
        </form>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="space-y-3 border-b border-border px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold">Agent 记忆</h2>
              <p className="mt-1 text-xs text-muted-foreground">记忆始终启用，支持文件记忆、历史召回和整理草稿；草稿审核后才写入。</p>
            </div>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            USER 记录你是谁，IDENTITY 定义 Agent 身份，SOUL 定义语气，AGENTS 保存工作规则；这些档案在 Agent 目录维护。
          </p>
          <p className="text-xs text-muted-foreground">已保存的常驻记忆：{formatBytes(residentBytes)} / 16 KiB；约 {Math.ceil(residentBytes / 3).toLocaleString()} token（估算，目标 4,096）</p>
        </div>
        <p className="border-b border-border px-6 py-3 text-xs text-muted-foreground">后台每小时检查新增本地输入，每日最多生成 3 次审核草稿；日记时区跟随应用：{info?.timeZone ?? '尚未读取'}。</p>
        <nav aria-label="记忆管理功能" className="flex gap-2 border-b border-border px-6 py-2">
          {([['files', '文件'], ['history', '召回与解释'], ['curations', '整理与遗忘']] as const).map(([value, label]) => <Button key={value} size="sm" variant={tab === value ? 'default' : 'ghost'} disabled={busy || loading}
            onClick={() => { if (canNavigate()) setTab(value) }}>{label}</Button>)}
        </nav>
        {tab === 'history' ? <div className="min-h-0 flex-1 overflow-auto"><MemoryHistoryView key={agentId} agentId={agentId} /></div>
          : tab === 'curations' ? <div className="min-h-0 flex-1 overflow-auto"><MemoryCurationsView key={agentId} agentId={agentId} onSaved={() => { void refreshDocuments() }} onEdit={(path, text) => { editorDraft.current = { agentId, path, content: text }; setSelectedPath(path); setTab('files'); setReload((value) => value + 1); toast.info('已转为人工编辑；保存会废止原审核草稿') }} /></div>
          : <>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-3">
          <div className="min-w-0">
            <h3 className="break-all font-mono text-xs">{selectedPath}{dirty ? ' · 未保存' : ''}</h3>
            <p className={`mt-1 text-xs ${bytes > limit ? 'text-destructive' : 'text-muted-foreground'}`}>
              {formatBytes(bytes)} / {formatBytes(limit)} · {resident ? '每个新任务全量注入' : '按需检索和读取'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <IconButton aria-label="重新加载，放弃未保存修改" tooltip="重新加载，放弃未保存修改" size="icon-sm"
              disabled={busy || loading} onClick={() => { setProblem(null); setReload((value) => value + 1) }}><RefreshCw className="h-3.5 w-3.5" /></IconButton>
            <Button variant="outline" size="sm" disabled={busy || loading || !revision} onClick={remove} className="gap-1 text-destructive">
              <Trash2 className="h-3.5 w-3.5" />删除文件
            </Button>
            <Button size="sm" disabled={busy || loading || revision === undefined || bytes > limit || (!dirty && revision !== null)} onClick={save} className="gap-1">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}保存
            </Button>
          </div>
        </div>
        {problem && (problem.startsWith('__CONFLICT__')
          ? <div className="border-b border-border px-6 py-3"><VersionConflictBanner message={problem.slice('__CONFLICT__'.length)} disabled={busy || loading} onRefresh={() => { setProblem(null); setReload((value) => value + 1) }} /></div>
          : <div role="alert" className="border-b border-destructive/20 bg-destructive/5 px-6 py-3 text-xs leading-5 text-destructive">{problem}</div>)}
        <div className="min-h-0 flex-1 p-4">
          {loading ? <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取记忆…</div> :
            <Textarea aria-label={`${selectedPath} 内容`} value={content} disabled={busy || revision === undefined}
              onChange={(event) => setContent(event.target.value)} spellCheck={false}
              className="h-full min-h-[200px] resize-none font-mono text-[13px] leading-6" />}
        </div>
        </>}
      </section>
    </>
  )
}

function formatBytes(value: number): string {
  return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KiB`
}
