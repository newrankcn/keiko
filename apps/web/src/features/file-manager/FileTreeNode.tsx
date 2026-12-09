import type { DirectoryListing, FileEntry } from '@keiko/protocol/gateway'
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Ellipsis,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Loader2,
  Pencil,
  Trash2,
  Upload,
} from 'lucide-react'
import { Button } from '../../ui/button.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js'
import type { FileRootDescriptor } from './adapter.js'
import type { FileUploadSelectionKind } from './file-upload.js'

/** 单个目录节点的缓存状态。 */
export interface DirectoryCacheNode {
  listing?: DirectoryListing
  loading: boolean
  error?: string
}

/** 根据当前 FileManagerAdapter 能力派生的节点操作权限。 */
export interface FileTreeCapabilities {
  readonly canCreateFile: boolean
  readonly canCreateDirectory: boolean
  readonly canRename: boolean
  readonly canDelete: boolean
}

export interface FileTreeNodeProps {
  root: FileRootDescriptor
  entry: FileEntry
  depth: number
  capabilities: FileTreeCapabilities
  activeFilePath: string | null
  expandedDirs: ReadonlySet<string>
  dirCache: ReadonlyMap<string, DirectoryCacheNode>
  makeDirKey: (rootPath: string, relativePath: string) => string
  onToggleDir: (root: FileRootDescriptor, relativePath: string) => void
  onRetryDir: (root: FileRootDescriptor, relativePath: string) => void
  onOpenFile: (root: FileRootDescriptor, entry: FileEntry) => void
  onSetAsRoot?: (root: FileRootDescriptor, entry: FileEntry) => void
  onCreateFile: (root: FileRootDescriptor, parentRelativePath: string) => void
  onCreateDirectory: (root: FileRootDescriptor, parentRelativePath: string) => void
  /** 只在可上传的文件源上提供，目录节点传入自己的位置。 */
  onUpload?: (root: FileRootDescriptor, directory: FileEntry, kind: FileUploadSelectionKind) => void
  onRename: (root: FileRootDescriptor, entry: FileEntry) => void
  onDelete: (root: FileRootDescriptor, entry: FileEntry) => void
}

/** 递归渲染文件管理器目录树中的单个条目，按需展开子目录并根据适配器能力提供上下文菜单。 */
export function FileTreeNode({
  root,
  entry,
  depth,
  capabilities,
  activeFilePath,
  expandedDirs,
  dirCache,
  makeDirKey,
  onToggleDir,
  onRetryDir,
  onOpenFile,
  onSetAsRoot,
  onCreateFile,
  onCreateDirectory,
  onUpload,
  onRename,
  onDelete,
}: FileTreeNodeProps) {
  const isDirectory = entry.kind === 'directory'
  const isSymlink = entry.kind === 'symlink'
  const dirKey = isDirectory ? makeDirKey(root.path, entry.relativePath) : ''
  const isExpanded = isDirectory && expandedDirs.has(dirKey)
  const cacheNode = isDirectory ? dirCache.get(dirKey) : undefined
  const isActiveFile = !isDirectory && activeFilePath === entry.path
  const paddingLeft = depth * 14 + 8

  const hasNavigationActions = isDirectory && Boolean(onSetAsRoot)
  const hasCreateActions = isDirectory && (capabilities.canCreateFile || capabilities.canCreateDirectory || Boolean(onUpload))
  const hasModifyActions = capabilities.canRename || capabilities.canDelete
  const hasMenuActions = !isSymlink && (hasNavigationActions || hasCreateActions || hasModifyActions)

  return (
    <li>
      <div
        className={`group flex h-7 min-w-0 items-center gap-1 rounded-md pr-1 text-[12px] transition-colors ${
          isActiveFile
            ? 'bg-secondary text-foreground font-medium'
            : isSymlink
              ? 'text-muted-foreground/75 hover:bg-accent/40'
              : 'text-foreground/90 hover:bg-accent/60'
        }`}
        style={{ paddingLeft }}
      >
        <button
          type="button"
          disabled={isSymlink}
          title={isSymlink ? `${entry.path}（符号链接，暂不支持在文件管理器中打开或修改）` : entry.path}
          onClick={() => {
            if (isDirectory) onToggleDir(root, entry.relativePath)
            else if (!isSymlink) onOpenFile(root, entry)
          }}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-default"
        >
          {isDirectory ? (
            cacheNode?.loading ? (
              <Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : isExpanded ? (
              <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )
          ) : (
            <span aria-hidden="true" className="w-3.5 shrink-0" />
          )}

          {isDirectory ? (
            isExpanded ? (
              <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Folder aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )
          ) : isSymlink ? (
            <Link2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
          ) : (
            <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}

          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        </button>

        {hasMenuActions && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`操作 ${entry.name}`}
                title="更多操作"
                className="h-5 w-5 shrink-0 rounded-full text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={(event) => event.stopPropagation()}
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-40"
              onClick={(event) => event.stopPropagation()}
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              {hasNavigationActions && (
                <>
                  <DropdownMenuItem onSelect={() => onSetAsRoot?.(root, entry)}>
                    <CornerDownRight className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>设为当前根目录</span>
                  </DropdownMenuItem>
                  {(hasCreateActions || hasModifyActions) && <DropdownMenuSeparator />}
                </>
              )}
              {hasCreateActions && (
                <>
                  {capabilities.canCreateFile && (
                    <DropdownMenuItem onSelect={() => onCreateFile(root, entry.relativePath)}>
                      <FilePlus className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>新建文件</span>
                    </DropdownMenuItem>
                  )}
                  {capabilities.canCreateDirectory && (
                    <DropdownMenuItem onSelect={() => onCreateDirectory(root, entry.relativePath)}>
                      <FolderPlus className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>新建文件夹</span>
                    </DropdownMenuItem>
                  )}
                  {onUpload && (
                    <>
                      <DropdownMenuItem onSelect={() => onUpload(root, entry, 'files')}>
                        <Upload className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>上传文件</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => onUpload(root, entry, 'folder')}>
                        <Upload className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>上传文件夹</span>
                      </DropdownMenuItem>
                    </>
                  )}
                  {hasModifyActions && <DropdownMenuSeparator />}
                </>
              )}
              {capabilities.canRename && (
                <DropdownMenuItem onSelect={() => onRename(root, entry)}>
                  <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>重命名</span>
                </DropdownMenuItem>
              )}
              {capabilities.canDelete && (
                <DropdownMenuItem
                  onSelect={() => onDelete(root, entry)}
                  className="text-destructive data-highlighted:bg-destructive-muted data-highlighted:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {isDirectory && isExpanded && (
        <ul role="group">
          {cacheNode?.error ? (
            <li
              className="flex items-center gap-2 py-1 pr-2 text-[11px] text-destructive"
              style={{ paddingLeft: (depth + 1) * 14 + 22 }}
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate" title={cacheNode.error}>{cacheNode.error}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-[11px]"
                onClick={() => onRetryDir(root, entry.relativePath)}
              >
                重试
              </Button>
            </li>
          ) : cacheNode?.listing ? (
            <>
              {cacheNode.listing.entries.length === 0 ? (
                <li
                  className="py-1 text-[11px] text-muted-foreground/75"
                  style={{ paddingLeft: (depth + 1) * 14 + 22 }}
                >
                  （空文件夹）
                </li>
              ) : (
                cacheNode.listing.entries.map((child) => (
                  <FileTreeNode
                    key={child.path}
                    root={root}
                    entry={child}
                    depth={depth + 1}
                    capabilities={capabilities}
                    activeFilePath={activeFilePath}
                    expandedDirs={expandedDirs}
                    dirCache={dirCache}
                    makeDirKey={makeDirKey}
                    onToggleDir={onToggleDir}
                    onRetryDir={onRetryDir}
                    onOpenFile={onOpenFile}
                    onSetAsRoot={onSetAsRoot}
                    onCreateFile={onCreateFile}
                    onCreateDirectory={onCreateDirectory}
                    onUpload={onUpload}
                    onRename={onRename}
                    onDelete={onDelete}
                  />
                ))
              )}
              {cacheNode.listing.truncated && (
                <li
                  className="py-1 text-[11px] text-muted-foreground"
                  style={{ paddingLeft: (depth + 1) * 14 + 22 }}
                >
                  目录项过多，仅显示前 {cacheNode.listing.entries.length} 项，可使用上方搜索快速定位。
                </li>
              )}
            </>
          ) : null}
        </ul>
      )}
    </li>
  )
}
