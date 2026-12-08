import { useEffect, useRef, useState } from 'react'
import type { FileUploadInput } from '@keiko/protocol/gateway'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import type { FileManagerAdapter } from './adapter.js'
import {
  fileUploadIssue,
  MAX_FILES_PER_UPLOAD,
  readFileUploadSelection,
  runFileUploadBatch,
  type FileUploadOutcome,
  type FileUploadSelection,
  type FileUploadSelectionKind,
  type SelectedUploadFile,
} from './file-upload.js'

/** 打开弹窗时固定保存位置与首选的文件选择方式。 */
export interface FileUploadTarget {
  destination: Pick<FileUploadInput, 'root' | 'directory'>
  displayPath: string
  kind: FileUploadSelectionKind
}

interface FileUploadDialogProps {
  target: FileUploadTarget
  upload: NonNullable<FileManagerAdapter['uploadFile']>
  onClose: () => void
  /** 整批结束后通知面板刷新已受影响的目录。 */
  onFinished: (results: readonly FileUploadOutcome[]) => void
}

type Phase = 'selecting' | 'uploading' | 'waiting' | 'cancelling' | 'done'
type ConflictDecision = 'skip' | 'overwrite'

interface UploadConflict {
  item: SelectedUploadFile
  changed: boolean
  choose: (decision: ConflictDecision) => void
}

/** 选择本机文件并逐项上传，关闭时取消尚在处理的批次。 */
export function FileUploadDialog({ target, upload, onClose, onFinished }: FileUploadDialogProps) {
  const [phase, setPhase] = useState<Phase>('selecting')
  const [selection, setSelection] = useState<FileUploadSelection>({ count: 0, files: [] })
  const [results, setResults] = useState<FileUploadOutcome[]>([])
  const [conflict, setConflict] = useState<UploadConflict | null>(null)
  const [notice, setNotice] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const pickerKind = useRef(target.kind)
  const activeBatch = useRef<AbortController | null>(null)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      activeBatch.current?.abort()
    }
  }, [])

  const openPicker = (kind: FileUploadSelectionKind) => {
    const input = inputRef.current
    if (!input) return
    if (kind === 'folder' && !('webkitdirectory' in input)) {
      setNotice('当前浏览器无法选择文件夹。请改选文件。')
      return
    }
    setNotice('')
    pickerKind.current = kind
    input.toggleAttribute('webkitdirectory', kind === 'folder')
    input.multiple = kind === 'files'
    input.value = ''
    input.click()
  }

  const cancelUpload = () => {
    setConflict(null)
    setPhase('cancelling')
    activeBatch.current?.abort()
  }

  const startUpload = async () => {
    if (phase !== 'selecting' || activeBatch.current || selection.files.length === 0) return
    const controller = new AbortController()
    const { signal } = controller
    activeBatch.current = controller
    setNotice('')
    setPhase('uploading')
    const processed: FileUploadOutcome[] = []
    try {
      await runFileUploadBatch(selection, {
        destination: target.destination,
        upload,
        signal,
        onProgress: (status) => { if (mounted.current) setPhase(status) },
        onResult: (result) => {
          processed.push(result)
          if (mounted.current) setResults([...processed])
        },
        onConflict: (item, changed) => new Promise<ConflictDecision>((resolve, reject) => {
          signal.throwIfAborted()
          const abort = () => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          setConflict({ item, changed, choose: (decision) => {
            signal.removeEventListener('abort', abort)
            setConflict(null)
            resolve(decision)
          } })
        }),
      })
    } catch {
      if (mounted.current) setNotice('上传中断。请刷新文件列表确认已上传的文件。')
    } finally {
      activeBatch.current = null
      if (mounted.current) {
        setConflict(null)
        setPhase('done')
      }
      onFinished(processed)
    }
  }

  const selecting = phase === 'selecting'
  const running = !selecting && phase !== 'done'
  const tooManyFiles = selection.count > MAX_FILES_PER_UPLOAD
  const uploaded = results.filter((result) => result.status === 'uploaded').length
  const skipped = results.filter((result) => result.status === 'skipped').length
  const failed = results.filter((result) => result.status === 'failed').length
  const unconfirmed = results.filter((result) => result.status === 'unconfirmed').length
  const remaining = selection.count - results.length
  const status = phase === 'waiting' ? '等待中' : phase === 'cancelling' ? '正在取消' : conflict ? '等待确认' : '上传中'
  const pickerOrder: FileUploadSelectionKind[] = target.kind === 'folder' ? ['folder', 'files'] : ['files', 'folder']

  return (
    <Dialog open onOpenChange={(open) => {
      if (open) return
      if (running) cancelUpload()
      else onClose()
    }}>
      <DialogContent className="w-[calc(100%_-_2rem)] min-w-0 max-w-[460px]" onPointerDownOutside={(event) => {
        if (running) event.preventDefault()
      }}>
        <DialogHeader>
          <DialogTitle>上传</DialogTitle>
          <DialogDescription className="break-all">保存到 <span className="font-mono">{target.displayPath}</span></DialogDescription>
        </DialogHeader>

        {selecting && (
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap gap-2">
              <input type="file" hidden ref={inputRef} onChange={(event) => {
                const files = event.currentTarget.files
                if (!files?.length) return
                setSelection(readFileUploadSelection(files, pickerKind.current))
              }} />
              {pickerOrder.map((kind) => (
                <Button key={kind} type="button" variant="outline" size="sm" onClick={() => openPicker(kind)}>
                  {kind === 'folder' ? '选择文件夹' : '选择文件'}
                </Button>
              ))}
            </div>
            {!tooManyFiles && (
              <p className="text-xs text-muted-foreground">
                每次最多 {MAX_FILES_PER_UPLOAD} 个文件，单个文件最大 10 MiB。
                {pickerKind.current === 'folder' && ' 将保留包含文件的目录结构。'}
              </p>
            )}
            {tooManyFiles && (
              <p role="alert" className="text-xs text-destructive">
                已选 {selection.count} 个文件，每次最多上传 {MAX_FILES_PER_UPLOAD} 个。请重新选择。
              </p>
            )}
            {selection.files.length > 0 && (
              <ul aria-label="已选文件" className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-border px-3 py-2 text-xs scrollbar-thin">
                {selection.files.map((item, index) => {
                  const issue = fileUploadIssue(item)
                  return (
                    <li key={index} className="flex items-baseline gap-2 py-0.5">
                      <span className="min-w-0 flex-1 break-all">{item.path || item.file.name}</span>
                      {issue && <span className="shrink-0 text-destructive">{issue}</span>}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}

        {running && (
          <div className="space-y-3">
            <div role="status" className="text-xs tabular-nums">{status} · 已上传 {uploaded}/{selection.count} 个文件</div>
            <div role="progressbar" aria-label="文件处理进度" aria-valuemin={0} aria-valuemax={selection.count} aria-valuenow={results.length}
              className="h-1.5 overflow-hidden rounded-full bg-secondary">
              <div className="h-full rounded-full bg-primary" style={{ width: `${results.length * 100 / selection.count}%` }} />
            </div>
            {conflict && (
              <div className="space-y-2 rounded-lg border border-border px-3 py-2.5 text-xs">
                <p role="alert">{conflict.changed ? '文件已被修改。要覆盖当前版本吗？' : '已存在同名文件。要覆盖吗？'}</p>
                <p className="break-all font-mono text-muted-foreground">{conflict.item.path}</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => conflict.choose('skip')}>跳过</Button>
                  <Button type="button" variant="destructive" size="sm" onClick={() => conflict.choose('overwrite')}>覆盖</Button>
                </div>
              </div>
            )}
          </div>
        )}

        {phase === 'done' && (
          <div className="space-y-2 text-xs">
            <p role="status" className="tabular-nums">
              已上传 {uploaded} 个{skipped > 0 && ` · 已跳过 ${skipped} 个`}{failed > 0 && ` · 失败 ${failed} 个`}
              {unconfirmed > 0 && ` · ${unconfirmed} 个待确认`}{remaining > 0 && ` · ${remaining} 个未上传`}
            </p>
            {(skipped > 0 || failed > 0 || unconfirmed > 0) && (
              <ul aria-label="上传结果" className="max-h-52 space-y-2 overflow-y-auto rounded-lg border border-border px-3 py-2 scrollbar-thin">
                {results.map((result, index) => result.status !== 'uploaded' && (
                  <li key={index} className="space-y-0.5 break-all">
                    <p>{result.item.path || result.item.file.name}</p>
                    <p className="text-muted-foreground">{result.message ?? '已跳过'}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {notice && <p role="alert" className="text-xs text-destructive">{notice}</p>}
        <DialogFooter className="gap-2 sm:gap-2 sm:space-x-0">
          {running ? (
            <Button type="button" variant="outline" size="sm" disabled={phase === 'cancelling'} onClick={cancelUpload}>取消上传</Button>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={onClose}>{selecting ? '取消' : '关闭'}</Button>
          )}
          {selecting && (
            <Button type="button" size="sm" disabled={tooManyFiles || selection.files.length === 0} onClick={() => void startUpload()}>上传</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
