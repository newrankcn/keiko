import { memo, useMemo, useState } from 'react'
import type { ConversationRunView, ConversationToolView, ToolFileChange } from '@keiko/protocol/gateway'
import { ChevronRight, FileDiff, FilePenLine, X } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { DiffView } from '../../ui/diff-view.js'
import { IconButton } from '../../ui/icon-button.js'
import { MarkdownChangePreview, type MarkdownChangePreviewContext } from './MarkdownChangePreview.js'

/** 按工具实际采集的绝对路径聚合文件差异；不从参数推断修改事实。 */
function collectChangedFiles(views: readonly ConversationRunView[]) {
  const files = new Map<string, { path: string; calls: { view: ConversationRunView; tool: ConversationToolView; change: ToolFileChange | null }[] }>()
  const seen = new Set<string>()
  for (const view of views) {
    for (const tool of view.tools) {
      const id = `${view.run.id}:${tool.toolCallId}`
      if (seen.has(id) || (tool.name !== 'edit' && tool.name !== 'write')) continue
      seen.add(id)
      const change = tool.result?.fileChange
      if (!change) continue
      const path = normalizePath(change.path)
      const key = path
      const file = files.get(key)
      const call = { view, tool, change: change ?? null }
      if (file) file.calls.push(call)
      else files.set(key, { path, calls: [call] })
    }
  }
  return [...files.values()]
}

/** 仅规范化历史展示路径，不访问文件系统或解析脚本。 */
function normalizePath(path: string): string {
  const value = path.replace(/\\/g, '/')
  const parts = value.split('/')
  const normalized: string[] = []
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..' && normalized.length && normalized.at(-1) !== '..' && normalized.at(-1) !== '') normalized.pop()
    else if (part !== '..' || normalized.at(-1) !== '') normalized.push(part)
  }
  return normalized.join('/')
}

/** 回复结束后汇总原任务及接续修改；侧栏仅展示实际保存的操作差异。 */
export const RunFileChanges = memo(function RunFileChanges({ views, onOpenFileChange }: {
  views: readonly ConversationRunView[]
  onOpenFileChange: (path: string, views: readonly ConversationRunView[]) => void
}) {
  const files = useMemo(() => collectChangedFiles(views), [views])
  if (!files.length) return null
  const calls = files.flatMap((file) => file.calls)
  const additions = calls.reduce((sum, call) => sum + (call.change?.additions ?? 0), 0)
  const deletions = calls.reduce((sum, call) => sum + (call.change?.deletions ?? 0), 0)
  const complete = calls.every((call) => call.change?.additions != null && call.change.deletions != null)
  const hasStats = calls.some((call) => call.change?.additions != null)
  return <section aria-label="本次修改的文件" className="overflow-hidden rounded-lg border border-border/70 text-[12px]">
    <div className="flex items-center gap-2.5 border-b border-border/70 bg-muted/30 px-3 py-2.5">
      <FileDiff aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 font-medium">本次修改 · {files.length} 个文件</span>
      {hasStats && <ChangeTotals additions={additions} deletions={deletions} />}
    </div>
    {(calls.length > files.length || !complete) && <p className="px-3 pt-2 text-[11px] text-muted-foreground">
      {calls.length > files.length ? '行数按各次操作累计。' : ''}{!complete ? '部分操作未记录行数或差异。' : ''}
    </p>}
    <div className="max-h-96 overflow-y-auto p-1.5">
      {files.map((file) => {
        const label = file.path
        const separator = label.lastIndexOf('/')
        const known = file.calls.every((call) => call.change?.additions != null && call.change.deletions != null)
        const added = file.calls[0]?.change?.kind === 'added'
        return <button key={`${file.calls[0]?.view.run.id}:${file.path}`} type="button"
          onClick={() => onOpenFileChange(file.path, [...new Set(file.calls.map((call) => call.view))])}
          className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-2 text-left hover:bg-accent/50 focus-visible:outline focus-visible:outline-ring" aria-label={`在侧栏查看文件差异：${label}`}>
          <FilePenLine aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate" title={file.path}>
            <span className="text-muted-foreground">{label.slice(0, separator + 1)}</span>{label.slice(separator + 1)}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">{added ? '新增' : '修改'}</span>
          {known && <ChangeTotals additions={file.calls.reduce((sum, call) => sum + (call.change?.additions ?? 0), 0)}
            deletions={file.calls.reduce((sum, call) => sum + (call.change?.deletions ?? 0), 0)} />}
          <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
      })}
    </div>
  </section>
})

/** 差异沿用历史记录；Markdown 预览仅在选中时读取当前正文，不从补丁拼接文件。 */
export function RunFileChangePanel({ views, path, previewContext, isActive = true, onClose }: {
  views: readonly ConversationRunView[]
  path: string
  previewContext: MarkdownChangePreviewContext
  isActive?: boolean
  onClose?: () => void
}) {
  const [showPreview, setShowPreview] = useState(false)
  const file = useMemo(() => collectChangedFiles(views).find((item) => item.path === path), [views, path])
  const recordedPath = file?.calls.at(-1)?.change?.path
  const markdownPath = recordedPath && /\.(?:md|markdown|mdown)$/i.test(recordedPath) ? recordedPath : undefined
  const previewPath = showPreview ? markdownPath : undefined
  const fileName = path.replace(/\\/g, '/').split('/').at(-1) || path
  const calls = file?.calls ?? []
  const complete = calls.every((call) => call.change?.additions != null && call.change.deletions != null)
  const hasStats = calls.some((call) => call.change?.additions != null)
  return <aside aria-label="文件修改差异" className="flex h-full min-h-0 w-full flex-col bg-card">
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
      <FileDiff aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={path}>{fileName}</h2>
      {hasStats && <ChangeTotals additions={calls.reduce((sum, call) => sum + (call.change?.additions ?? 0), 0)}
        deletions={calls.reduce((sum, call) => sum + (call.change?.deletions ?? 0), 0)} />}
      {markdownPath && <div role="group" aria-label="文件视图" className="flex shrink-0 gap-0.5">
        <Button type="button" variant={showPreview ? 'ghost' : 'secondary'} size="sm" className="px-2" aria-pressed={!showPreview} onClick={() => setShowPreview(false)}>差异</Button>
        <Button type="button" variant={showPreview ? 'secondary' : 'ghost'} size="sm" className="px-2" aria-pressed={showPreview} onClick={() => setShowPreview(true)}>预览</Button>
      </div>}
      {onClose && <IconButton aria-label="关闭文件差异" tooltip="关闭文件差异" size="icon-sm" onClick={onClose}>
        <X className="h-4 w-4" />
      </IconButton>}
    </header>
    <div className="shrink-0 space-y-1 border-b border-border/60 px-4 py-2 text-[11px] text-muted-foreground">
      <p className="break-all">{path}</p>
      {previewPath ? <p>当前文件 · 只读</p> : (
        <p>本轮修改差异{calls.length > 1 ? ' · 行数按各次操作累计' : ''}{!complete ? ' · 部分操作未记录行数或差异' : ''}</p>
      )}
    </div>
    {previewPath && isActive && <MarkdownChangePreview context={previewContext} path={previewPath} />}
    <div hidden={Boolean(previewPath)} className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
      {!file && <p className="text-[12px] text-muted-foreground">此任务未记录该文件的修改。</p>}
      {calls.map(({ view, tool, change }, index) => {
        const callTitle = calls.length > 1 ? `第 ${index + 1} 次${tool.name === 'write' ? '写入' : '编辑'}` : undefined
        return <div key={`${view.run.id}:${tool.toolCallId}`}>
          {change?.patch ? (
            <DiffView patch={change.patch} title={callTitle} label={`${fileName} 的差异`} />
          ) : (
            <>
              {callTitle && <p className="mb-1 text-[11px] text-muted-foreground">{callTitle}</p>}
              <p className="text-[11px] text-muted-foreground">{change ? '此文件未记录文本差异（大文件、二进制文件或原内容不可用）。' : '此历史操作未保存文件差异。'}</p>
            </>
          )}
          {change?.patchTruncated && <p className="mt-1 text-[11px] text-muted-foreground">差异内容过长，已截断；行数统计包含完整差异。</p>}
        </div>
      })}
    </div>
  </aside>
}

function ChangeTotals({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="flex shrink-0 gap-2 font-mono text-[11px] tabular-nums" aria-label={`新增 ${additions} 行，删除 ${deletions} 行`}>
    <span className="text-success">+{additions}</span><span className="text-destructive">−{deletions}</span>
  </span>
}
