import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { MEMORY_LIMITS } from '@keiko/protocol'
import type { AgentInstructionsDocument, AgentSummary } from '@keiko/protocol/gateway'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { getAgentInstructions, updateAgentInstructions } from '../../models/gateway/api.js'
import { isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { Textarea } from '../../ui/textarea.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'

interface AgentInstructionsDialogProps {
  agent: AgentSummary
  onClose: () => void
}

/** 独立编辑固定 Agent 的 AGENTS.md；失败保留草稿，刷新须显式放弃修改，保存不自动重试。 */
export function AgentInstructionsDialog({ agent, onClose }: AgentInstructionsDialogProps) {
  const [initial, setInitial] = useState<AgentInstructionsDocument | null>(null)
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState(false)
  const mounted = useRef(false)
  const saving = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let disposed = false
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    setSaveError('')
    setInitial(null)
    getAgentInstructions(agent.id, controller.signal).then((document) => {
      if (disposed) return
      setInitial(document)
      setContent(document.content)
    }).catch((failure: Error) => {
      if (!disposed) setLoadError(failure.message)
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true; controller.abort() }
  }, [agent.id, reload])

  const dirty = initial !== null && content !== initial.content
  const bytes = new TextEncoder().encode(content).byteLength
  const tooLarge = bytes > MEMORY_LIMITS.profileFileBytes

  /** 携带读取版本提交原文；外部修改时保留输入，等待用户重新读取后合并。 */
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!initial || !dirty || tooLarge || loading || saving.current) return
    saving.current = true
    setPending(true)
    setSaveError('')
    try {
      const updated = await updateAgentInstructions(agent.id, { content, expectedRevision: initial.revision })
      if (!mounted.current) return
      setInitial(updated)
      setContent(updated.content)
      toast.success('默认工作约定已保存，后续新建或恢复的任务生效')
    } catch (failure) {
      if (!mounted.current) return
      const detail = failure as Error & { code?: string }
      const conflict = isVersionConflictError(detail)
      const message = conflict
        ? '文件已被其他编辑器修改，当前草稿已保留。请先复制需要保留的内容，再重新加载并合并。'
        : detail.code === 'TOOL_OUTCOME_UNKNOWN'
          ? '文件可能已经保存，但无法确认最终结果。当前草稿已保留，请重新加载核对。'
          : detail.message
      setSaveError(conflict ? `__CONFLICT__${message}` : message)
      toast.error(`保存失败：${message}`)
    } finally {
      saving.current = false
      if (mounted.current) setPending(false)
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !saving.current) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>默认工作约定 · {agent.name ?? agent.id}</DialogTitle>
        <DialogDescription>编辑此智能体的 AGENTS.md，约定任务处理方式与执行规则。同一智能体的所有会话共享，保存后无需重启。</DialogDescription>
      </DialogHeader>
      {loading ? <div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在加载工作约定…</div>
        : loadError ? <div role="alert" className="space-y-3 text-sm text-destructive">
          <p>加载工作约定失败：{loadError}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setReload((value) => value + 1)}>重新加载</Button>
        </div> : <form onSubmit={(event) => { void save(event) }} className="space-y-4">
          <label className="block space-y-2 text-xs">AGENTS.md
            <Textarea value={content} rows={18} disabled={pending} spellCheck={false}
              onChange={(event) => setContent(event.target.value)} className="resize-y font-mono text-xs leading-6"
              placeholder="填写此智能体处理任务时应遵守的默认工作约定，支持 Markdown。" />
          </label>
          <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
            <span>可留空；保存后在后续新建或恢复的任务中生效。</span>
            <span className={tooLarge ? 'text-destructive' : undefined}>{bytes.toLocaleString()} / {MEMORY_LIMITS.profileFileBytes.toLocaleString()} 字节</span>
          </div>
          {tooLarge && <p role="alert" className="text-xs text-destructive">文件不能超过 64 KiB，请精简内容后保存。</p>}
          {saveError.startsWith('__CONFLICT__')
            ? <VersionConflictBanner message={saveError.slice('__CONFLICT__'.length)} disabled={pending} onRefresh={() => setReload((value) => value + 1)} />
            : saveError && <p role="alert" className="text-xs leading-5 text-destructive">保存失败：{saveError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setReload((value) => value + 1)}>
              {dirty ? '放弃草稿并重新加载' : '重新加载'}
            </Button>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>关闭</Button>
            <Button type="submit" disabled={pending || !dirty || tooLarge}>
              {pending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}保存工作约定
            </Button>
          </DialogFooter>
        </form>}
    </DialogContent>
  </Dialog>
}
