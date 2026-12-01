import { useEffect, useRef, useState } from 'react'
import type { DirectoryAccessContext, GitChanges } from '@keiko/protocol/gateway'
import { AlertCircle, CheckCircle2, CloudUpload, GitBranch, GitCommitHorizontal, Loader2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { gatewayClient } from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { IconButton } from '../../ui/icon-button.js'
import { Textarea } from '../../ui/textarea.js'

/** 参与多仓库批量提交与推送的单个仓库上下文。 */
export interface BatchGitRepositoryItem {
  readonly path: string
  readonly label: string
  readonly badge?: string
  readonly changes: GitChanges
}

type BatchAction = 'commit' | 'commit-push'
type RepoRunStatus = 'idle' | 'generating' | 'committing' | 'pushing' | 'done' | 'error'

interface RepoDraftState {
  checked: boolean
  message: string
  includeUnstaged: boolean
  remote: string
  status: RepoRunStatus
  resultText: string
}

/**
 * 多仓库批量提交与推送弹窗。
 * 每个仓库保持独立提交信息与独立执行结果，按仓库顺序调用现有单仓写接口；
 * 单个仓库失败时保留现场并继续处理其余仓库，已成功提交的仓库立即触发侧栏刷新。
 */
export function GitBatchCommitDialog({ agentId, access, repositories, modelId, isRunning, onClose, onChanged }: {
  agentId: string
  access: DirectoryAccessContext
  /** 仅包含 `repository === 'root'` 的项目文件夹。 */
  repositories: readonly BatchGitRepositoryItem[]
  /** 草稿生成提交信息使用的模型；已有会话由服务端读取会话模型。 */
  modelId?: string
  /** 当前会话仍有任务或排队输入时禁止写操作。 */
  isRunning: boolean
  onClose: () => void
  /** 任意仓库提交或推送后通知侧栏刷新。 */
  onChanged: () => void
}) {
  const [drafts, setDrafts] = useState<Record<string, RepoDraftState>>(() => createInitialDrafts(repositories))
  const [action, setAction] = useState<BatchAction | null>(null)
  const [generatingAll, setGeneratingAll] = useState(false)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const controllersRef = useRef(new Map<string, AbortController>())

  useEffect(() => {
    mountedRef.current = true
    const controllers = controllersRef.current
    return () => {
      mountedRef.current = false
      for (const controller of controllers.values()) controller.abort()
      controllers.clear()
    }
  }, [])

  // 外部刷新导致仓库列表变化时，补充新仓库默认草稿并修正已失效的远端选项，保留用户已有输入与执行结果。
  useEffect(() => {
    setDrafts((current) => {
      const next: Record<string, RepoDraftState> = {}
      for (const repo of repositories) {
        const existing = current[repo.path]
        if (existing) {
          const validRemote = repo.changes.remotes.includes(existing.remote)
            ? existing.remote
            : repo.changes.upstreamRemote ?? repo.changes.remotes[0] ?? ''
          next[repo.path] = existing.remote === validRemote ? existing : { ...existing, remote: validRemote }
        } else {
          next[repo.path] = createRepoDraft(repo)
        }
      }
      return next
    })
  }, [repositories])

  const updateDraft = (path: string, patch: Partial<RepoDraftState>) => {
    if (!mountedRef.current) return
    setDrafts((current) => {
      const existing = current[path]
      if (!existing) return current
      return { ...current, [path]: { ...existing, ...patch } }
    })
  }

  const getCommitTargetCount = (repo: BatchGitRepositoryItem, draft: RepoDraftState): number => (
    draft.includeUnstaged ? repo.changes.totalFiles : repo.changes.files.filter((file) => file.staged).length
  )

  const getDisabledReason = (repo: BatchGitRepositoryItem, draft: RepoDraftState): string | null => {
    if (repo.changes.hasConflicts) return '存在未解决冲突，请在终端处理后再提交。'
    if (repo.changes.totalFiles === 0) return '当前没有未提交的改动。'
    if (!draft.includeUnstaged && !repo.changes.hasStagedChanges) return '没有已暂存的修改；勾选下方选项可提交全部改动。'
    return null
  }

  const selectedRepos = repositories.filter((repo) => {
    const draft = drafts[repo.path]
    if (!draft || !draft.checked || draft.status === 'done') return false
    return getDisabledReason(repo, draft) === null
  })

  const anyGenerating = generatingAll || Object.values(drafts).some((item) => item.status === 'generating')
  const busy = action !== null || anyGenerating
  const canExecute = !isRunning && !busy && selectedRepos.length > 0

  const generateForRepo = async (repo: BatchGitRepositoryItem, includeUnstaged: boolean): Promise<string | null> => {
    const previous = controllersRef.current.get(repo.path)
    previous?.abort()
    const controller = new AbortController()
    controllersRef.current.set(repo.path, controller)
    updateDraft(repo.path, { status: 'generating', resultText: '' })
    try {
      const generated = await gatewayClient.generateGitCommitMessage({
        agentId,
        path: repo.path,
        ...access,
        includeUnstaged,
        ...(access.sessionId || !modelId ? {} : { modelId }),
      }, controller.signal)
      if (controller.signal.aborted) return null
      updateDraft(repo.path, { message: generated, status: 'idle', resultText: '' })
      return generated
    } catch (cause) {
      if (!controller.signal.aborted) {
        updateDraft(repo.path, { status: 'error', resultText: errorMessage(cause, '无法生成提交信息') })
      }
      return null
    } finally {
      if (controllersRef.current.get(repo.path) === controller) {
        controllersRef.current.delete(repo.path)
      }
    }
  }

  const handleGenerateOne = async (repo: BatchGitRepositoryItem) => {
    const draft = drafts[repo.path]
    if (!draft || busyRef.current || isRunning || getDisabledReason(repo, draft)) return
    busyRef.current = true
    try {
      await generateForRepo(repo, draft.includeUnstaged)
    } finally {
      busyRef.current = false
    }
  }

  const handleGenerateAll = async () => {
    if (busyRef.current || !canExecute) return
    busyRef.current = true
    setGeneratingAll(true)
    try {
      for (const repo of selectedRepos) {
        const draft = drafts[repo.path]
        if (!draft || !mountedRef.current) break
        await generateForRepo(repo, draft.includeUnstaged)
      }
    } finally {
      busyRef.current = false
      if (mountedRef.current) setGeneratingAll(false)
    }
  }

  const runBatch = async (pushAfter: boolean) => {
    if (busyRef.current || !canExecute) return
    busyRef.current = true
    setAction(pushAfter ? 'commit-push' : 'commit')
    const snapshot = selectedRepos.map((repo) => ({ repo, draft: drafts[repo.path]! }))
    let succeeded = 0
    let failed = 0
    let anyMutated = false

    try {
      for (const { repo, draft } of snapshot) {
        if (!mountedRef.current) break
        let text = draft.message.trim()
        if (!text) {
          const generated = await generateForRepo(repo, draft.includeUnstaged)
          text = generated?.trim() ?? ''
          if (!text) {
            failed += 1
            continue
          }
        }

        updateDraft(repo.path, { status: 'committing', resultText: '' })
        let committedHash: string | null = null
        try {
          const committed = await gatewayClient.createGitCommit({
            agentId,
            path: repo.path,
            ...access,
            message: text,
            includeUnstaged: draft.includeUnstaged,
          })
          committedHash = committed.shortHash
          anyMutated = true

          const hasUpstream = Boolean(repo.changes.upstream && repo.changes.upstreamRemote)
          const pushRemote = hasUpstream ? null : draft.remote || null
          const canPushRepo = Boolean(repo.changes.branch) && (hasUpstream || Boolean(pushRemote))

          if (pushAfter && canPushRepo) {
            updateDraft(repo.path, { status: 'pushing', resultText: `已提交 ${committed.shortHash}，正在推送…` })
            const pushed = await gatewayClient.pushGitBranch({
              agentId,
              path: repo.path,
              ...access,
              remote: pushRemote,
            })
            updateDraft(repo.path, {
              checked: false,
              message: '',
              status: 'done',
              resultText: `已提交 ${committed.shortHash} 并推送到 ${pushed.upstream}`,
            })
          } else {
            const suffix = pushAfter ? '（无远端或处于分离 HEAD，未推送）' : ''
            updateDraft(repo.path, {
              checked: false,
              message: '',
              status: 'done',
              resultText: `已本地提交 ${committed.shortHash}${suffix}`,
            })
          }
          succeeded += 1
        } catch (cause) {
          failed += 1
          const detail = errorMessage(cause, committedHash ? '推送失败' : '提交失败')
          updateDraft(repo.path, {
            checked: !committedHash,
            status: 'error',
            resultText: committedHash ? `已提交 ${committedHash}，但推送失败：${detail}` : detail,
          })
        }
      }
    } finally {
      busyRef.current = false
      if (mountedRef.current) setAction(null)
      if (anyMutated) onChanged()
      if (failed === 0 && succeeded > 0) {
        toast.success(`已完成 ${succeeded} 个仓库的${pushAfter ? '提交与推送' : '提交'}`)
        if (mountedRef.current) onClose()
      } else if (succeeded > 0 && failed > 0) {
        toast.warning(`部分完成：${succeeded} 个成功，${failed} 个失败，请查看弹窗内各仓库结果`)
      } else if (failed > 0 && !mountedRef.current) {
        toast.error(`批量提交失败（${failed} 个仓库未完成）`)
      }
    }
  }

  /** 提交或推送执行中禁止关闭；单独生成提交信息时关闭会取消在途生成。 */
  const close = () => {
    if (action !== null) return
    for (const controller of controllersRef.current.values()) controller.abort()
    controllersRef.current.clear()
    onClose()
  }

  return <Dialog open onOpenChange={(open) => { if (!open) close() }}>
    <DialogContent className="flex max-h-[calc(100vh-3rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
      <DialogHeader className="space-y-1 border-b border-border py-3.5 pl-5 pr-12">
        <DialogTitle className="text-[15px]">多仓库批量提交与推送</DialogTitle>
        <DialogDescription className="text-[12px]">
          各仓库保持独立提交信息与独立执行结果，按顺序执行；单个仓库失败时保留现场，不影响其他仓库。
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-5 py-2 text-[12px]">
        <span className="text-muted-foreground">
          已选择 <strong className="text-foreground">{selectedRepos.length}</strong> / {repositories.length} 个仓库
        </span>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-[12px]"
          disabled={!canExecute} onClick={() => void handleGenerateAll()}>
          {generatingAll ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          一键为已选仓生成提交信息
        </Button>
      </div>

      {isRunning && <p role="alert" className="mx-5 mt-3 flex items-start gap-2 rounded-md border border-destructive/20 bg-destructive-muted px-3 py-2 text-[12px] text-destructive">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>当前会话仍有任务执行或排队输入，结束后才能提交或推送。</span>
      </p>}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {repositories.map((repo) => {
          const draft = drafts[repo.path] ?? createRepoDraft(repo)
          const disabledReason = getDisabledReason(repo, draft)
          const hardDisabled = repo.changes.hasConflicts || repo.changes.totalFiles === 0
          const hasUpstream = Boolean(repo.changes.upstream && repo.changes.upstreamRemote)
          const commitFiles = getCommitTargetCount(repo, draft)
          const canEditRepo = !busy && !hardDisabled && draft.checked && draft.status !== 'done'
          const canGenerateRepo = !isRunning && !busy && !disabledReason && draft.checked && draft.status !== 'done'

          return <section key={repo.path} className={`rounded-lg border border-border bg-background p-3.5 ${hardDisabled ? 'opacity-70' : ''}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input type="checkbox" className="h-4 w-4 shrink-0 accent-primary"
                  checked={draft.checked && !hardDisabled}
                  disabled={busy || hardDisabled || draft.status === 'done'}
                  onChange={(event) => updateDraft(repo.path, { checked: event.target.checked })} />
                <span className="truncate text-[13px] font-semibold" title={repo.path}>{repo.label}</span>
                {repo.badge && <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[11px]">{repo.badge}</Badge>}
                <span className="flex min-w-0 items-center gap-1 truncate font-mono text-[12px] text-muted-foreground">
                  <GitBranch aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{repo.changes.branch ?? (repo.changes.hasHead ? '分离 HEAD' : '尚无提交')}</span>
                </span>
              </label>

              <div className="flex shrink-0 items-center gap-2">
                <RepoStatusBadge status={draft.status} />
                {repo.changes.totalFiles > 0 && <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {commitFiles} 文件 · <span className="text-success">+{repo.changes.additions}</span> <span className="text-destructive">−{repo.changes.deletions}</span>
                </span>}
              </div>
            </div>

            {hardDisabled ? (
              <p className="mt-2 pl-6 text-[12px] text-muted-foreground">{disabledReason}</p>
            ) : (
              <div className="mt-2.5 space-y-2 pl-6">
                <div className="relative">
                  <Textarea rows={3} maxLength={10_000} aria-label={`${repo.label} 提交信息`}
                    value={draft.message} disabled={!canEditRepo}
                    placeholder={`${repo.label} 的提交信息（留空将自动用当前会话模型生成）`}
                    className="resize-y pr-10 text-[12px]"
                    onChange={(event) => updateDraft(repo.path, { message: event.target.value })} />
                  <IconButton aria-label={`为 ${repo.label} 生成提交信息`} tooltip="用当前会话模型生成提交信息" tooltipSide="left"
                    size="icon-sm" className="absolute right-1.5 top-1.5"
                    disabled={!canGenerateRepo} onClick={() => void handleGenerateOne(repo)}>
                    {draft.status === 'generating' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  </IconButton>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted-foreground">
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" className="h-3.5 w-3.5 accent-primary"
                      checked={draft.includeUnstaged} disabled={!canEditRepo}
                      onChange={(event) => updateDraft(repo.path, { includeUnstaged: event.target.checked })} />
                    <span>包含未暂存与未跟踪文件</span>
                  </label>

                  {hasUpstream ? (
                    <span className="truncate font-mono text-[11px]">上游：{repo.changes.upstream}</span>
                  ) : repo.changes.remotes.length > 0 ? (
                    <label className="flex items-center gap-1.5">
                      <span>远端</span>
                      <select value={draft.remote} disabled={!canEditRepo}
                        onChange={(event) => updateDraft(repo.path, { remote: event.target.value })}
                        className="h-6 rounded border border-input bg-card px-1.5 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        {repo.changes.remotes.map((item) => <option key={item} value={item}>{item}</option>)}
                      </select>
                    </label>
                  ) : (
                    <span className="text-[11px]">未配置远端（仅本地提交）</span>
                  )}
                </div>

                {disabledReason && !hardDisabled && (
                  <p className="text-[12px] text-muted-foreground">{disabledReason}</p>
                )}

                {draft.resultText && (
                  <p role={draft.status === 'error' ? 'alert' : undefined}
                    className={`flex items-start gap-1.5 text-[12px] ${draft.status === 'error' ? 'text-destructive' : draft.status === 'done' ? 'text-success' : 'text-muted-foreground'}`}>
                    {draft.status === 'error'
                      ? <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      : draft.status === 'done'
                        ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        : <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />}
                    <span>{draft.resultText}</span>
                  </p>
                )}
              </div>
            )}
          </section>
        })}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button type="button" variant="outline" size="sm" disabled={action !== null} onClick={close}>关闭</Button>
        <Button type="button" variant="outline" size="sm" className="gap-1.5"
          disabled={!canExecute} onClick={() => void runBatch(false)}>
          {action === 'commit' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitCommitHorizontal className="h-3.5 w-3.5" />}
          {action === 'commit' ? '正在批量提交…' : `批量提交（${selectedRepos.length}）`}
        </Button>
        <Button type="button" size="sm" className="gap-1.5"
          disabled={!canExecute} onClick={() => void runBatch(true)}>
          {action === 'commit-push' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CloudUpload className="h-3.5 w-3.5" />}
          {action === 'commit-push' ? '正在提交并推送…' : `批量提交并推送（${selectedRepos.length}）`}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
}

function RepoStatusBadge({ status }: { status: RepoRunStatus }) {
  if (status === 'idle') return null
  if (status === 'generating') return <Badge variant="default" className="px-1.5 py-0 text-[11px]">生成中</Badge>
  if (status === 'committing') return <Badge variant="warning" className="px-1.5 py-0 text-[11px]">提交中</Badge>
  if (status === 'pushing') return <Badge variant="warning" className="px-1.5 py-0 text-[11px]">推送中</Badge>
  if (status === 'done') return <Badge variant="success" className="px-1.5 py-0 text-[11px]">已完成</Badge>
  return <Badge variant="destructive" className="px-1.5 py-0 text-[11px]">失败</Badge>
}

function createInitialDrafts(repositories: readonly BatchGitRepositoryItem[]): Record<string, RepoDraftState> {
  const result: Record<string, RepoDraftState> = {}
  for (const repo of repositories) {
    result[repo.path] = createRepoDraft(repo)
  }
  return result
}

function createRepoDraft(repo: BatchGitRepositoryItem): RepoDraftState {
  const actionable = !repo.changes.hasConflicts && repo.changes.totalFiles > 0
  return {
    checked: actionable,
    message: '',
    includeUnstaged: true,
    remote: repo.changes.upstreamRemote ?? repo.changes.remotes[0] ?? '',
    status: 'idle',
    resultText: '',
  }
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}
