import { useEffect, useRef, useState, type FormEvent } from 'react'
import type {
  DeleteFileEntryResult,
  FileEntry,
  FileWriteResult,
  RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import { AlertTriangle, FilePlus, FolderPlus, Loader2, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../../ui/button.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import { Input } from '../../ui/input.js'
import type { FileManagerAdapter, FileRootDescriptor } from './adapter.js'

/** 文件管理器支持的 4 类写操作弹窗状态；entry.relativePath 为空字符串时表示操作根目录本身。 */
export type FileManagerDialogState =
  | { kind: 'create-file'; root: FileRootDescriptor; parentRelativePath: string }
  | { kind: 'create-directory'; root: FileRootDescriptor; parentRelativePath: string }
  | { kind: 'rename'; root: FileRootDescriptor; entry: FileEntry }
  | { kind: 'delete'; root: FileRootDescriptor; entry: FileEntry }

export interface FileManagerDialogsProps {
  dialog: FileManagerDialogState | null
  adapter: FileManagerAdapter
  /** 当删除弹窗涉及已打开且存在未保存草稿的编辑标签时提示用户。 */
  hasDirtyAffectedTabs: boolean
  onClose: () => void
  onFileCreated: (rootPath: string, result: FileWriteResult, parentRelativePath: string) => void
  onDirectoryCreated: (rootPath: string, entry: FileEntry, parentRelativePath: string) => void
  onEntryRenamed: (rootPath: string, result: RenameFileEntryResult) => void
  onEntryDeleted: (rootPath: string, result: DeleteFileEntryResult) => void
}

function joinRelative(parent: string, child: string): string {
  const cleaned = child.trim().replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '')
  return parent ? `${parent}/${cleaned}` : cleaned
}

function validateRelativeInput(raw: string, allowNested: boolean): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return '请输入名称'
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '名称不能包含控制字符'
  const normalized = trimmed.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return '请输入相对名称，不能以根目录开头'
  if (!allowNested && normalized.includes('/')) return '重命名仅支持修改当前目录内的名称，不能包含路径分隔符'
  const segments = normalized.replace(/\/+$/, '').split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return '路径不能包含空段、"." 或 ".."'
  }
  return null
}

/** 文件管理器统一操作弹窗：新建文件、新建文件夹、重命名与永久删除确认；所有读写均经 FileManagerAdapter 执行。 */
export function FileManagerDialogs({
  dialog,
  adapter,
  hasDirtyAffectedTabs,
  onClose,
  onFileCreated,
  onDirectoryCreated,
  onEntryRenamed,
  onEntryDeleted,
}: FileManagerDialogsProps) {
  const [inputValue, setInputValue] = useState('')
  const [confirmRootName, setConfirmRootName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const isRootOperation =
    (dialog?.kind === 'rename' || dialog?.kind === 'delete') &&
    dialog.entry.relativePath === ''

  useEffect(() => {
    if (!dialog) return
    setBusy(false)
    setError('')
    setConfirmRootName('')
    if (dialog.kind === 'rename') {
      setInputValue(dialog.entry.name)
      requestAnimationFrame(() => {
        const input = inputRef.current
        if (!input) return
        input.focus()
        const name = dialog.entry.name
        const dot = dialog.entry.kind === 'file' ? name.lastIndexOf('.') : -1
        input.setSelectionRange(0, dot > 0 ? dot : name.length)
      })
    } else if (dialog.kind === 'create-file' || dialog.kind === 'create-directory') {
      setInputValue('')
      requestAnimationFrame(() => inputRef.current?.focus())
    } else if (dialog.kind === 'delete' && dialog.entry.relativePath === '') {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [dialog])

  const rootDisplay = dialog ? (dialog.root.qualifier ?? dialog.root.label) : ''
  const parentDisplay = !dialog
    ? ''
    : dialog.kind === 'create-file' || dialog.kind === 'create-directory'
      ? dialog.parentRelativePath ? `${rootDisplay}/${dialog.parentRelativePath}` : rootDisplay
      : dialog.entry.relativePath
        ? `${rootDisplay}/${dialog.entry.relativePath}`
        : dialog.entry.path

  const deleteConfirmationSatisfied =
    dialog?.kind !== 'delete' ||
    !isRootOperation ||
    confirmRootName.trim() === dialog.entry.name

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!dialog || busy) return

    if (dialog.kind === 'delete') {
      if (!adapter.deleteEntry || !deleteConfirmationSatisfied) return
      setBusy(true)
      setError('')
      try {
        const result = await adapter.deleteEntry({
          root: dialog.root.path,
          path: dialog.entry.relativePath,
          recursive: dialog.entry.kind === 'directory',
        })
        toast.success(dialog.entry.kind === 'directory' ? `已删除文件夹 ${dialog.entry.name}` : `已删除文件 ${dialog.entry.name}`)
        onEntryDeleted(dialog.root.path, result)
        onClose()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '删除失败')
      } finally {
        setBusy(false)
      }
      return
    }

    const validationError = validateRelativeInput(inputValue, dialog.kind !== 'rename')
    if (validationError) {
      setError(validationError)
      return
    }

    setBusy(true)
    setError('')
    try {
      if (dialog.kind === 'create-file') {
        if (!adapter.writeFile) return
        const targetPath = joinRelative(dialog.parentRelativePath, inputValue)
        const result = await adapter.writeFile({
          root: dialog.root.path,
          path: targetPath,
          content: '',
          createParents: true,
          expectedRevision: null,
        })
        toast.success(`已新建文件 ${targetPath}`)
        onFileCreated(dialog.root.path, result, dialog.parentRelativePath)
        onClose()
      } else if (dialog.kind === 'create-directory') {
        if (!adapter.createDirectory) return
        const targetPath = joinRelative(dialog.parentRelativePath, inputValue)
        const created = await adapter.createDirectory({
          root: dialog.root.path,
          path: targetPath,
        })
        toast.success(`已新建文件夹 ${created.relativePath}`)
        onDirectoryCreated(dialog.root.path, created, dialog.parentRelativePath)
        onClose()
      } else if (dialog.kind === 'rename') {
        if (!adapter.renameEntry) return
        const nextName = inputValue.trim()
        if (nextName === dialog.entry.name) {
          onClose()
          return
        }
        const newPath = isRootOperation
          ? nextName
          : joinRelative(
              dialog.entry.relativePath.includes('/')
                ? dialog.entry.relativePath.slice(0, dialog.entry.relativePath.lastIndexOf('/'))
                : '',
              nextName,
            )
        const result = await adapter.renameEntry({
          root: dialog.root.path,
          path: dialog.entry.relativePath,
          newPath,
        })
        toast.success(`已重命名为 ${result.name}`)
        onEntryRenamed(dialog.root.path, result)
        onClose()
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      {dialog && (
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15px]">
              {dialog.kind === 'create-file' && <><FilePlus className="h-4 w-4 text-primary" />新建文件</>}
              {dialog.kind === 'create-directory' && <><FolderPlus className="h-4 w-4 text-primary" />新建文件夹</>}
              {dialog.kind === 'rename' && (
                <>
                  <Pencil className="h-4 w-4 text-primary" />
                  {isRootOperation ? '重命名根目录' : `重命名${dialog.entry.kind === 'directory' ? '文件夹' : '文件'}`}
                </>
              )}
              {dialog.kind === 'delete' && (
                <>
                  <Trash2 className="h-4 w-4 text-destructive" />
                  {isRootOperation ? '删除当前根目录' : `删除${dialog.entry.kind === 'directory' ? '文件夹' : '文件'}`}
                </>
              )}
            </DialogTitle>
            <DialogDescription className="break-all font-mono text-[11px]">
              {parentDisplay}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(event) => { void handleSubmit(event) }} className="space-y-4">
            {dialog.kind === 'delete' ? (
              <div className="space-y-2.5 text-[13px] leading-relaxed">
                <p className="text-foreground">
                  确认永久删除{isRootOperation ? '当前根目录' : dialog.entry.kind === 'directory' ? '文件夹' : '文件'}{' '}
                  <span className="font-mono font-semibold">{dialog.entry.name}</span>？
                </p>
                {dialog.entry.kind === 'directory' ? (
                  <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive-muted px-3 py-2 text-[12px] text-destructive">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="break-all">
                      {isRootOperation
                        ? `此操作将永久删除宿主机目录 ${dialog.entry.path} 及其全部内容（不进入系统回收站），无法撤销。`
                        : '此操作将永久删除该文件夹及其内部所有子文件与子目录（不进入系统回收站），无法撤销。'}
                    </span>
                  </div>
                ) : (
                  <p className="text-[12px] text-muted-foreground">
                    文件将直接从磁盘删除（不进入系统回收站），无法撤销。
                  </p>
                )}
                {isRootOperation && (
                  <div className="space-y-1.5 pt-1">
                    <label className="block text-xs font-medium text-foreground" htmlFor="file-manager-delete-root-confirm">
                      请输入文件夹名称 <span className="font-mono font-semibold">{dialog.entry.name}</span> 以确认删除
                    </label>
                    <Input
                      id="file-manager-delete-root-confirm"
                      ref={inputRef}
                      value={confirmRootName}
                      disabled={busy}
                      placeholder={dialog.entry.name}
                      onChange={(event) => {
                        setConfirmRootName(event.target.value)
                        if (error) setError('')
                      }}
                      className="font-mono text-xs"
                    />
                  </div>
                )}
                {hasDirtyAffectedTabs && (
                  <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-muted px-3 py-2 text-[12px] text-warning">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>检测到关联的编辑器标签仍有未保存修改，删除后未保存草稿将一并关闭并丢弃。</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-foreground" htmlFor="file-manager-dialog-input">
                  {dialog.kind === 'create-file'
                    ? '文件名或相对路径'
                    : dialog.kind === 'create-directory'
                      ? '文件夹名或相对路径'
                      : '新名称'}
                </label>
                <Input
                  id="file-manager-dialog-input"
                  ref={inputRef}
                  value={inputValue}
                  disabled={busy}
                  onChange={(event) => {
                    setInputValue(event.target.value)
                    if (error) setError('')
                  }}
                  placeholder={
                    dialog.kind === 'create-file'
                      ? '例如 notes.md 或 utils/helper.ts'
                      : dialog.kind === 'create-directory'
                        ? '例如 components 或 src/utils'
                        : '输入新名称'
                  }
                  className="font-mono text-xs"
                />
                {dialog.kind === 'create-file' && (
                  <p className="text-[11px] text-muted-foreground">
                    支持使用 `/` 填写多级子路径，缺失的父目录将自动创建；新建完成后自动打开编辑。
                  </p>
                )}
                {dialog.kind === 'create-directory' && (
                  <p className="text-[11px] text-muted-foreground">
                    支持使用 `/` 一次创建多级嵌套目录。
                  </p>
                )}
              </div>
            )}

            {error && (
              <p role="alert" className="text-xs text-destructive break-words">
                {error}
              </p>
            )}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant={dialog.kind === 'delete' ? 'destructive' : 'default'}
                disabled={
                  busy ||
                  (dialog.kind === 'delete' ? !deleteConfirmationSatisfied : !inputValue.trim())
                }
              >
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {dialog.kind === 'delete' ? '确认永久删除' : dialog.kind === 'rename' ? '确认重命名' : '确认创建'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      )}
    </Dialog>
  )
}
