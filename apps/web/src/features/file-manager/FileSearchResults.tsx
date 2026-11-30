import type { FileSearchMatch, FileSearchResult } from '@keiko/protocol/gateway'
import { AlertCircle, FileText, Folder, Loader2, SearchX } from 'lucide-react'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import type { FileRootDescriptor } from './adapter.js'

export interface FileSearchResultsProps {
  roots: readonly FileRootDescriptor[]
  result: FileSearchResult | null
  loading: boolean
  error: string
  activeFilePath: string | null
  onRetry: () => void
  onSelectFile: (root: FileRootDescriptor, match: FileSearchMatch) => void
  onSelectDirectory: (root: FileRootDescriptor, match: FileSearchMatch) => void
}

/** 跨多根目录路径搜索结果视图；多文件夹时按根目录分组并标明来源。 */
export function FileSearchResults({
  roots,
  result,
  loading,
  error,
  activeFilePath,
  onRetry,
  onSelectFile,
  onSelectDirectory,
}: FileSearchResultsProps) {
  if (loading && !result) {
    return (
      <div role="status" className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>正在搜索文件夹…</span>
      </div>
    )
  }

  if (error) {
    return (
      <div role="alert" className="flex flex-col items-center justify-center gap-2.5 px-6 py-10 text-center text-xs text-muted-foreground">
        <AlertCircle className="h-5 w-5 text-destructive" />
        <p className="break-words text-destructive">{error}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          重试搜索
        </Button>
      </div>
    )
  }

  if (!result) return null

  const rootByPath = new Map(roots.map((item) => [item.path, item] as const))
  const grouped = new Map<string, FileSearchMatch[]>()
  for (const match of result.matches) {
    const list = grouped.get(match.root) ?? []
    list.push(match)
    grouped.set(match.root, list)
  }

  const orderedGroups = roots
    .map((root) => ({ root, matches: grouped.get(root.path) ?? [] }))
    .filter((group) => group.matches.length > 0)

  for (const [rootPath, matches] of grouped.entries()) {
    if (!rootByPath.has(rootPath)) {
      const fallbackLabel = rootPath.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || rootPath
      orderedGroups.push({
        root: { path: rootPath, label: fallbackLabel },
        matches,
      })
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2 scrollbar-thin">
      {result.rootErrors && result.rootErrors.length > 0 && (
        <div className="mb-2 space-y-1">
          {result.rootErrors.map((item) => (
            <div
              key={item.root}
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive-muted px-2.5 py-2 text-[11px] text-destructive"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-all">
                {item.root}：{item.message}
              </span>
            </div>
          ))}
        </div>
      )}

      {orderedGroups.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center text-xs text-muted-foreground">
          <SearchX className="h-5 w-5" />
          <p>未找到与“{result.query}”匹配的文件或文件夹</p>
          <p className="text-[11px] opacity-80">支持按相对路径多词搜索；搜索默认跳过 .git、node_modules 与常见产物目录</p>
        </div>
      ) : (
        <div className="space-y-3">
          {orderedGroups.map(({ root, matches }) => (
            <section key={root.path} aria-label={`${root.label} 搜索结果`} className="space-y-0.5">
              {roots.length > 1 && (
                <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-muted-foreground" title={root.path}>
                  <Folder aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{root.qualifier ?? root.label}</span>
                  {root.badge && (
                    <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                      {root.badge}
                    </Badge>
                  )}
                  <span className="ml-auto text-[10px] tabular-nums opacity-75">{matches.length}</span>
                </div>
              )}

              <ul className="space-y-0.5">
                {matches.map((match) => {
                  const isActive = activeFilePath !== null && activeFilePath === match.path
                  const parentDir = match.relativePath.includes('/')
                    ? match.relativePath.slice(0, match.relativePath.lastIndexOf('/'))
                    : ''
                  return (
                    <li key={`${match.root}:${match.relativePath}`}>
                      <button
                        type="button"
                        title={match.path}
                        onClick={() => {
                          if (match.kind === 'directory') onSelectDirectory(root, match)
                          else onSelectFile(root, match)
                        }}
                        className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                          isActive
                            ? 'bg-secondary text-foreground font-medium'
                            : 'text-foreground/90 hover:bg-accent/60'
                        }`}
                      >
                        {match.kind === 'directory' ? (
                          <Folder aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{match.name}</span>
                          {parentDir && (
                            <span className="block truncate font-mono text-[10.5px] text-muted-foreground">
                              {parentDir}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      {result.truncated && (
        <p className="px-2 pt-3 text-[11px] text-muted-foreground">
          仅展示前 {result.matches.length} 项匹配结果，请输入更具体的路径关键词缩小范围（搜索默认跳过 .git、node_modules 与常见产物目录）。
        </p>
      )}
    </div>
  )
}
