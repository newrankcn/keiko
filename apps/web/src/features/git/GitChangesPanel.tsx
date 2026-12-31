import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePermission } from '../auth/usePermission.js'
import { GatewayConnectionError } from '@keiko/gateway-client'
import type { DirectoryAccessContext, GitChangeFile, GitChanges, GitChangesBatchItem, GitFileDiff } from '@keiko/protocol/gateway'
import {
  AlertCircle, ArrowLeft, Check, ChevronDown, ChevronRight, ChevronsUpDown, FileMinus, FilePen, FilePlus,
  FolderGit2, GitBranch, GitCommitHorizontal, Layers, RefreshCw, TriangleAlert, X, type LucideIcon,
} from 'lucide-react'
import type { FileRootDescriptor } from '../file-manager/adapter.js'
import { gatewayClient } from '../../models/gateway/api.js'
import { InternalRegion } from '../../runtime/slot-renderer.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { DiffView } from '../../ui/diff-view.js'
import { IconButton } from '../../ui/icon-button.js'
import { resolveScrollBehavior } from '../../ui/utils.js'
import { GitBatchCommitDialog, type BatchGitRepositoryItem } from './GitBatchCommitDialog.js'
import { GitCommitDialog } from './GitCommitDialog.js'

interface RootGitState {
  changes: GitChanges | null
  error: string
}

interface SelectedDiffFile {
  rootPath: string
  filePath: string
}

const FALLBACK_CONCURRENCY = 4

/**
 * 当前工作目录（单个或多个项目文件夹）的文件变更侧栏：
 * - 单文件夹时保持紧凑单仓库视图；
 * - 多文件夹时按文件夹分组折叠展示，支持逐仓审阅 Diff、单仓提交推送以及多仓批量提交推送；
 * - 打开、手动刷新、外部文件保存或任务状态变化时读取，不在后台轮询；只支持仓库根目录。
 */
export function GitChangesPanel({
  agentId,
  directory,
  roots,
  access,
  modelId,
  isRunning,
  refreshKey = 0,
  focusedRootPath,
  focusedRootNonce = 0,
  onClose,
  onChanged,
}: {
  agentId: string
  /** 兼容单目录调用；传入 roots 时以 roots 为准。 */
  directory?: string
  /** 项目全部文件夹列表（主目录/worktree + 附加目录）。 */
  roots?: readonly FileRootDescriptor[]
  access: DirectoryAccessContext
  /** 草稿生成提交信息使用的模型；已有会话由服务端读取会话模型。 */
  modelId?: string
  /** 当前会话的任务或排队状态，用于刷新改动并在弹窗内提醒用户。 */
  isRunning: boolean
  /** 外部文件保存或文件管理器写操作完成后递增，驱动侧栏自动同步。 */
  refreshKey?: number
  /** 从底部多仓分支浮层点击定位到的目标文件夹路径。 */
  focusedRootPath?: string | null
  /** 每次定位触发递增，确保重复点击同一仓库仍可重新展开并滚动。 */
  focusedRootNonce?: number
  onClose?: () => void
  /** 提交或推送成功后通知调用方刷新分支状态。 */
  onChanged: () => void
}) {
  const effectiveRoots = useMemo<readonly FileRootDescriptor[]>(() => {
    if (roots && roots.length > 0) return roots
    if (!directory) return []
    const label = directory.replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) || directory
    return [{ path: directory, label }]
  }, [roots, directory])

  const sessionId = access.sessionId
  const canWriteGit = usePermission('git:write')
  const permissionMode = access.permissionMode
  const stableAccess = useMemo<DirectoryAccessContext>(() => ({
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  }), [sessionId, permissionMode])
  const isMulti = effectiveRoots.length > 1
  const rootPathsKey = useMemo(() => JSON.stringify(effectiveRoots.map((root) => root.path)), [effectiveRoots])
  const accessKey = useMemo(() => JSON.stringify([agentId, stableAccess]), [agentId, stableAccess])

  const [resultsByPath, setResultsByPath] = useState<Record<string, RootGitState>>({})
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [expandedRoots, setExpandedRoots] = useState<Set<string>>(() => new Set())
  const [selectedFile, setSelectedFile] = useState<SelectedDiffFile | null>(null)
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [diffError, setDiffError] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [singleDialogRootPath, setSingleDialogRootPath] = useState<string | null>(null)
  const [batchDialogOpen, setBatchDialogOpen] = useState(false)
  const [highlightedRootPath, setHighlightedRootPath] = useState<string | null>(null)

  const initializedRootsRef = useRef(new Set<string>())
  const sectionRefs = useRef(new Map<string, HTMLElement>())

  // 上下文切换时重置默认展开记录与旧弹窗，避免跨会话沿用旧状态。
  useEffect(() => {
    initializedRootsRef.current.clear()
    setExpandedRoots(new Set())
    setSelectedFile(null)
    setSingleDialogRootPath(null)
    setBatchDialogOpen(false)
  }, [accessKey])

  // 当项目文件夹集合增删时清理已移除路径的缓存与展开态。
  useEffect(() => {
    const valid = new Set(effectiveRoots.map((root) => root.path))
    for (const key of [...initializedRootsRef.current]) {
      if (!valid.has(key)) initializedRootsRef.current.delete(key)
    }
    setExpandedRoots((current) => {
      let changed = false
      const next = new Set<string>()
      for (const path of current) {
        if (valid.has(path)) next.add(path)
        else changed = true
      }
      return changed ? next : current
    })
    setSelectedFile((current) => (current && valid.has(current.rootPath) ? current : null))
    setSingleDialogRootPath((current) => (current && valid.has(current) ? current : null))
  }, [rootPathsKey, effectiveRoots])

  // 响应底部分支浮层的仓库定位请求：退出 Diff、展开对应分组并平滑滚入可视区域。
  useEffect(() => {
    if (!focusedRootPath || !focusedRootNonce) return
    if (!effectiveRoots.some((root) => root.path === focusedRootPath)) return
    setSelectedFile(null)
    setExpandedRoots((current) => {
      if (current.has(focusedRootPath)) return current
      const next = new Set(current)
      next.add(focusedRootPath)
      return next
    })
    setHighlightedRootPath(focusedRootPath)
    const raf = window.requestAnimationFrame(() => {
      sectionRefs.current.get(focusedRootPath)?.scrollIntoView({ behavior: resolveScrollBehavior('smooth'), block: 'nearest' })
    })
    const timer = window.setTimeout(() => {
      setHighlightedRootPath((current) => (current === focusedRootPath ? null : current))
    }, 1200)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [focusedRootPath, focusedRootNonce, effectiveRoots])

  // 读取单个或多个文件夹的只读改动摘要。
  useEffect(() => {
    if (!effectiveRoots.length) {
      setResultsByPath({})
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)

    const applyStates = (nextMap: Record<string, RootGitState>) => {
      if (controller.signal.aborted) return
      setResultsByPath(nextMap)
      setExpandedRoots((current) => {
        let changed = false
        const next = new Set(current)
        for (const root of effectiveRoots) {
          if (initializedRootsRef.current.has(root.path)) continue
          initializedRootsRef.current.add(root.path)
          const item = nextMap[root.path]
          if (item?.changes?.repository === 'root' && item.changes.files.length > 0) {
            next.add(root.path)
            changed = true
          }
        }
        return changed ? next : current
      })
      // 选中文件已提交或撤销时回到列表，避免请求已不存在的改动。
      setSelectedFile((current) => {
        if (!current) return null
        const target = nextMap[current.rootPath]
        return target?.changes?.files.some((file) => file.path === current.filePath) ? current : null
      })
    }

    const load = async () => {
      if (effectiveRoots.length === 1) {
        const only = effectiveRoots[0]!
        try {
          const changes = await gatewayClient.getGitChanges({ agentId, path: only.path, ...stableAccess }, controller.signal)
          applyStates({ [only.path]: { changes, error: '' } })
        } catch (cause) {
          if (controller.signal.aborted) return
          applyStates({ [only.path]: { changes: null, error: errorMessage(cause, '无法读取 Git 改动') } })
        }
        return
      }

      const paths = effectiveRoots.map((root) => root.path)
      try {
        const batch = await gatewayClient.getGitChangesBatch({ agentId, paths, ...stableAccess }, controller.signal)
        const nextMap: Record<string, RootGitState> = {}
        const byPath = new Map<string, GitChangesBatchItem>(batch.items.map((item) => [item.path, item]))
        for (const path of paths) {
          const item = byPath.get(path)
          if (!item) {
            nextMap[path] = { changes: null, error: '未返回该目录的改动结果' }
          } else {
            nextMap[path] = { changes: item.changes, error: item.error?.message ?? '' }
          }
        }
        applyStates(nextMap)
      } catch (cause) {
        if (controller.signal.aborted) return
        // 连接尚未升级批量接口的旧版 Gateway 时，降级为前端受控并发单目录查询。
        if (cause instanceof GatewayConnectionError && cause.status === 404) {
          const fallbackMap: Record<string, RootGitState> = {}
          await runWithConcurrency(paths, FALLBACK_CONCURRENCY, async (path) => {
            try {
              const changes = await gatewayClient.getGitChanges({ agentId, path, ...stableAccess }, controller.signal)
              fallbackMap[path] = { changes, error: '' }
            } catch (itemCause) {
              if (!controller.signal.aborted) {
                fallbackMap[path] = { changes: null, error: errorMessage(itemCause, '无法读取 Git 改动') }
              }
            }
          })
          applyStates(fallbackMap)
          return
        }
        const message = errorMessage(cause, '无法读取 Git 改动')
        const failedMap: Record<string, RootGitState> = {}
        for (const path of paths) failedMap[path] = { changes: null, error: message }
        applyStates(failedMap)
      }
    }

    void load().finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [agentId, stableAccess, accessKey, rootPathsKey, effectiveRoots, revision, refreshKey, isRunning])

  // 读取当前选中文件的只读单文件 Diff。
  useEffect(() => {
    if (!selectedFile) {
      setDiff(null)
      setDiffError('')
      setDiffLoading(false)
      return
    }
    const controller = new AbortController()
    setDiffLoading(true)
    setDiffError('')
    void gatewayClient.getGitFileDiff(
      { agentId, path: selectedFile.rootPath, ...stableAccess, file: selectedFile.filePath },
      controller.signal,
    ).then((result) => {
      if (!controller.signal.aborted) setDiff(result)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setDiffError(errorMessage(cause, '无法读取文件差异'))
    }).finally(() => {
      if (!controller.signal.aborted) setDiffLoading(false)
    })
    return () => controller.abort()
  }, [agentId, stableAccess, accessKey, selectedFile, revision, refreshKey, isRunning])

  const refresh = () => setRevision((value) => value + 1)

  const singleRoot = !isMulti ? effectiveRoots[0] ?? null : null
  const singleState = singleRoot ? resultsByPath[singleRoot.path] : undefined
  const singleChanges = singleState?.changes ?? null
  const singleReady = singleChanges?.repository === 'root'

  const batchRepositories = useMemo<readonly BatchGitRepositoryItem[]>(() => {
    const items: BatchGitRepositoryItem[] = []
    for (const root of effectiveRoots) {
      const changes = resultsByPath[root.path]?.changes
      if (changes?.repository === 'root') {
        items.push({ path: root.path, label: rootDisplayLabel(root), badge: root.badge, changes })
      }
    }
    return items
  }, [effectiveRoots, resultsByPath])

  const batchActionableCount = useMemo(
    () => batchRepositories.filter((repo) => !repo.changes.hasConflicts && repo.changes.totalFiles > 0).length,
    [batchRepositories],
  )

  const allExpanded = isMulti && effectiveRoots.every((root) => expandedRoots.has(root.path))
  const toggleExpandAll = () => {
    setExpandedRoots(allExpanded ? new Set() : new Set(effectiveRoots.map((root) => root.path)))
  }

  const toggleRootExpanded = (path: string) => {
    setExpandedRoots((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const selectedRoot = selectedFile ? effectiveRoots.find((root) => root.path === selectedFile.rootPath) ?? null : null
  const selectedFileEntry = selectedFile
    ? resultsByPath[selectedFile.rootPath]?.changes?.files.find((file) => file.path === selectedFile.filePath) ?? null
    : null

  const activeSingleDialogRoot = singleDialogRootPath
    ? effectiveRoots.find((root) => root.path === singleDialogRootPath) ?? null
    : null
  const activeSingleDialogChanges = activeSingleDialogRoot
    ? resultsByPath[activeSingleDialogRoot.path]?.changes ?? null
    : null

  return <aside aria-label="文件变更" className="flex h-full min-h-0 w-full flex-col bg-card">
    <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3.5">
      <FolderGit2 aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <h2 className="truncate text-[13px] font-semibold">文件变更</h2>
        {isMulti && <Badge variant="secondary" className="shrink-0 px-1.5 py-0 font-mono text-[11px] font-normal tabular-nums">
          {effectiveRoots.length} 个文件夹
        </Badge>}
      </div>

      {canWriteGit && (isMulti ? (
        <Button variant="outline" size="sm" className="h-7 gap-1 px-2"
          disabled={batchActionableCount === 0}
          title={batchActionableCount > 0 ? '批量提交或推送多个仓库' : '当前没有可批量提交的仓库改动'}
          onClick={() => setBatchDialogOpen(true)}>
          <Layers className="h-3.5 w-3.5" />
          <span>{batchActionableCount > 0 ? `批量 Git (${batchActionableCount})` : '批量 Git'}</span>
        </Button>
      ) : (
        <Button variant="outline" size="sm" className="h-7 gap-1 px-2" disabled={!singleReady || !singleRoot} title="提交和推送"
          onClick={() => { if (singleRoot) setSingleDialogRootPath(singleRoot.path) }}>
          <GitCommitHorizontal className="h-3.5 w-3.5" />Git
        </Button>
      ))}

      {isMulti && (
        <IconButton aria-label={allExpanded ? '折叠全部文件夹' : '展开全部文件夹'}
          tooltip={allExpanded ? '折叠全部文件夹' : '展开全部文件夹'}
          size="icon-sm" onClick={toggleExpandAll}>
          <ChevronsUpDown className="h-3.5 w-3.5" />
        </IconButton>
      )}

      <IconButton aria-label="刷新文件变更" tooltip="刷新文件变更" size="icon-sm" disabled={loading} onClick={refresh}>
        <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
      </IconButton>
      {onClose && <IconButton aria-label="关闭文件变更" tooltip="关闭文件变更" size="icon-sm" onClick={onClose}>
        <X className="h-4 w-4" />
      </IconButton>}
    </header>

    {selectedFile ? <>
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <IconButton aria-label="返回文件列表" tooltip="返回文件列表" size="icon-sm" onClick={() => setSelectedFile(null)}>
          <ArrowLeft className="h-4 w-4" />
        </IconButton>
        {isMulti && selectedRoot && (
          <Badge variant="default" className="shrink-0 rounded-md px-1.5 py-0 text-[11px]" title={selectedRoot.path}>
            {rootDisplayLabel(selectedRoot)}
          </Badge>
        )}
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium"
          title={selectedFileEntry?.previousPath ? `${selectedFileEntry.previousPath} → ${selectedFile.filePath}` : selectedFile.filePath}>
          {selectedFile.filePath}
        </span>
        {selectedFileEntry && <ChangeStats file={selectedFileEntry} />}
      </div>
      <DiffBody path={selectedFile.filePath} diff={diff?.path === selectedFile.filePath ? diff : null} error={diffError} loading={diffLoading} />
    </> : !isMulti && singleRoot ? <>
      {singleReady && singleChanges && (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
          <GitBranch aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-[13px]" title={singleRoot.path}>{branchLabel(singleChanges)}</span>
          <Totals additions={singleChanges.additions} deletions={singleChanges.deletions} />
        </div>
      )}
      <ChangeList changes={singleChanges} loading={loading} error={singleState?.error ?? ''} onRetry={refresh}
        onSelect={(filePath) => setSelectedFile({ rootPath: singleRoot.path, filePath })} />
    </> : (
      <MultiRootChangesView
        roots={effectiveRoots}
        resultsByPath={resultsByPath}
        loading={loading}
        expandedRoots={expandedRoots}
        highlightedRootPath={highlightedRootPath}
        registerSectionRef={(path, element) => {
          if (element) sectionRefs.current.set(path, element)
          else sectionRefs.current.delete(path)
        }}
        onToggleRoot={toggleRootExpanded}
        onOpenCommitDialog={(rootPath) => setSingleDialogRootPath(rootPath)}
        onSelectFile={(rootPath, filePath) => setSelectedFile({ rootPath, filePath })}
        onRetry={refresh}
      />
    )}

    {activeSingleDialogRoot && activeSingleDialogChanges?.repository === 'root' && (
      <InternalRegion slot="overlay" id="git-commit" fallback={GitCommitDialog} props={{
        location: { agentId, path: activeSingleDialogRoot.path, ...stableAccess },
        changes: activeSingleDialogChanges,
        repositoryLabel: isMulti ? rootDisplayLabel(activeSingleDialogRoot) : undefined,
        modelId,
        isRunning,
        onClose: () => setSingleDialogRootPath(null),
        onChanged: () => { refresh(); onChanged() },
      }} />
    )}

    {batchDialogOpen && isMulti && batchRepositories.length > 0 && (
      <InternalRegion slot="overlay" id="git-batch-commit" fallback={GitBatchCommitDialog} props={{
        agentId,
        access: stableAccess,
        repositories: batchRepositories,
        modelId,
        isRunning,
        onClose: () => setBatchDialogOpen(false),
        onChanged: () => { refresh(); onChanged() },
      }} />
    )}
  </aside>
}

function MultiRootChangesView({
  roots,
  resultsByPath,
  loading,
  expandedRoots,
  highlightedRootPath,
  registerSectionRef,
  onToggleRoot,
  onOpenCommitDialog,
  onSelectFile,
  onRetry,
}: {
  roots: readonly FileRootDescriptor[]
  resultsByPath: Readonly<Record<string, RootGitState>>
  loading: boolean
  expandedRoots: ReadonlySet<string>
  highlightedRootPath: string | null
  registerSectionRef: (path: string, element: HTMLElement | null) => void
  onToggleRoot: (path: string) => void
  onOpenCommitDialog: (path: string) => void
  onSelectFile: (rootPath: string, filePath: string) => void
  onRetry: () => void
}) {
  const canWriteGit = usePermission('git:write')
  const hasAnyResult = roots.some((root) => Boolean(resultsByPath[root.path]))
  if (loading && !hasAnyResult) {
    return <div className="space-y-2.5 p-3" role="status" aria-label="正在读取全部文件夹的文件变更">
      {[0, 1, 2].map((item) => <div key={item} className="h-14 animate-pulse rounded-lg bg-muted" />)}
    </div>
  }

  return <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
      {roots.map((root) => {
        const state = resultsByPath[root.path]
        const changes = state?.changes ?? null
        const error = state?.error ?? ''
        const isRepoRoot = changes?.repository === 'root'
        const expanded = expandedRoots.has(root.path)
        const highlighted = highlightedRootPath === root.path
        const displayName = rootDisplayLabel(root)

        return <section
          key={root.path}
          ref={(element) => registerSectionRef(root.path, element)}
          aria-label={`仓库 ${displayName}`}
          className={`overflow-hidden rounded-lg border bg-background transition-shadow ${
            highlighted ? 'border-primary ring-2 ring-primary/30' : 'border-border'
          }`}
        >
          <div className={`flex items-center gap-1.5 px-2 py-2 ${isRepoRoot || error ? '' : 'opacity-75'}`}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggleRoot(root.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {expanded
                ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[12px] font-semibold text-foreground" title={root.path}>{displayName}</span>
                  {root.badge && <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">{root.badge}</Badge>}
                  {isRepoRoot && changes.totalFiles > 0 && (
                    <Badge variant="default" className="shrink-0 px-1.5 py-0 font-mono text-[10px] tabular-nums">
                      {changes.totalFiles}
                    </Badge>
                  )}
                </div>
                {isRepoRoot && (
                  <div className="mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[11px] text-muted-foreground">
                    <GitBranch aria-hidden="true" className="h-3 w-3 shrink-0" />
                    <span className="truncate">{branchLabel(changes)}</span>
                    {!changes.upstream && changes.remotes.length > 0 && (
                      <span className="shrink-0 text-warning">· 未设上游</span>
                    )}
                  </div>
                )}
              </div>
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <RepoHeaderStatus changes={changes} error={error} />
              {canWriteGit && isRepoRoot && (
                <Button variant="outline" size="sm" className="h-7 gap-1 px-2"
                  title={`对 ${displayName} 提交和推送`}
                  onClick={() => onOpenCommitDialog(root.path)}>
                  <GitCommitHorizontal className="h-3.5 w-3.5" />Git
                </Button>
              )}
            </div>
          </div>

          {expanded && (
            <div className="border-t border-border p-1.5">
              {error ? (
                <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-[12px] text-destructive">
                  <span className="min-w-0 break-words">{error}</span>
                  <Button variant="outline" size="sm" className="h-7 shrink-0 px-2" onClick={onRetry}>重试</Button>
                </div>
              ) : !changes || changes.repository === 'none' ? (
                <p className="px-2 py-1.5 text-[12px] text-muted-foreground">该文件夹不是 Git 仓库。</p>
              ) : changes.repository === 'subdirectory' ? (
                <p className="px-2 py-1.5 text-[12px] text-muted-foreground">
                  该文件夹位于 Git 仓库内部但不是仓库根目录；查看改动、提交和推送仅支持仓库根目录。
                </p>
              ) : changes.files.length === 0 ? (
                <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-[12px] text-muted-foreground">
                  <span>
                    没有未提交的改动{changes.ahead ? `，本地领先远端 ${changes.ahead} 个提交` : ''}。
                  </span>
                  {canWriteGit && changes.ahead ? (
                    <button type="button" className="shrink-0 font-medium text-primary hover:underline"
                      onClick={() => onOpenCommitDialog(root.path)}>
                      去推送
                    </button>
                  ) : null}
                </div>
              ) : (
                <>
                  {changes.hasConflicts && (
                    <p className="mb-1 flex items-start gap-1.5 px-2 py-1 text-[12px] text-destructive">
                      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>存在未解决的冲突，请在终端处理后再提交。</span>
                    </p>
                  )}
                  <ul aria-label={`${displayName} 修改文件列表`}>
                    {changes.files.map((file) => (
                      <li key={file.path}>
                        <ChangeRow file={file} onSelect={(filePath) => onSelectFile(root.path, filePath)} />
                      </li>
                    ))}
                  </ul>
                  {changes.truncated && (
                    <p className="px-2 pt-1.5 text-[11px] text-muted-foreground">
                      仅列出前 {changes.files.length} 个文件，共 {changes.totalFiles} 个；行数只统计已列出的文件。
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      })}
    </div>
}

function RepoHeaderStatus({ changes, error }: { changes: GitChanges | null; error: string }) {
  if (error) return <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">读取失败</Badge>
  if (!changes) return null
  if (changes.repository === 'none') return <Badge variant="outline" className="px-1.5 py-0 text-[10px]">非仓库</Badge>
  if (changes.repository === 'subdirectory') return <Badge variant="outline" className="px-1.5 py-0 text-[10px]">子目录</Badge>
  if (changes.hasConflicts) return <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">有冲突</Badge>
  if (changes.totalFiles > 0) return <Totals additions={changes.additions} deletions={changes.deletions} />
  if (changes.ahead) return <Badge variant="warning" className="px-1.5 py-0 text-[10px]">领先 {changes.ahead}</Badge>
  return <span className="text-[11px] text-muted-foreground">无改动</span>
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

function branchLabel(changes: GitChanges): string {
  if (changes.branch) return changes.branch
  return changes.hasHead ? '分离 HEAD' : '尚无提交'
}

function rootDisplayLabel(root: FileRootDescriptor): string {
  return root.qualifier ?? root.label
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) {
      await worker(items[index]!)
    }
  }))
}
