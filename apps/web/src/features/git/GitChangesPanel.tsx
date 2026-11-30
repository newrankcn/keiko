import { useEffect, useState, type ReactNode } from 'react'
import type { DirectoryAccessContext, GitChangeFile, GitChanges, GitFileDiff } from '@keiko/protocol/gateway'
import {
  AlertCircle, ArrowLeft, Check, ChevronRight, FileMinus, FilePen, FilePlus, FolderGit2, GitBranch,
  GitCommitHorizontal, RefreshCw, TriangleAlert, X, type LucideIcon,
} from 'lucide-react'
import { gatewayClient } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { GitCommitDialog } from './GitCommitDialog.js'
import { InternalRegion } from '../../runtime/slot-renderer.js'
import { DiffView } from '../../ui/diff-view.js'

/**
 * 当前工作目录的文件变更侧栏：列出未提交文件，点击查看相对 HEAD 的差异，Git 按钮打开提交与推送弹窗。
 * 打开、手动刷新、任务开始或结束时读取，不在后台轮询；只支持仓库根目录。
 */
export function GitChangesPanel({ agentId, directory, access, modelId, isRunning, onClose, onChanged }: {
  agentId: string
  directory: string
  access: DirectoryAccessContext
  /** 草稿生成提交信息使用的模型；已有会话由服务端读取会话模型。 */
  modelId?: string
  /** 当前会话仍有任务或排队输入时，弹窗禁止写操作。 */
  isRunning: boolean
  onClose?: () => void
  /** 提交或推送成功后通知调用方刷新分支状态。 */
  onChanged: () => void
}) {
  const [changes, setChanges] = useState<GitChanges | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [diffError, setDiffError] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const location = { agentId, path: directory, ...access }
  const locationKey = JSON.stringify(location)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void gatewayClient.getGitChanges(location, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setChanges(result)
      // 选中文件已提交或撤销时回到列表，避免请求已不存在的改动。
      setSelectedPath((current) => current && result.files.some((file) => file.path === current) ? current : null)
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return
      setChanges(null)
      setError(errorMessage(cause, '无法读取 Git 改动'))
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [locationKey, revision, isRunning])

  useEffect(() => {
    if (!selectedPath) {
      setDiff(null)
      setDiffError('')
      setDiffLoading(false)
      return
    }
    const controller = new AbortController()
    setDiffLoading(true)
    setDiffError('')
    void gatewayClient.getGitFileDiff({ ...location, file: selectedPath }, controller.signal).then((result) => {
      if (!controller.signal.aborted) setDiff(result)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setDiffError(errorMessage(cause, '无法读取文件差异'))
    }).finally(() => { if (!controller.signal.aborted) setDiffLoading(false) })
    return () => controller.abort()
  }, [locationKey, selectedPath, revision, isRunning])

  const ready = changes?.repository === 'root'
  const selected = changes?.files.find((file) => file.path === selectedPath) ?? null
  const refresh = () => setRevision((value) => value + 1)

  return <aside aria-label="文件变更" className="flex h-full min-h-0 w-full flex-col bg-card">
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
      <FolderGit2 aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">文件变更</h2>
      <Button variant="outline" size="sm" className="h-7 gap-1 px-2" disabled={!ready} title="提交和推送"
        onClick={() => setDialogOpen(true)}>
        <GitCommitHorizontal className="h-3.5 w-3.5" />Git
      </Button>
      <IconButton aria-label="刷新文件变更" tooltip="刷新文件变更" size="icon-sm" disabled={loading} onClick={refresh}>
        <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
      </IconButton>
      {onClose && <IconButton aria-label="关闭文件变更" tooltip="关闭文件变更" size="icon-sm" onClick={onClose}>
        <X className="h-4 w-4" />
      </IconButton>}
    </header>

    {selectedPath ? <>
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <IconButton aria-label="返回文件列表" tooltip="返回文件列表" size="icon-sm" onClick={() => setSelectedPath(null)}>
          <ArrowLeft className="h-4 w-4" />
        </IconButton>
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium" title={selected?.previousPath ? `${selected.previousPath} → ${selectedPath}` : selectedPath}>
          {selectedPath}
        </span>
        {selected && <ChangeStats file={selected} />}
      </div>
      <DiffBody path={selectedPath} diff={diff?.path === selectedPath ? diff : null} error={diffError} loading={diffLoading} />
    </> : <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <GitBranch aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-[13px]" title={directory}>{branchLabel(changes)}</span>
        {ready && <Totals additions={changes.additions} deletions={changes.deletions} />}
      </div>
      <ChangeList changes={changes} loading={loading} error={error} onRetry={refresh} onSelect={setSelectedPath} />
    </>}

    {dialogOpen && changes && ready && <InternalRegion slot="overlay" id="git-commit" fallback={GitCommitDialog} props={{
      location, changes, modelId, isRunning, onClose: () => setDialogOpen(false), onChanged: () => { refresh(); onChanged() },
    }} />}
  </aside>
}

function ChangeList({ changes, loading, error, onRetry, onSelect }: {
  changes: GitChanges | null
  loading: boolean
  error: string
  onRetry: () => void
  onSelect: (path: string) => void
}) {
  if (loading && !changes) {
    return <div className="space-y-2 p-3" role="status" aria-label="正在读取文件变更">
      {[0, 1, 2].map((item) => <div key={item} className="h-9 animate-pulse rounded-md bg-muted" />)}
    </div>
  }
  if (error) {
    return <Status icon={AlertCircle} message={error}>
      <Button variant="outline" size="sm" onClick={onRetry}>重试</Button>
    </Status>
  }
  if (!changes || changes.repository === 'none') return <Status icon={FolderGit2} message="当前工作目录不是 Git 仓库" />
  if (changes.repository === 'subdirectory') {
    return <Status icon={FolderGit2} message="当前工作目录位于 Git 仓库内但不是仓库根目录；查看改动、提交和推送仅支持仓库根目录。" />
  }
  if (!changes.files.length) return <Status icon={Check} message="没有未提交的改动" />
  return <div className="min-h-0 flex-1 overflow-y-auto p-2">
    {changes.hasConflicts && <p className="mb-1 flex items-start gap-2 px-2 py-1 text-[12px] text-destructive">
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />存在未解决的冲突，请在终端处理后再提交。
    </p>}
    <ul aria-label="修改文件列表">
      {changes.files.map((file) => <li key={file.path}><ChangeRow file={file} onSelect={onSelect} /></li>)}
    </ul>
    {changes.truncated && <p className="px-2 pt-2 text-[11px] text-muted-foreground">
      仅列出前 {changes.files.length} 个文件，共 {changes.totalFiles} 个；行数只统计已列出的文件。
    </p>}
  </div>
}

function ChangeRow({ file, onSelect }: { file: GitChangeFile; onSelect: (path: string) => void }) {
  const Icon = changeIcon(file.kind)
  const separator = file.path.lastIndexOf('/')
  const name = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path
  return <button type="button" title={`${name}（${KIND_LABELS[file.kind]} · ${stageLabel(file)}）`}
    aria-label={`查看文件差异：${file.path}，${KIND_LABELS[file.kind]}，${stageLabel(file)}`}
    onClick={() => onSelect(file.path)}
    className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-transparent px-2 text-left text-[12px] hover:border-border hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
    <Icon aria-hidden="true" className={`h-4 w-4 shrink-0 ${file.kind === 'conflicted' ? 'text-destructive' : 'text-muted-foreground'}`} />
    <span className="min-w-0 flex-1 truncate">
      <span className="text-muted-foreground">{file.path.slice(0, separator + 1)}</span>{file.path.slice(separator + 1)}
    </span>
    <ChangeStats file={file} />
    <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
  </button>
}

function DiffBody({ path, diff, error, loading }: { path: string; diff: GitFileDiff | null; error: string; loading: boolean }) {
  if (error) return <Status icon={AlertCircle} message={error} />
  if (loading && !diff) return <Status icon={FilePen} message="正在读取文件差异…" />
  if (!diff) return <Status icon={AlertCircle} message="没有可显示的文件差异" />
  if (diff.binary) return <Status icon={FilePen} message="二进制文件不显示文本差异" />
  if (!diff.patch) return <Status icon={FilePen} message={diff.truncated ? '差异内容过大，无法在侧栏显示，请在编辑器或终端查看。' : '没有可显示的文本差异'} />
  return <>
    <DiffView patch={diff.patch} label={`${path} 的差异`} fillHeight />
    {diff.truncated && <p className="shrink-0 border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
      差异超过 512 KiB，仅显示开头部分；完整内容请在编辑器或终端查看。
    </p>}
  </>
}

function Status({ icon: Icon, message, children }: { icon: LucideIcon; message: string; children?: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-8 text-center text-[12px] text-muted-foreground">
    <Icon aria-hidden="true" className="h-5 w-5" />
    <p className="break-words">{message}</p>
    {children}
  </div>
}

function ChangeStats({ file }: { file: GitChangeFile }) {
  if (file.additions == null || file.deletions == null) return null
  return <Totals additions={file.additions} deletions={file.deletions} />
}

function Totals({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="flex shrink-0 gap-1.5 font-mono text-[11px] tabular-nums" aria-label={`新增 ${additions} 行，删除 ${deletions} 行`}>
    <span className="text-success">+{additions}</span><span className="text-destructive">−{deletions}</span>
  </span>
}

const KIND_LABELS: Record<GitChangeFile['kind'], string> = {
  added: '新增', modified: '修改', deleted: '删除', renamed: '重命名', copied: '复制', conflicted: '冲突',
}

function stageLabel(file: GitChangeFile): string {
  if (file.untracked) return '未跟踪'
  if (file.staged && file.unstaged) return '部分暂存'
  return file.staged ? '已暂存' : '未暂存'
}

function changeIcon(kind: GitChangeFile['kind']): LucideIcon {
  if (kind === 'added') return FilePlus
  if (kind === 'deleted') return FileMinus
  if (kind === 'conflicted') return TriangleAlert
  return FilePen
}

function branchLabel(changes: GitChanges | null): string {
  if (!changes || changes.repository !== 'root') return 'Git 文件变更'
  if (changes.branch) return changes.branch
  return changes.hasHead ? '分离 HEAD' : '尚无提交'
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}
