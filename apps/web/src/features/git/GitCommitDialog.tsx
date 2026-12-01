import { useEffect, useRef, useState } from 'react'
import type { GitChanges, GitDirectoryInput } from '@keiko/protocol/gateway'
import { AlertCircle, CloudUpload, GitBranch, GitCommitHorizontal, Loader2, Sparkles, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { gatewayClient } from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'
import { Textarea } from '../../ui/textarea.js'

type GitAction = 'commit' | 'commit-push' | 'push'

/**
 * 提交与推送弹窗；改动摘要由文件变更侧栏传入，成功后由侧栏重新读取。
 * 留空提交信息时先用当前会话模型生成；提交或推送进行中不能关闭，单独生成可随关闭取消。
 */
export function GitCommitDialog({ location, changes, repositoryLabel, modelId, isRunning, onClose, onChanged }: {
  location: GitDirectoryInput
  changes: GitChanges
  /** 多文件夹场景下的目标仓库展示名，用于在标题与提示中区分不同仓库。 */
  repositoryLabel?: string
  /** 草稿使用的模型；已有会话由服务端读取会话模型。 */
  modelId?: string
  /** 当前会话仍有任务或排队输入时禁止写操作。 */
  isRunning: boolean
  onClose: () => void
  /** 提交或推送后（包括提交成功但推送失败）通知侧栏刷新。 */
  onChanged: () => void
}) {
  const [message, setMessage] = useState('')
  const [includeUnstaged, setIncludeUnstaged] = useState(true)
  const [remote, setRemote] = useState(changes.upstreamRemote ?? changes.remotes[0] ?? '')
  const [action, setAction] = useState<GitAction | null>(null)
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const generationRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; generationRef.current?.abort() }
  }, [])
  useEffect(() => {
    setRemote((current) => changes.remotes.includes(current) ? current : changes.upstreamRemote ?? changes.remotes[0] ?? '')
  }, [changes])

  const busy = action !== null || generating
  const commitFiles = includeUnstaged ? changes.totalFiles : changes.files.filter((file) => file.staged).length
  const untracked = includeUnstaged ? changes.files.filter((file) => file.untracked).length : 0
  const hasTarget = includeUnstaged ? changes.totalFiles > 0 : changes.hasStagedChanges
  const hasUpstream = Boolean(changes.upstream && changes.upstreamRemote)
  const hasPushTarget = hasUpstream || remote.length > 0
  const canCommit = !isRunning && !busy && hasTarget && !changes.hasConflicts
  const canCommitAndPush = canCommit && Boolean(changes.branch) && hasPushTarget
  const canPush = !isRunning && !busy && changes.hasHead && Boolean(changes.branch) && hasPushTarget
  const pushRemote = hasUpstream ? null : remote

  /** 弹窗已关闭时改用全局提示，避免结果静默丢失。 */
  const report = (text: string) => { if (mountedRef.current) setError(text); else toast.error(text) }

  const generate = async (): Promise<string | null> => {
    const controller = new AbortController()
    generationRef.current = controller
    setGenerating(true)
    try {
      const result = await gatewayClient.generateGitCommitMessage({
        ...location, includeUnstaged, ...(location.sessionId || !modelId ? {} : { modelId }),
      }, controller.signal)
      if (controller.signal.aborted) return null
      setMessage(result)
      return result
    } catch (cause) {
      if (!controller.signal.aborted) report(errorMessage(cause, '无法生成提交信息'))
      return null
    } finally {
      if (generationRef.current === controller) generationRef.current = null
      if (mountedRef.current) setGenerating(false)
    }
  }

  const handleGenerate = async () => {
    if (busyRef.current || !canCommit) return
    busyRef.current = true
    setError('')
    try { await generate() } finally { busyRef.current = false }
  }

  const commit = async (pushAfter: boolean) => {
    if (busyRef.current || !(pushAfter ? canCommitAndPush : canCommit)) return
    busyRef.current = true
    setAction(pushAfter ? 'commit-push' : 'commit')
    setError('')
    let committed: string | null = null
    let finished = false
    try {
      const text = message.trim() || (await generate())?.trim()
      if (!text) return
      const result = await gatewayClient.createGitCommit({ ...location, message: text, includeUnstaged })
      committed = result.shortHash
      const prefix = repositoryLabel ? `${repositoryLabel} ` : ''
      if (pushAfter) {
        const pushed = await gatewayClient.pushGitBranch({ ...location, remote: pushRemote })
        toast.success(`${prefix}已提交 ${result.shortHash} 并推送到 ${pushed.upstream}`)
      } else {
        toast.success(`${prefix}已提交 ${result.shortHash}`)
      }
      finished = true
    } catch (cause) {
      report(committed
        ? `已提交 ${committed}，但推送失败：${errorMessage(cause, '推送失败')}`
        : errorMessage(cause, '提交失败'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setAction(null)
      if (committed) {
        if (mountedRef.current) setMessage('')
        onChanged()
      }
      if (finished) onClose()
    }
  }

  const push = async () => {
    if (busyRef.current || !canPush) return
    busyRef.current = true
    setAction('push')
    setError('')
    let finished = false
    try {
      const result = await gatewayClient.pushGitBranch({ ...location, remote: pushRemote })
      const prefix = repositoryLabel ? `${repositoryLabel} ` : ''
      toast.success(`${prefix}已推送到 ${result.upstream}`)
      finished = true
    } catch (cause) {
      report(errorMessage(cause, '推送失败'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setAction(null)
      onChanged()
      if (finished) onClose()
    }
  }

  /** 提交或推送请求已发出时不能关闭；单独生成提交信息时关闭会取消生成。 */
  const close = () => {
    if (action) return
    generationRef.current?.abort()
    onClose()
  }

  const notice = noticeFor(changes, { isRunning, includeUnstaged })

  return <Dialog open onOpenChange={(open) => { if (!open) close() }}>
    <DialogContent className="flex max-h-[calc(100vh-3rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
      <DialogHeader className="flex-row items-center gap-2 space-y-0 border-b border-border py-3 pl-5 pr-12">
        <GitBranch aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {repositoryLabel && <Badge variant="default" className="shrink-0 rounded-md px-1.5 py-0 text-[11px]">{repositoryLabel}</Badge>}
            <DialogTitle className="min-w-0 flex-1 truncate text-[15px]">{changes.branch ?? 'HEAD'}</DialogTitle>
          </div>
          {repositoryLabel && <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={location.path}>{location.path}</p>}
        </div>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <DialogDescription>
          提交 {commitFiles} 个文件修改到 {changes.branch ?? 'HEAD'}{untracked ? `，其中 ${untracked} 个为未跟踪文件` : ''}
          {changes.truncated && includeUnstaged ? '（侧栏仅列出前 500 个）' : ''}。
        </DialogDescription>

        <div className="relative mt-4">
          <Textarea autoFocus aria-label="提交信息" rows={5} maxLength={10_000} value={message} disabled={busy}
            placeholder="提交信息（留空将用当前会话模型自动生成）" className="resize-y pr-10"
            onChange={(event) => setMessage(event.target.value)} />
          <IconButton aria-label="生成提交信息" tooltip="用当前会话模型生成提交信息" tooltipSide="left" size="icon-sm" className="absolute right-1.5 top-1.5"
            disabled={!canCommit} onClick={() => void handleGenerate()}>
            {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
          </IconButton>
        </div>

        <div className="mt-4 flex items-center gap-3 text-[13px]">
          <label className="flex min-w-0 flex-1 items-center gap-2">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={includeUnstaged} disabled={busy}
              onChange={(event) => setIncludeUnstaged(event.target.checked)} />
            包含未暂存的修改与未跟踪文件
          </label>
          <span className="flex shrink-0 gap-2 font-mono text-[12px] tabular-nums">
            <span className="text-success">+{changes.additions}</span><span className="text-destructive">−{changes.deletions}</span>
          </span>
        </div>

        {!hasUpstream && changes.remotes.length > 0 && <label className="mt-4 flex items-center gap-3 text-[13px]">
          <span className="shrink-0 text-muted-foreground">推送到远端</span>
          <select value={remote} disabled={busy} onChange={(event) => setRemote(event.target.value)}
            className="h-8 min-w-0 flex-1 rounded-[6px] border border-input bg-card px-2 text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {changes.remotes.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>}

        {notice && <InlineNotice message={notice.text} muted={notice.tone === 'muted'} />}
        {error && <InlineNotice message={error} />}

        <div className="mt-4 space-y-1 border-t border-border pt-3">
          <ActionButton icon={GitCommitHorizontal} label="提交修改" pendingLabel={generating ? '正在生成提交信息…' : '正在提交…'}
            pending={action === 'commit'} disabled={!canCommit} onClick={() => void commit(false)} />
          <ActionButton icon={CloudUpload} label="提交并推送" pendingLabel={generating ? '正在生成提交信息…' : '正在提交并推送…'}
            pending={action === 'commit-push'} disabled={!canCommitAndPush} onClick={() => void commit(true)} />
          <ActionButton icon={CloudUpload} label="推送" pendingLabel="正在推送…"
            pending={action === 'push'} disabled={!canPush} onClick={() => void push()} />
        </div>
      </div>
    </DialogContent>
  </Dialog>
}

function ActionButton({ icon: Icon, label, pendingLabel, pending, disabled, onClick }: {
  icon: LucideIcon
  label: string
  pendingLabel: string
  pending: boolean
  disabled: boolean
  onClick: () => void
}) {
  return <Button variant="ghost" className="h-10 w-full justify-start gap-3 px-3 text-[13px]" disabled={disabled} onClick={onClick}>
    {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />}
    {pending ? pendingLabel : label}
  </Button>
}

function InlineNotice({ message, muted = false }: { message: string; muted?: boolean }) {
  return <p role={muted ? undefined : 'alert'} className={`mt-3 flex items-start gap-2 text-[12px] ${muted ? 'text-muted-foreground' : 'text-destructive'}`}>
    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
    <span>{message}</span>
  </p>
}

/** 按优先级返回一条提示；阻止写操作的状态为 warning。 */
function noticeFor(changes: GitChanges, state: { isRunning: boolean; includeUnstaged: boolean }): { text: string; tone: 'warning' | 'muted' } | null {
  if (state.isRunning) return { text: '当前会话仍有任务执行或排队输入，结束后才能提交或推送。', tone: 'warning' }
  if (changes.hasConflicts) return { text: '存在未解决的冲突，请在终端处理后重试。', tone: 'warning' }
  if (!state.includeUnstaged && !changes.hasStagedChanges) return { text: '没有已暂存的修改；勾选上方选项可提交全部改动。', tone: 'muted' }
  if (!changes.upstream && !changes.remotes.length) return { text: '当前仓库没有配置远端，只能本地提交。', tone: 'muted' }
  if (!changes.branch) return { text: changes.hasHead ? '当前处于分离 HEAD，不能推送。' : '尚无提交，首次提交后才能推送。', tone: 'muted' }
  if (changes.behind) return { text: `本地落后远端 ${changes.behind} 个提交，推送前可能需要先拉取。`, tone: 'muted' }
  if (changes.ahead) return { text: `本地领先远端 ${changes.ahead} 个提交。`, tone: 'muted' }
  return null
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}
