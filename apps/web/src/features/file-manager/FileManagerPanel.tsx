import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DeleteFileEntryResult,
  FileEntry,
  FileSearchMatch,
  FileSearchResult,
  FileWriteResult,
  RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import {
  localFileManagerAdapter,
  type FileManagerAdapter,
  type FileRootDescriptor,
} from './adapter.js'
import { FileManagerDialogs, type FileManagerDialogState } from './FileManagerDialogs.js'
import { FileSearchResults } from './FileSearchResults.js'
import { FileTreeNode, type DirectoryCacheNode, type FileTreeCapabilities } from './FileTreeNode.js'

export interface FileManagerPanelProps {
  /** 要挂载浏览的一个或多个根目录描述；不绑定项目、会话或 Agent。 */
  roots: readonly FileRootDescriptor[]
  /** 文件数据源适配器；默认连接宿主机 `/v1/file-manager/*`，也可替换为只读或虚拟文件源。 */
  adapter?: FileManagerAdapter
  /** 面板标题，默认「文件管理器」。 */
  title?: string
  /** 当前外部激活展示的文件绝对路径（用于树节点高亮）。 */
  activeFilePath: string | null
  /** 外部写操作（如保存编辑器）递增版本号，驱动已展开目录按需同步。 */
  refreshKey?: number
  /** 可选外部忙状态信号；由 true 变为 false 时自动刷新已展开目录。 */
  autoRefreshSignal?: boolean
  /** 判断即将删除的目标是否覆盖了已打开且未保存的编辑标签。 */
  hasDirtyTabsUnderPath?: (rootPath: string, relativePath: string, absolutePath: string) => boolean
  /** 打开或聚焦文件编辑标签。 */
  onOpenFile: (target: { root: string; path: string; initialMode?: 'edit' | 'preview' }) => void
  /** 文件或目录重命名成功后同步已打开标签。 */
  onEntryRenamed?: (result: RenameFileEntryResult) => void
  /** 文件或目录删除成功后关闭受影响标签。 */
  onEntryDeleted?: (result: DeleteFileEntryResult) => void
  /** 写操作完成后通知外层按需联动刷新其他视图（例如 Git 状态）。 */
  onMutated?: () => void
  onClose?: () => void
}

function makeDirKey(rootPath: string, relativePath: string): string {
  return `${rootPath}\0${relativePath}`
}

function parentRelative(relativePath: string): string {
  const index = relativePath.lastIndexOf('/')
  return index >= 0 ? relativePath.slice(0, index) : ''
}

/**
 * 通用多根目录文件管理器面板。
 * 支持多根目录折叠懒加载、跨根目录文件名/相对路径搜索，以及按适配器能力动态启用的新建、重命名与删除操作。
 */
export function FileManagerPanel({
  roots,
  adapter = localFileManagerAdapter,
  title = '文件管理器',
  activeFilePath,
  refreshKey = 0,
  autoRefreshSignal = false,
  hasDirtyTabsUnderPath,
  onOpenFile,
  onEntryRenamed,
  onEntryDeleted,
  onMutated,
  onClose,
}: FileManagerPanelProps) {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(roots.map((root) => makeDirKey(root.path, ''))))
  const [dirCache, setDirCache] = useState<Map<string, DirectoryCacheNode>>(() => new Map())
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState<FileSearchResult | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchNonce, setSearchNonce] = useState(0)
  const [dialog, setDialog] = useState<FileManagerDialogState | null>(null)
  const [refreshingAll, setRefreshingAll] = useState(false)

  const controllersRef = useRef(new Map<string, AbortController>())
  const expandedRef = useRef(expandedDirs)
  expandedRef.current = expandedDirs
  const previousAutoRefreshRef = useRef(autoRefreshSignal)

  const capabilities = useMemo<FileTreeCapabilities>(
    () => ({
      canCreateFile: Boolean(adapter.writeFile),
      canCreateDirectory: Boolean(adapter.createDirectory),
      canRename: Boolean(adapter.renameEntry),
      canDelete: Boolean(adapter.deleteEntry),
    }),
    [adapter],
  )
  const canSearch = Boolean(adapter.searchFiles)
  const rootsKey = useMemo(() => JSON.stringify(roots.map((root) => root.path)), [roots])

  const abortAllDirectoryRequests = useCallback(() => {
    for (const controller of controllersRef.current.values()) controller.abort()
    controllersRef.current.clear()
  }, [])

  useEffect(() => () => { abortAllDirectoryRequests() }, [abortAllDirectoryRequests])

  const loadDirectory = useCallback(async (rootPath: string, relativePath: string) => {
    const key = makeDirKey(rootPath, relativePath)
    controllersRef.current.get(key)?.abort()
    const controller = new AbortController()
    controllersRef.current.set(key, controller)

    setDirCache((previous) => {
      const next = new Map(previous)
      const existing = next.get(key)
      next.set(key, { listing: existing?.listing, loading: true })
      return next
    })

    try {
      const listing = await adapter.listDirectory(
        { root: rootPath, ...(relativePath ? { path: relativePath } : {}) },
        controller.signal,
      )
      if (controller.signal.aborted) return
      setDirCache((previous) => {
        const next = new Map(previous)
        next.set(key, { listing, loading: false })
        return next
      })
    } catch (cause) {
      if (controller.signal.aborted) return
      setDirCache((previous) => {
        const next = new Map(previous)
        next.set(key, {
          loading: false,
          error: cause instanceof Error ? cause.message : '无法读取目录',
        })
        return next
      })
    } finally {
      if (controllersRef.current.get(key) === controller) {
        controllersRef.current.delete(key)
      }
    }
  }, [adapter])

  const refreshExpandedDirectories = useCallback(async () => {
    const rootSet = new Set(roots.map((item) => item.path))
    const targets: { rootPath: string; relativePath: string }[] = []
    for (const key of expandedRef.current) {
      const separator = key.indexOf('\0')
      if (separator < 0) continue
      const rootPath = key.slice(0, separator)
      const relativePath = key.slice(separator + 1)
      if (rootSet.has(rootPath)) targets.push({ rootPath, relativePath })
    }
    if (!targets.length) return
    setRefreshingAll(true)
    try {
      await Promise.all(targets.map(({ rootPath, relativePath }) => loadDirectory(rootPath, relativePath)))
    } finally {
      setRefreshingAll(false)
    }
  }, [roots, loadDirectory])

  // 当根目录集合或适配器切换时重置缓存并默认展开全部根目录。
  useEffect(() => {
    abortAllDirectoryRequests()
    const initialExpanded = new Set(roots.map((root) => makeDirKey(root.path, '')))
    setExpandedDirs(initialExpanded)
    setDirCache(new Map())
    setSearchResult(null)
    setSearchError('')
    for (const root of roots) {
      void loadDirectory(root.path, '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按稳定序列化键监听根目录与适配器变化，避免数组引用变化触发抖动。
  }, [rootsKey, adapter])

  // 外部写操作或外部忙状态结束时同步刷新当前展开目录。
  useEffect(() => {
    if (refreshKey > 0) void refreshExpandedDirectories()
  }, [refreshKey, refreshExpandedDirectories])

  useEffect(() => {
    const wasBusy = previousAutoRefreshRef.current
    previousAutoRefreshRef.current = autoRefreshSignal
    if (wasBusy && !autoRefreshSignal) {
      void refreshExpandedDirectories()
    }
  }, [autoRefreshSignal, refreshExpandedDirectories])

  // 跨多根目录文件名/路径搜索（200ms 防抖 + 可取消）。
  const trimmedQuery = searchQuery.trim()
  useEffect(() => {
    if (!canSearch || !adapter.searchFiles || !trimmedQuery || roots.length === 0) {
      setSearchResult(null)
      setSearchError('')
      setSearchLoading(false)
      return
    }
    const controller = new AbortController()
    setSearchLoading(true)
    setSearchError('')
    const searchFilesFn = adapter.searchFiles
    const timer = window.setTimeout(() => {
      void searchFilesFn(
        {
          roots: roots.map((item) => item.path),
          query: trimmedQuery,
        },
        controller.signal,
      )
        .then((result) => {
          if (!controller.signal.aborted) setSearchResult(result)
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) {
            setSearchResult(null)
            setSearchError(cause instanceof Error ? cause.message : '搜索文件失败')
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchLoading(false)
        })
    }, 200)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖稳定键 rootsKey 避免不必要重复请求。
  }, [trimmedQuery, rootsKey, adapter, canSearch, searchNonce])

  const toggleDirectory = (root: FileRootDescriptor, relativePath: string) => {
    const key = makeDirKey(root.path, relativePath)
    const currentlyExpanded = expandedDirs.has(key)
    setExpandedDirs((previous) => {
      const next = new Set(previous)
      if (currentlyExpanded) next.delete(key)
      else next.add(key)
      return next
    })
    if (!currentlyExpanded && !dirCache.get(key)?.listing && !dirCache.get(key)?.loading) {
      void loadDirectory(root.path, relativePath)
    }
  }

  const expandAncestorsAndLoad = useCallback(async (rootPath: string, targetRelativeDir: string) => {
    const parts = targetRelativeDir ? targetRelativeDir.split('/').filter(Boolean) : []
    const toExpand: string[] = ['']
    let acc = ''
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part
      toExpand.push(acc)
    }
    setExpandedDirs((previous) => {
      const next = new Set(previous)
      for (const rel of toExpand) next.add(makeDirKey(rootPath, rel))
      return next
    })
    await Promise.all(toExpand.map((rel) => loadDirectory(rootPath, rel)))
  }, [loadDirectory])

  const collapseAll = () => {
    if (roots.length <= 1) {
      setExpandedDirs(new Set(roots.map((root) => makeDirKey(root.path, ''))))
    } else {
      setExpandedDirs(new Set())
    }
  }

  const handleOpenTreeFile = (root: FileRootDescriptor, entry: FileEntry) => {
    onOpenFile({ root: root.path, path: entry.path })
  }

  const handleSelectSearchFile = (root: FileRootDescriptor, match: FileSearchMatch) => {
    onOpenFile({ root: root.path, path: match.path })
  }

  const handleSelectSearchDirectory = (root: FileRootDescriptor, match: FileSearchMatch) => {
    setSearchQuery('')
    void expandAncestorsAndLoad(root.path, match.relativePath)
  }

  const handleFileCreated = (rootPath: string, result: FileWriteResult, _parentRelativePath: string) => {
    const dirToReveal = parentRelative(result.relativePath)
    void expandAncestorsAndLoad(rootPath, dirToReveal)
    if (trimmedQuery) setSearchNonce((value) => value + 1)
    onMutated?.()
    onOpenFile({ root: rootPath, path: result.path, initialMode: 'edit' })
  }

  const handleDirectoryCreated = (rootPath: string, created: FileEntry, _parentRelativePath: string) => {
    void expandAncestorsAndLoad(rootPath, created.relativePath)
    if (trimmedQuery) setSearchNonce((value) => value + 1)
    onMutated?.()
  }

  const handleEntryRenamed = (rootPath: string, result: RenameFileEntryResult) => {
    const parentDir = parentRelative(result.relativePath)
    // 清理被重命名目录及其子目录的旧展开键和缓存，避免残留脏子树。
    if (result.kind === 'directory') {
      const oldPrefix = `${result.oldRelativePath}/`
      setExpandedDirs((previous) => {
        const next = new Set<string>()
        for (const key of previous) {
          const sep = key.indexOf('\0')
          const keyRoot = key.slice(0, sep)
          const keyRel = key.slice(sep + 1)
          if (keyRoot === rootPath && (keyRel === result.oldRelativePath || keyRel.startsWith(oldPrefix))) {
            const updatedRel = keyRel === result.oldRelativePath
              ? result.relativePath
              : `${result.relativePath}${keyRel.slice(result.oldRelativePath.length)}`
            next.add(makeDirKey(rootPath, updatedRel))
          } else {
            next.add(key)
          }
        }
        return next
      })
      setDirCache((previous) => {
        const next = new Map<string, DirectoryCacheNode>()
        for (const [key, value] of previous) {
          const sep = key.indexOf('\0')
          const keyRoot = key.slice(0, sep)
          const keyRel = key.slice(sep + 1)
          if (keyRoot === rootPath && (keyRel === result.oldRelativePath || keyRel.startsWith(oldPrefix))) {
            continue
          }
          next.set(key, value)
        }
        return next
      })
    }
    void loadDirectory(rootPath, parentDir)
    if (trimmedQuery) setSearchNonce((value) => value + 1)
    onEntryRenamed?.(result)
    onMutated?.()
  }

  const handleEntryDeleted = (rootPath: string, result: DeleteFileEntryResult) => {
    const parentDir = parentRelative(result.relativePath)
    if (result.kind === 'directory') {
      const deletedPrefix = `${result.relativePath}/`
      setExpandedDirs((previous) => {
        const next = new Set<string>()
        for (const key of previous) {
          const sep = key.indexOf('\0')
          const keyRoot = key.slice(0, sep)
          const keyRel = key.slice(sep + 1)
          if (keyRoot === rootPath && (keyRel === result.relativePath || keyRel.startsWith(deletedPrefix))) continue
          next.add(key)
        }
        return next
      })
      setDirCache((previous) => {
        const next = new Map<string, DirectoryCacheNode>()
        for (const [key, value] of previous) {
          const sep = key.indexOf('\0')
          const keyRoot = key.slice(0, sep)
          const keyRel = key.slice(sep + 1)
          if (keyRoot === rootPath && (keyRel === result.relativePath || keyRel.startsWith(deletedPrefix))) continue
          next.set(key, value)
        }
        return next
      })
    }
    void loadDirectory(rootPath, parentDir)
    if (trimmedQuery) setSearchNonce((value) => value + 1)
    onEntryDeleted?.(result)
    onMutated?.()
  }

  const hasDirtyAffectedTabs = dialog?.kind === 'delete'
    ? (hasDirtyTabsUnderPath?.(dialog.root.path, dialog.entry.relativePath, dialog.entry.path) ?? false)
    : false

  return (
    <aside aria-label={title} className="flex h-full min-h-0 w-full flex-col bg-card select-none">
      {/* 顶部标题与全局工具栏 */}
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3.5">
        <FolderTree aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</h2>
        {roots.length > 1 && (
          <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10.5px] font-normal tabular-nums">
            {roots.length} 个文件夹
          </Badge>
        )}
        <IconButton
          type="button"
          size="icon-sm"
          aria-label="折叠全部文件夹"
          tooltip="折叠全部文件夹"
          disabled={Boolean(trimmedQuery) || roots.length === 0}
          onClick={collapseAll}
        >
          <ChevronsDownUp className="h-3.5 w-3.5" />
        </IconButton>
        <IconButton
          type="button"
          size="icon-sm"
          aria-label="刷新文件列表"
          tooltip="刷新文件列表"
          disabled={refreshingAll || roots.length === 0}
          onClick={() => {
            if (trimmedQuery && canSearch) setSearchNonce((value) => value + 1)
            else void refreshExpandedDirectories()
          }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshingAll || searchLoading ? 'animate-spin' : ''}`} />
        </IconButton>
        {onClose && (
          <IconButton type="button" size="icon-sm" aria-label={`关闭${title}`} tooltip="关闭" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        )}
      </header>

      {/* 多根路径搜索框 */}
      {canSearch && roots.length > 0 && (
        <div className="shrink-0 border-b border-border/70 px-3 py-2">
          <div className="relative flex items-center">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && searchQuery) {
                  event.preventDefault()
                  setSearchQuery('')
                }
              }}
              aria-label="搜索文件与目录"
              placeholder={roots.length > 1 ? `在 ${roots.length} 个文件夹中搜索文件名或路径…` : '搜索文件名或相对路径…'}
              className="h-8 pl-8 pr-7 text-xs"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 主内容区：空态、搜索结果或懒加载多根文件树 */}
      {roots.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[12px] text-muted-foreground">
          <p className="font-medium text-foreground">暂无可浏览的目录</p>
          <p>请先选择或关联至少一个目录。</p>
        </div>
      ) : canSearch && trimmedQuery ? (
        <FileSearchResults
          roots={roots}
          result={searchResult}
          loading={searchLoading}
          error={searchError}
          activeFilePath={activeFilePath}
          onRetry={() => setSearchNonce((value) => value + 1)}
          onSelectFile={handleSelectSearchFile}
          onSelectDirectory={handleSelectSearchDirectory}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5 scrollbar-thin" role="tree" aria-label="文件夹目录树">
          <div className="space-y-2">
            {roots.map((root) => {
              const rootKey = makeDirKey(root.path, '')
              const isExpanded = expandedDirs.has(rootKey)
              const rootCache = dirCache.get(rootKey)

              return (
                <section key={root.path} aria-label={root.label} className="space-y-0.5">
                  {/* 根目录标题行：单根与多根统一提供直观路径标识及按能力显示的根目录新建入口 */}
                  <div className="group flex h-8 min-w-0 items-center gap-1 rounded-lg bg-secondary/45 px-1.5 text-[12px] font-medium text-foreground">
                    <button
                      type="button"
                      title={root.path}
                      onClick={() => toggleDirectory(root, '')}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {rootCache?.loading ? (
                        <Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                      ) : isExpanded ? (
                        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      {isExpanded ? (
                        <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary/80" />
                      ) : (
                        <Folder aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary/80" />
                      )}
                      <span className="min-w-0 truncate">{root.qualifier ?? root.label}</span>
                      {root.badge && (
                        <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal">
                          {root.badge}
                        </Badge>
                      )}
                    </button>
                    {(capabilities.canCreateFile || capabilities.canCreateDirectory) && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        {capabilities.canCreateFile && (
                          <IconButton
                            type="button"
                            size="icon-sm"
                            aria-label={`在 ${root.label} 中新建文件`}
                            tooltip="新建文件"
                            className="h-6 w-6 text-muted-foreground hover:text-foreground"
                            onClick={() => setDialog({ kind: 'create-file', root, parentRelativePath: '' })}
                          >
                            <FilePlus className="h-3.5 w-3.5" />
                          </IconButton>
                        )}
                        {capabilities.canCreateDirectory && (
                          <IconButton
                            type="button"
                            size="icon-sm"
                            aria-label={`在 ${root.label} 中新建文件夹`}
                            tooltip="新建文件夹"
                            className="h-6 w-6 text-muted-foreground hover:text-foreground"
                            onClick={() => setDialog({ kind: 'create-directory', root, parentRelativePath: '' })}
                          >
                            <FolderPlus className="h-3.5 w-3.5" />
                          </IconButton>
                        )}
                      </div>
                    )}
                  </div>

                  {isExpanded && (
                    <ul role="group" className="space-y-0.5">
                      {rootCache?.error ? (
                        <li className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive-muted px-2.5 py-2 text-[11px] text-destructive">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <p className="break-words">{rootCache.error}</p>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-6 px-2 text-[11px]"
                              onClick={() => void loadDirectory(root.path, '')}
                            >
                              重试
                            </Button>
                          </div>
                        </li>
                      ) : rootCache?.listing ? (
                        <>
                          {rootCache.listing.entries.length === 0 ? (
                            <li className="px-4 py-2 text-[11px] text-muted-foreground/75">
                              {capabilities.canCreateFile || capabilities.canCreateDirectory
                                ? '（空目录，可点击右上角新建文件或文件夹）'
                                : '（空目录）'}
                            </li>
                          ) : (
                            rootCache.listing.entries.map((entry) => (
                              <FileTreeNode
                                key={entry.path}
                                root={root}
                                entry={entry}
                                depth={0}
                                capabilities={capabilities}
                                activeFilePath={activeFilePath}
                                expandedDirs={expandedDirs}
                                dirCache={dirCache}
                                makeDirKey={makeDirKey}
                                onToggleDir={toggleDirectory}
                                onRetryDir={(targetRoot, rel) => void loadDirectory(targetRoot.path, rel)}
                                onOpenFile={handleOpenTreeFile}
                                onCreateFile={(targetRoot, parentRelativePath) =>
                                  setDialog({ kind: 'create-file', root: targetRoot, parentRelativePath })
                                }
                                onCreateDirectory={(targetRoot, parentRelativePath) =>
                                  setDialog({ kind: 'create-directory', root: targetRoot, parentRelativePath })
                                }
                                onRename={(targetRoot, targetEntry) =>
                                  setDialog({ kind: 'rename', root: targetRoot, entry: targetEntry })
                                }
                                onDelete={(targetRoot, targetEntry) =>
                                  setDialog({ kind: 'delete', root: targetRoot, entry: targetEntry })
                                }
                              />
                            ))
                          )}
                          {rootCache.listing.truncated && (
                            <li className="px-4 py-1 text-[11px] text-muted-foreground">
                              条目较多，仅展示前 {rootCache.listing.entries.length} 项{canSearch ? '，可使用上方搜索定位' : ''}。
                            </li>
                          )}
                        </>
                      ) : rootCache?.loading ? (
                        <li className="flex items-center gap-2 px-4 py-2 text-[11px] text-muted-foreground">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>正在读取目录…</span>
                        </li>
                      ) : null}
                    </ul>
                  )}
                </section>
              )
            })}
          </div>
        </div>
      )}

      <FileManagerDialogs
        dialog={dialog}
        adapter={adapter}
        hasDirtyAffectedTabs={hasDirtyAffectedTabs}
        onClose={() => setDialog(null)}
        onFileCreated={handleFileCreated}
        onDirectoryCreated={handleDirectoryCreated}
        onEntryRenamed={handleEntryRenamed}
        onEntryDeleted={handleEntryDeleted}
      />
    </aside>
  )
}
