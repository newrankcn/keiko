import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FILE_MANAGER_MAX_BYTES, type FileDocument } from '@keiko/protocol/gateway'
import {
  Code2,
  Eye,
  FileText,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  WrapText,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { parseSessionPlanLink } from '../../models/workspace/plan-link.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import { parseLocalFileLink } from '../../ui/file-links.js'
import { IconButton } from '../../ui/icon-button.js'
import { MarkdownContent } from '../../ui/MarkdownContent.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import {
  localFileManagerAdapter,
  toRelativeFilePath,
  type FileManagerAdapter,
} from './adapter.js'

const LazyCodeMirrorEditor = lazy(async () => {
  const module = await import('./CodeMirrorEditor.js')
  return { default: module.CodeMirrorEditor }
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KiB`
}

export interface FileEditorPanelProps {
  /** 文件所属根目录；缺失时无法读取文件。 */
  root: string | null
  /** 可选根目录名称徽标（多文件夹视图下提示文件归属）。 */
  rootLabel?: string
  /** 目标文件路径（可为相对 root 的路径或位于 root 内的绝对路径）。 */
  path: string
  /** 文件数据源适配器；省略 writeFile 时自动降级为只读模式。 */
  adapter?: FileManagerAdapter
  /** 可选定位行号（1-based）。 */
  line?: number
  /** 首次打开时的初始模式偏好（已有文件默认只读，仅新建文件传入 edit 直接进入编辑态）。 */
  initialMode?: 'edit' | 'preview'
  /** 所在标签是否处于可见激活态。 */
  isActive?: boolean
  /** 切到沙盒时暂停宿主文件读取及保存，保留内存中的编辑草稿。 */
  suspended?: boolean
  onNavigate?: (path: string, line?: number) => void
  onDirtyChange?: (dirty: boolean) => void
  onSaved?: () => void
  onClose?: () => void
}

/**
 * 通用文件阅读与 CodeMirror 6 在线编辑面板；与 Agent、Session 及工作区状态完全解耦。
 * 已有文件默认以只读模式打开，点击「编辑」后进入可编辑状态；写操作通过单文件 SHA-256 ETag（If-Match）防止并发覆盖。
 */
export function FileEditorPanel({
  root,
  rootLabel,
  path,
  adapter = localFileManagerAdapter,
  line,
  initialMode,
  isActive = true,
  suspended = false,
  onNavigate,
  onDirtyChange,
  onSaved,
  onClose,
}: FileEditorPanelProps) {
  const [document, setDocument] = useState<FileDocument | null>(null)
  const [draft, setDraft] = useState('')
  const [savedContent, setSavedContent] = useState('')
  const [fileRevision, setFileRevision] = useState<string | null>(null)
  const [docVersion, setDocVersion] = useState(0)
  const [editing, setEditing] = useState(() => initialMode === 'edit' && Boolean(adapter.writeFile))
  const [markdownView, setMarkdownView] = useState<'rendered' | 'source'>(() =>
    initialMode === 'edit' || line ? 'source' : 'rendered',
  )
  const [wordWrap, setWordWrap] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [versionConflict, setVersionConflict] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)

  const dirtyCallback = useRef(onDirtyChange)
  const savedCallback = useRef(onSaved)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)
  const loadedTargetRef = useRef<{ root: string | null; relativePath: string | null; reloadNonce: number } | null>(null)
  const dirtyRef = useRef(false)

  dirtyCallback.current = onDirtyChange
  savedCallback.current = onSaved

  const canRead = Boolean(root)
  const canWrite = Boolean(adapter.writeFile)
  const isEditing = Boolean(canWrite && editing && document && root)
  const dirty = Boolean(isEditing && draft !== savedContent)
  dirtyRef.current = dirty

  const draftBytes = useMemo(() => (document ? new TextEncoder().encode(draft).byteLength : 0), [document, draft])
  const tooLarge = isEditing && draftBytes > FILE_MANAGER_MAX_BYTES

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      dirtyCallback.current?.(false)
    }
  }, [])

  useEffect(() => {
    dirtyCallback.current?.(dirty)
  }, [dirty])

  useEffect(() => {
    if (line) setMarkdownView('source')
  }, [line])

  useEffect(() => {
    if (suspended) return
    if (
      root &&
      dirtyRef.current &&
      loadedTargetRef.current &&
      loadedTargetRef.current.reloadNonce === reloadNonce
    ) {
      // 文件、上级目录或当前根目录在保留未保存草稿期间被重命名：仅同步目标路径与根目录，不丢失编辑器草稿。
      const nextRelative = toRelativeFilePath(root, path)
      if (nextRelative) {
        if (loadedTargetRef.current.root !== root || nextRelative !== loadedTargetRef.current.relativePath) {
          loadedTargetRef.current = { root, relativePath: nextRelative, reloadNonce }
          setDocument((current) => (current ? { ...current, root, relativePath: nextRelative, path } : current))
        }
        return
      }
    }

    const controller = new AbortController()
    setLoadError('')
    setSaveError('')
    setVersionConflict(false)
    setLoading(canRead)

    if (!root) {
      setDocument(null)
      setFileRevision(null)
      setLoadError('未指定文件所属根目录，无法读取文件。')
      return () => controller.abort()
    }

    void adapter.readFile({ root, path }, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return
        loadedTargetRef.current = { root, relativePath: loaded.relativePath, reloadNonce }
        const startInEdit = reloadNonce === 0 && initialMode === 'edit' && Boolean(adapter.writeFile)
        setDocument(loaded)
        setDraft(loaded.content)
        setSavedContent(loaded.content)
        setFileRevision(loaded.revision)
        setDocVersion((value) => value + 1)
        setEditing(startInEdit)
        if (loaded.format === 'markdown') {
          setMarkdownView(startInEdit || Boolean(line) ? 'source' : 'rendered')
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setDocument(null)
          setFileRevision(null)
          setLoadError(cause instanceof Error ? cause.message : '无法读取文件')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随目标文件、适配器与显式重载触发读取，避免编辑过程中被无关参数重置。
  }, [root, path, adapter, canRead, reloadNonce, suspended])

  /** 以单文件 SHA-256 ETag（If-Match）保存修改；发生冲突时保留当前草稿并提示刷新合并。 */
  const handleSave = useCallback(async () => {
    if (suspended || !adapter.writeFile || !isEditing || !document || !root || fileRevision === null || !dirty || tooLarge || savingRef.current) {
      return
    }
    savingRef.current = true
    setSaving(true)
    setSaveError('')
    setVersionConflict(false)
    try {
      const updated = await adapter.writeFile({
        root,
        path: document.relativePath,
        content: draft,
        expectedRevision: fileRevision,
      })
      if (!mountedRef.current) return
      setFileRevision(updated.revision)
      setSavedContent(draft)
      setDocument((current) => (current ? { ...current, bytes: updated.bytes, mtimeMs: updated.mtimeMs, revision: updated.revision } : current))
      toast.success('文件已保存')
      savedCallback.current?.()
    } catch (cause) {
      if (!mountedRef.current) return
      const conflict = isVersionConflictError(cause)
      const message = conflict
        ? '文件已被外部修改，当前编辑已保留。请复制需要保留的内容，再刷新最新文件后合并。'
        : cause instanceof Error
          ? cause.message
          : '保存文件失败'
      setVersionConflict(conflict)
      setSaveError(message)
      toast.error(conflict ? getVersionConflictMessage('文件内容') : `保存失败：${message}`)
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }, [adapter, isEditing, document, root, fileRevision, dirty, tooLarge, draft, suspended])

  const handleEnterEdit = () => {
    if (!canWrite || !document) return
    setEditing(true)
    if (document.format === 'markdown') setMarkdownView('source')
  }

  /** 退出编辑切回只读模式；存在未保存修改时先确认并放弃草稿。 */
  const handleExitEdit = () => {
    if (saving) return
    if (dirty) {
      if (!window.confirm('当前文件有未保存的修改，退出编辑将放弃未保存内容，确定继续？')) return
      setDraft(savedContent)
      setDocVersion((value) => value + 1)
      setSaveError('')
      setVersionConflict(false)
    }
    setEditing(false)
    if (document?.format === 'markdown') setMarkdownView('rendered')
  }

  const handleReload = () => {
    if (loading || saving) return
    if (dirty && !window.confirm('当前文件有未保存的修改，刷新将放弃未保存内容，确定继续？')) return
    setReloadNonce((value) => value + 1)
  }

  const openLinkedFile = (href: string) => {
    if (!onNavigate) return
    if (parseSessionPlanLink(href)) {
      onNavigate(href)
      return
    }
    const link = parseLocalFileLink(href)
    const activePath = document?.path ?? path
    if (!link || !activePath) return
    const currentPath = activePath.replaceAll('\\', '/')
    const absolute = link.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(link.path)
    onNavigate(absolute ? link.path : `${currentPath.slice(0, currentPath.lastIndexOf('/') + 1)}${link.path}`, link.line)
  }

  const displayPath = document?.path ?? path
  const fileName = displayPath.replaceAll('\\', '/').split('/').at(-1) || displayPath
  const isMarkdownFile = Boolean(document?.format === 'markdown')
  const showCodeEditor = Boolean(document && (!isMarkdownFile || markdownView === 'source'))

  return (
    <aside aria-label={isEditing ? '文件编辑器' : '文件预览'} className="flex h-full min-h-0 w-full flex-col bg-card">
      {/* 顶部工具栏 */}
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-3.5">
        <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold" title={displayPath}>
          {fileName}
          {dirty && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-brand-accent align-middle" title="有未保存修改" />}
        </h2>

        {isMarkdownFile && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => setMarkdownView((value) => (value === 'source' ? 'rendered' : 'source'))}
          >
            {markdownView === 'source' ? (
              <>
                <Eye className="h-3.5 w-3.5" />
                {isEditing ? '预览' : '阅读'}
              </>
            ) : (
              <>
                <Code2 className="h-3.5 w-3.5" />
                源码
              </>
            )}
          </Button>
        )}

        {showCodeEditor && (
          <IconButton
            type="button"
            size="icon-sm"
            aria-label="切换自动换行"
            aria-pressed={wordWrap}
            tooltip={wordWrap ? '关闭自动换行' : '开启自动换行'}
            className={wordWrap ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}
            onClick={() => setWordWrap((value) => !value)}
          >
            <WrapText className="h-3.5 w-3.5" />
          </IconButton>
        )}

        {canWrite && document && !isEditing && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            disabled={loading}
            onClick={handleEnterEdit}
          >
            <Pencil className="h-3.5 w-3.5" />
            编辑
          </Button>
        )}

        {isEditing && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              disabled={saving}
              title={dirty ? '放弃未保存修改并切回只读' : '切回只读模式'}
              onClick={handleExitEdit}
            >
              退出
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={!dirty || tooLarge || saving || loading}
              title="保存文件（Cmd/Ctrl+S）"
              onClick={() => { void handleSave() }}
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              保存
            </Button>
          </>
        )}

        <IconButton
          type="button"
          aria-label="刷新文件"
          tooltip={dirty ? '重新加载（放弃未保存修改）' : '刷新文件'}
          size="icon-sm"
          disabled={loading || saving || !canRead}
          onClick={handleReload}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </IconButton>

        {onClose && (
          <IconButton type="button" aria-label="关闭文件面板" tooltip="关闭" size="icon-sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        )}
      </header>

      {/* 路径与字节状态栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-1.5 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {rootLabel && (
            <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">
              {rootLabel}
            </Badge>
          )}
          <span className="min-w-0 truncate font-mono" title={displayPath}>
            {document?.relativePath ?? displayPath}
            {line ? ` · 第 ${line} 行` : ''}
          </span>
        </div>
        {document && (
          <span className={`shrink-0 tabular-nums ${tooLarge ? 'font-medium text-destructive' : ''}`}>
            {isEditing
              ? `${formatBytes(draftBytes)} / 512 KiB${dirty ? ' · 未保存' : ' · 编辑中'}`
              : `${formatBytes(document.bytes)} · 只读`}
          </span>
        )}
      </div>

      {/* 冲突与错误提示区 */}
      {(versionConflict || saveError || tooLarge) && (
        <div className="shrink-0 space-y-2 border-b border-border/60 px-3.5 py-2">
          {versionConflict ? (
            <VersionConflictBanner
              message={saveError || getVersionConflictMessage('当前文件')}
              disabled={loading || saving}
              onRefresh={() => setReloadNonce((value) => value + 1)}
            />
          ) : saveError ? (
            <p role="alert" className="text-xs text-destructive break-words">{saveError}</p>
          ) : null}
          {tooLarge && (
            <p role="alert" className="text-xs text-destructive">
              内容已超过 512 KiB 保存上限，请精简后再保存。
            </p>
          )}
        </div>
      )}

      {/* 正文内容区 */}
      {loading && !document ? (
        <div role="status" className="flex flex-1 items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在读取文件…</span>
        </div>
      ) : loadError ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs">
          <p className="max-w-md break-words text-destructive">{loadError}</p>
          {canRead && (
            <Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((value) => value + 1)}>
              重试
            </Button>
          )}
        </div>
      ) : showCodeEditor && document ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense
            fallback={
              <div role="status" className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在加载代码编辑器…</span>
              </div>
            }
          >
            <LazyCodeMirrorEditor
              filePath={document.path}
              value={draft}
              docVersion={docVersion}
              readOnly={!isEditing}
              wordWrap={wordWrap}
              line={line}
              isActive={isActive}
              onChange={(nextValue) => {
                setDraft(nextValue)
                if (saveError && !versionConflict) setSaveError('')
              }}
              onSave={isEditing ? () => { void handleSave() } : undefined}
            />
          </Suspense>
        </div>
      ) : document ? (
        <div className="min-h-0 flex-1 overflow-auto [&_.conversation-markdown]:[overflow-wrap:anywhere]">
          <div className="mx-auto w-full max-w-3xl px-6 py-5">
            {!draft ? (
              <div className="flex flex-col items-start gap-2 text-xs text-muted-foreground">
                <p>（空 Markdown 文件）</p>
                {canWrite && !isEditing && (
                  <Button type="button" variant="outline" size="sm" onClick={handleEnterEdit}>
                    <Pencil className="mr-1.5 h-3.5 w-3.5" />
                    开始编辑
                  </Button>
                )}
              </div>
            ) : (
              <MarkdownContent variant="document" text={draft} onOpenFile={onNavigate ? openLinkedFile : undefined} />
            )}
          </div>
        </div>
      ) : null}
    </aside>
  )
}
