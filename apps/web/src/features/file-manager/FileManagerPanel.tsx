import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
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
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  CornerDownLeft,
  Ellipsis,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Home,
  Loader2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { formatDisplayRootPath } from '../../models/workspace/workspace-roots.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'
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
import { FileUploadDialog, type FileUploadTarget } from './FileUploadDialog.js'
import type { FileUploadOutcome, FileUploadSelectionKind } from './file-upload.js'

interface PanelUploadTarget extends FileUploadTarget {
  /** 与目录树缓存一致的挂载路径，可能与请求使用的真实根目录拼写不同。 */
  treeRoot: string
}

export interface FileManagerPanelProps {
  /** 要挂载浏览的一个或多个根目录描述；不绑定项目、会话或 Agent。 */
  roots: readonly FileRootDescriptor[]
  /** 文件数据源适配器；默认连接宿主机 `/v1/file-manager/*`，也可替换为只读或虚拟文件源。 */
  adapter?: FileManagerAdapter
  /** 面板标题，默认「文件管理器」。 */
  title?: string
  /** Gateway 宿主机用户主目录真实路径（`~` 展开结果），用于「回到 ~」与紧凑路径展示。 */
  homeDirectory?: string | null
  /** 当前是否处于用户手动切换后的自定义根目录态（为 true 时提供一键恢复默认入口）。 */
  isCustomRoot?: boolean
  /** 「恢复默认」按钮提示文案。 */
  defaultRootTooltip?: string
  /** 当前外部激活展示的文件绝对路径（用于树节点高亮）。 */
  activeFilePath: string | null
  /** 工作台切走文件管理器时关闭上传弹窗并取消未完成批次。 */
  isActive?: boolean
  /** 外部写操作（如保存编辑器）递增版本号，驱动已展开目录按需同步。 */
  refreshKey?: number
  /** 可选外部忙状态信号；由 true 变为 false 时自动刷新已展开目录。 */
  autoRefreshSignal?: boolean
  /** 判断即将删除的目标是否覆盖了已打开且未保存的编辑标签。 */
  hasDirtyTabsUnderPath?: (rootPath: string, relativePath: string, absolutePath: string) => boolean
  /** 切换当前浏览根目录；传 null 恢复上下文默认起点。 */
  onChangeRoot?: (nextRoot: string | null) => void
  /** 打开或聚焦文件编辑标签。 */
  onOpenFile: (target: { root: string; path: string; initialMode?: 'edit' | 'preview' }) => void
  /** 文件或目录重命名成功后同步已打开标签。 */
  onEntryRenamed?: (result: RenameFileEntryResult) => void
  /** 当前挂载根目录本身重命名成功后回调。 */
  onRootRenamed?: (result: RenameFileEntryResult) => void
  /** 文件或目录删除成功后关闭受影响标签。 */
  onEntryDeleted?: (result: DeleteFileEntryResult) => void
  /** 当前挂载根目录本身删除成功后回调，附带删除前已知的上级目录路径。 */
  onRootDeleted?: (result: DeleteFileEntryResult, parentDirectory: string | null) => void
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

function getPathBasename(dirPath: string): string {
  const segments = dirPath.replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean)
  return segments.at(-1) || dirPath
}

/**
 * 通用多根目录文件管理器面板。
 * 支持根目录路径切换（回到 `~` / 上级目录 / 路径输入 / 子目录设为根目录）、多根折叠懒加载、
 * 跨根目录文件名搜索，以及按适配器能力启用上传、新建、重命名与删除。
 */
export function FileManagerPanel({
  roots,
  adapter = localFileManagerAdapter,
  title = '文件管理器',
  homeDirectory = null,
  isCustomRoot = false,
  defaultRootTooltip = '恢复默认起点',
  activeFilePath,
  isActive = true,
  refreshKey = 0,
  autoRefreshSignal = false,
  hasDirtyTabsUnderPath,
  onChangeRoot,
  onOpenFile,
  onEntryRenamed,
  onRootRenamed,
  onEntryDeleted,
  onRootDeleted,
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
  const [pathInput, setPathInput] = useState(() => (
    roots.length === 1 ? formatDisplayRootPath(roots[0]!.path, homeDirectory) : ''
  ))
  const [navigatingRoot, setNavigatingRoot] = useState(false)
  const [navigationError, setNavigationError] = useState('')
  const [dialog, setDialog] = useState<FileManagerDialogState | null>(null)
  const [uploadTarget, setUploadTarget] = useState<PanelUploadTarget | null>(null)
  const [refreshingAll, setRefreshingAll] = useState(false)

  const controllersRef = useRef(new Map<string, AbortController>())
  const navControllerRef = useRef<AbortController | null>(null)
  const refreshAfterUpload = useRef<((target: PanelUploadTarget, results: readonly FileUploadOutcome[]) => void) | null>(null)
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
  const singleRoot = roots.length === 1 ? roots[0]! : null
  const singleRootCache = singleRoot ? dirCache.get(makeDirKey(singleRoot.path, '')) : undefined
  const singleRootParent = singleRootCache?.listing?.parentDirectory ?? null

  const abortAllDirectoryRequests = useCallback(() => {
    for (const controller of controllersRef.current.values()) controller.abort()
    controllersRef.current.clear()
  }, [])

  useEffect(() => () => {
    refreshAfterUpload.current = null
    abortAllDirectoryRequests()
    navControllerRef.current?.abort()
  }, [abortAllDirectoryRequests])

  useEffect(() => {
    if (!isActive || !adapter.uploadFile) setUploadTarget(null)
  }, [isActive, adapter])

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

  // 当根目录集合或适配器切换时重置缓存、同步路径栏并默认展开全部根目录。
  useEffect(() => {
    abortAllDirectoryRequests()
    navControllerRef.current?.abort()
    setNavigatingRoot(false)
    setNavigationError('')
    setPathInput(roots.length === 1 ? formatDisplayRootPath(roots[0]!.path, homeDirectory) : '')
    const initialExpanded = new Set(roots.map((root) => makeDirKey(root.path, '')))
    setExpandedDirs(initialExpanded)
    setDirCache(new Map())
    setSearchResult(null)
    setSearchError('')
    for (const root of roots) {
      void loadDirectory(root.path, '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按稳定序列化键监听根目录与适配器变化，避免数组引用变化触发抖动。
  }, [rootsKey, adapter, homeDirectory])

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

  const handleNavigateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!onChangeRoot) return
    const trimmed = pathInput.trim()
    if (!trimmed) return
    navControllerRef.current?.abort()
    const controller = new AbortController()
    navControllerRef.current = controller
    setNavigatingRoot(true)
    setNavigationError('')
    try {
      const listing = await adapter.listDirectory({ root: trimmed }, controller.signal)
      if (controller.signal.aborted) return
      setPathInput(formatDisplayRootPath(listing.root, homeDirectory))
      if (singleRoot && listing.root === singleRoot.path) {
        setDirCache((previous) => {
          const next = new Map(previous)
          next.set(makeDirKey(listing.root, ''), { listing, loading: false })
          return next
        })
      } else {
        onChangeRoot(listing.root)
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setNavigationError(cause instanceof Error ? cause.message : '无法切换到目标目录')
      }
    } finally {
      if (navControllerRef.current === controller) {
        navControllerRef.current = null
        setNavigatingRoot(false)
      }
    }
  }

  const handleGoHome = () => {
    if (!onChangeRoot) return
    setNavigationError('')
    const target = homeDirectory ?? '~'
    if (singleRoot && singleRoot.path === target && !isCustomRoot) {
      void loadDirectory(singleRoot.path, '')
      return
    }
    onChangeRoot(target)
  }

  const handleGoParent = () => {
    if (!onChangeRoot || !singleRootParent) return
    setNavigationError('')
    onChangeRoot(singleRootParent)
  }

  const handleSetDirectoryAsRoot = (_root: FileRootDescriptor, entry: FileEntry) => {
    if (!onChangeRoot || entry.kind !== 'directory') return
    setNavigationError('')
    setSearchQuery('')
    onChangeRoot(entry.path)
  }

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
    if (result.oldRelativePath === '') {
      onRootRenamed?.(result)
      onEntryRenamed?.(result)
      onMutated?.()
      return
    }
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
    if (result.relativePath === '') {
      const parentDirectory = dirCache.get(makeDirKey(rootPath, ''))?.listing?.parentDirectory ?? null
      onRootDeleted?.(result, parentDirectory)
      onEntryDeleted?.(result)
      onMutated?.()
      return
    }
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

  const handleOpenUpload = (root: FileRootDescriptor, entry: FileEntry, kind: FileUploadSelectionKind) => {
    if (!adapter.uploadFile) return
    const rootListing = dirCache.get(makeDirKey(root.path, ''))?.listing
    setUploadTarget({
      treeRoot: root.path,
      destination: { root: rootListing?.root ?? root.path, directory: entry.relativePath },
      kind,
      displayPath: entry.path,
    })
  }

  // 批次结束时读取当前树状态，只同步目标及受影响的已缓存目录。
  refreshAfterUpload.current = (target, results) => {
    const touched = results.filter((result) => result.status !== 'skipped')
    if (touched.length === 0) return
    const { treeRoot } = target
    const directory = target.destination.directory ?? ''
    if (roots.some((root) => root.path === treeRoot)) {
      const toRefresh = new Set([directory])
      for (const result of touched) {
        const relativePath = result.status === 'uploaded'
          ? result.entry.relativePath
          : [directory, result.item.path].filter(Boolean).join('/')
        let parent = parentRelative(relativePath)
        while (parent && parent !== directory) {
          const key = makeDirKey(treeRoot, parent)
          if (dirCache.has(key) || expandedRef.current.has(key)) toRefresh.add(parent)
          parent = parentRelative(parent)
        }
      }
      for (const relativePath of toRefresh) void loadDirectory(treeRoot, relativePath)
    }
    if (trimmedQuery) setSearchNonce((value) => value + 1)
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

      {/* 根目录路径导航栏：支持回到 ~、进入上级目录、路径回车跳转与恢复默认 */}
      {onChangeRoot && (
        <div className="shrink-0 space-y-1.5 border-b border-border/70 px-3 py-2">
          <form onSubmit={(event) => { void handleNavigateSubmit(event) }} className="flex items-center gap-1">
            <IconButton
              type="button"
              size="icon-sm"
              aria-label="回到用户主目录 (~)"
              tooltip="回到用户主目录 (~)"
              disabled={navigatingRoot}
              onClick={handleGoHome}
              className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
            >
              <Home className="h-3.5 w-3.5" />
            </IconButton>
            <IconButton
              type="button"
              size="icon-sm"
              aria-label="进入上级目录"
              tooltip={singleRootParent ? `进入上级目录 (${formatDisplayRootPath(singleRootParent, homeDirectory)})` : '已达根目录或多目录模式'}
              disabled={navigatingRoot || !singleRootParent}
              onClick={handleGoParent}
              className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </IconButton>
            <div className="relative flex min-w-0 flex-1 items-center">
              <Input
                type="text"
                value={pathInput}
                disabled={navigatingRoot}
                onChange={(event) => {
                  setPathInput(event.target.value)
                  if (navigationError) setNavigationError('')
                }}
                aria-label="切换浏览根目录路径"
                title={singleRoot?.path ?? '输入绝对路径或 ~/路径 后回车切换'}
                placeholder={roots.length > 1 ? '输入绝对路径或 ~/路径 切换目录…' : '输入绝对路径或 ~/路径…'}
                className="h-7 pr-7 font-mono text-[11px]"
              />
              <button
                type="submit"
                aria-label="跳转到该目录"
                title="跳转到该目录"
                disabled={navigatingRoot || !pathInput.trim()}
                className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground disabled:opacity-40"
              >
                {navigatingRoot ? <Loader2 className="h-3 w-3 animate-spin" /> : <CornerDownLeft className="h-3 w-3" />}
              </button>
            </div>
            {isCustomRoot && (
              <IconButton
                type="button"
                size="icon-sm"
                aria-label={defaultRootTooltip}
                tooltip={defaultRootTooltip}
                disabled={navigatingRoot}
                onClick={() => {
                  setNavigationError('')
                  onChangeRoot(null)
                }}
                className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </IconButton>
            )}
          </form>
          {navigationError && (
            <p role="alert" className="break-words px-0.5 text-[11px] text-destructive">
              {navigationError}
            </p>
          )}
        </div>
      )}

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
          <p>请先选择或输入至少一个宿主机目录。</p>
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
              const canModifyRoot =
                (capabilities.canRename || capabilities.canDelete) &&
                Boolean(rootCache?.listing && rootCache.listing.parentDirectory !== null)
              const rootEntry: FileEntry | null = rootCache?.listing
                ? {
                    name: getPathBasename(rootCache.listing.directory),
                    relativePath: '',
                    path: rootCache.listing.directory,
                    kind: 'directory',
                  }
                : null
              const canUploadHere = Boolean(adapter.uploadFile && rootEntry)

              return (
                <section key={root.path} aria-label={root.label} className="space-y-0.5">
                  {/* 根目录标题行：单根与多根统一提供直观路径标识及按能力显示的根目录操作入口 */}
                  <div className="group flex h-8 min-w-0 items-center gap-1 rounded-lg bg-secondary/45 px-1.5 text-[12px] font-medium text-foreground">
                    <button
                      type="button"
                      title={rootCache?.listing?.directory ?? root.path}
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
                    {(capabilities.canCreateFile || capabilities.canCreateDirectory || canModifyRoot || canUploadHere) && (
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
                        {(canModifyRoot || canUploadHere) && rootEntry && (
                          <DropdownMenu modal={false}>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`管理根目录 ${root.label}`}
                                title="更多目录操作"
                                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                              >
                                <Ellipsis className="h-3.5 w-3.5" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="w-40"
                              onCloseAutoFocus={(event) => event.preventDefault()}
                            >
                              {canUploadHere && (
                                <>
                                  <DropdownMenuItem onSelect={() => handleOpenUpload(root, rootEntry, 'files')}>
                                    <Upload className="h-3.5 w-3.5 text-muted-foreground" />
                                    <span>上传文件</span>
                                  </DropdownMenuItem>
                                  <DropdownMenuItem onSelect={() => handleOpenUpload(root, rootEntry, 'folder')}>
                                    <Upload className="h-3.5 w-3.5 text-muted-foreground" />
                                    <span>上传文件夹</span>
                                  </DropdownMenuItem>
                                  {canModifyRoot && <DropdownMenuSeparator />}
                                </>
                              )}
                              {canModifyRoot && capabilities.canRename && (
                                <DropdownMenuItem onSelect={() => setDialog({ kind: 'rename', root, entry: rootEntry })}>
                                  <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                                  <span>重命名根目录</span>
                                </DropdownMenuItem>
                              )}
                              {canModifyRoot && capabilities.canDelete && (
                                <DropdownMenuItem
                                  onSelect={() => setDialog({ kind: 'delete', root, entry: rootEntry })}
                                  className="text-destructive data-highlighted:bg-destructive-muted data-highlighted:text-destructive"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  <span>删除根目录</span>
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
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
                                onSetAsRoot={onChangeRoot ? handleSetDirectoryAsRoot : undefined}
                                onCreateFile={(targetRoot, parentRelativePath) =>
                                  setDialog({ kind: 'create-file', root: targetRoot, parentRelativePath })
                                }
                                onCreateDirectory={(targetRoot, parentRelativePath) =>
                                  setDialog({ kind: 'create-directory', root: targetRoot, parentRelativePath })
                                }
                                onUpload={adapter.uploadFile ? handleOpenUpload : undefined}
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

      {isActive && uploadTarget && adapter.uploadFile && (
        <FileUploadDialog
          target={uploadTarget}
          upload={adapter.uploadFile}
          onClose={() => setUploadTarget(null)}
          onFinished={(results) => refreshAfterUpload.current?.(uploadTarget, results)}
        />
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
