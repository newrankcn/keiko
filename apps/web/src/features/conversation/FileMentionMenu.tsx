import { ArrowLeft, ChevronRight, File, Folder, Loader2, RefreshCw, X } from 'lucide-react'
import type { useFileMentions } from './useFileMentions.js'

/** 与输入框共享焦点的 @文件候选；目录可直接引用，也可进入后继续选择。 */
export function FileMentionMenu({ menu }: { menu: ReturnType<typeof useFileMentions> }) {
  if (!menu.open) return null
  const title = menu.sessionFiles ? '引用会话文件' : '引用文件或目录'
  return (
    <div
      className="absolute bottom-full left-0 z-30 mb-2 flex max-h-[min(360px,45dvh)] w-full flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[var(--shadow-keiko-float)] [transform-origin:bottom_center] motion-safe:animate-keiko-popover-in"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs">
        {menu.canGoBack && <button type="button" tabIndex={-1} aria-label="返回上级目录" onClick={() => menu.browse()}
          className="rounded p-1 hover:bg-secondary"><ArrowLeft className="h-3.5 w-3.5" /></button>}
        <span className="shrink-0 font-medium">{title}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={menu.sessionFiles ? undefined : menu.directory ?? undefined}>
          {!menu.sessionFiles && menu.directory}
        </span>
        <button type="button" tabIndex={-1} aria-label="关闭文件选择" onClick={menu.close} className="rounded p-1 hover:bg-secondary"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div id={menu.listId} role="listbox" aria-label={title} aria-busy={menu.loading} className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
        {menu.loading ? <div role="status" className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"><Loader2 aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />{menu.sessionFiles ? '正在查找会话文件…' : '正在查找文件和目录…'}</div>
          : menu.error ? <div role="status" className="flex items-center justify-between gap-2 px-3 py-3 text-xs text-muted-foreground">
            <span>{menu.error}</span>
            {menu.canSearch && <button type="button" tabIndex={-1} aria-label="重试加载文件" onClick={menu.retry} className="rounded p-1 hover:bg-secondary"><RefreshCw className="h-3.5 w-3.5" /></button>}
          </div>
          : menu.entries.length === 0 ? <p role="status" className="px-3 py-3 text-xs text-muted-foreground">{menu.sessionFiles ? '没有匹配的文件' : '没有找到文件或目录，可修改搜索词或返回上级目录'}</p>
          : menu.entries.map((entry, index) => (
            <div key={entry.path} id={`${menu.listId}-${index}`} role="option" aria-selected={index === menu.activeIndex}
              className={`flex items-center rounded-lg text-left text-xs hover:bg-secondary ${index === menu.activeIndex ? 'bg-secondary' : ''}`}>
              <button type="button" tabIndex={-1} title={menu.sessionFiles ? entry.name : entry.path} onClick={() => menu.select(entry)} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left">
                {entry.kind === 'directory' ? <Folder className="h-4 w-4 shrink-0 text-muted-foreground" /> : <File className="h-4 w-4 shrink-0 text-muted-foreground" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{entry.name}</span>
                  {entry.relativePath !== entry.name && <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{entry.relativePath}</span>}
                </span>
                <span className="shrink-0 text-[10px] text-muted-foreground">{entry.kind === 'directory' ? '目录' : '文件'}</span>
              </button>
              {entry.kind === 'directory' && <button type="button" tabIndex={-1} aria-label={`进入目录 ${entry.name}`} title="进入目录（→）"
                onClick={() => menu.browse(entry.path)} className="mr-1 rounded p-2 hover:bg-background"><ChevronRight className="h-3.5 w-3.5" /></button>}
            </div>
          ))}
      </div>
      <div className="shrink-0 border-t border-border px-3 py-2 text-[10px] text-muted-foreground">
        {menu.truncated && <p className="mb-1">结果未全部展示，请输入更完整的名称{!menu.sessionFiles && '或进入子目录查找'}。</p>}
        ↑↓ 选择 · Enter / Tab 引用{!menu.sessionFiles && ' · → 进入目录 · ← 返回'} · Esc 关闭
      </div>
    </div>
  )
}
