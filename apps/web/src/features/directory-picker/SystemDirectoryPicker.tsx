import { useEffect, useRef, useState } from 'react'
import type { SystemDirectoryList } from '@keiko/protocol/gateway'
import type { DirectoryPickerProps } from '../../models/gateway/directory-picker.js'
import { ArrowUp, ChevronRight, Folder, FolderPlus, Home, Loader2 } from 'lucide-react'
import { createSystemDirectory, listSystemDirectories } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'

/**
 * 通过已认证 Gateway 浏览和选择宿主目录，适用于本机、远程及无图形桌面的服务。
 * 挂载时开始读取，关闭或切换路径会取消旧请求；只有校验成功的当前目录可被确认。
 * 可在当前目录内新建单个文件夹，创建成功后直接进入新文件夹以便确认选择。
 */
export function SystemDirectoryPicker({ title, initialPath, context, onSelect, onClose }: DirectoryPickerProps) {
  const [target, setTarget] = useState({ path: initialPath || undefined })
  const [pathInput, setPathInput] = useState(initialPath || '')
  const [listing, setListing] = useState<SystemDirectoryList | null>(null)
  const [loading, setLoading] = useState(true)
  const [selecting, setSelecting] = useState(false)
  const [creating, setCreating] = useState(false)
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(false)
  const { agentId, sessionId, permissionMode } = context ?? {}

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setListing(null); setError(null)
    void listSystemDirectories({ path: target.path, agentId, sessionId, permissionMode }, controller.signal).then((value) => {
      if (controller.signal.aborted) return
      setListing(value); setPathInput(value.path)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError((cause as Error).message)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [target, agentId, sessionId, permissionMode])

  const navigate = (path?: string) => {
    setLoading(true); setListing(null); setPathInput(path ?? '')
    setTarget({ path })
  }
  const busy = loading || selecting || creatingBusy
  const canSelect = listing !== null && pathInput.trim() === listing.path && !busy

  /** 只有用户确认后才把已校验的真实路径交给父表单；保存失败保留选择器供重试。 */
  const select = async () => {
    if (!canSelect || !listing) return
    setSelecting(true); setError(null)
    try {
      await onSelect(listing.path)
      if (alive.current) onClose()
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    } finally { if (alive.current) setSelecting(false) }
  }

  /** 只在当前已校验目录内新建一层文件夹；失败保留输入便于重试，成功后进入新文件夹。 */
  const create = async () => {
    const name = nameInput.trim()
    if (!listing || !name || busy) return
    setCreatingBusy(true); setError(null)
    try {
      const created = await createSystemDirectory({ path: listing.path, name, agentId, sessionId, permissionMode })
      if (!alive.current) return
      setCreating(false); setNameInput('')
      navigate(created.path)
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    } finally { if (alive.current) setCreatingBusy(false) }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !selecting && !creatingBusy) onClose() }}>
    <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-xl max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>选择 Keiko 服务所在机器上的文件夹。远程部署时，请使用服务器路径。</DialogDescription>
      </DialogHeader>
      <form className="flex gap-2" onSubmit={(event) => {
        event.preventDefault(); event.stopPropagation()
        if (pathInput.trim() && !busy) navigate(pathInput.trim())
      }}>
        <Input aria-label="服务器文件夹绝对路径" value={pathInput} disabled={busy} maxLength={8192}
          onChange={(event) => setPathInput(event.target.value)} placeholder="输入服务器文件夹绝对路径" />
        <Button type="submit" variant="outline" disabled={busy || !pathInput.trim()}>前往</Button>
      </form>
      <div className="flex gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => navigate()}>
          <Home aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />用户目录
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy || !listing?.parentPath}
          onClick={() => { if (listing?.parentPath) navigate(listing.parentPath) }}>
          <ArrowUp aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />上级目录
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy || listing === null || creating}
          onClick={() => { setError(null); setCreating(true) }}>
          <FolderPlus aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />新建文件夹
        </Button>
      </div>
      {creating && <form className="flex gap-2" onSubmit={(event) => {
        event.preventDefault(); event.stopPropagation()
        void create()
      }}>
        <Input aria-label="新文件夹名称" value={nameInput} disabled={creatingBusy} maxLength={255} autoFocus
          onChange={(event) => setNameInput(event.target.value)} placeholder="输入新文件夹名称" />
        <Button type="submit" variant="outline" disabled={creatingBusy || !nameInput.trim()}>{creatingBusy ? '创建中…' : '创建'}</Button>
        <Button type="button" variant="ghost" disabled={creatingBusy} onClick={() => { setCreating(false); setNameInput('') }}>取消</Button>
      </form>}
      {error && <p role="alert" className="text-sm text-destructive break-words">{error}</p>}
      <div aria-busy={loading} className="min-h-40 max-h-72 overflow-y-auto rounded-lg border p-1">
        {loading && <p role="status" className="flex items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />读取文件夹…
        </p>}
        {!loading && listing?.directories.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">没有可浏览的子文件夹，可选择当前文件夹。</p>}
        {listing?.directories.map((directory) => <button key={directory.path} type="button" disabled={busy}
          aria-label={`打开文件夹 ${directory.name}`} title={directory.path} onClick={() => navigate(directory.path)}
          className="flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
          <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{directory.name}</span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>)}
      </div>
      {listing?.truncated && <p className="text-xs text-muted-foreground">条目较多，仅显示部分文件夹；可输入完整路径继续浏览。</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={selecting || creatingBusy} onClick={onClose}>取消</Button>
        <Button type="button" disabled={!canSelect} onClick={() => void select()}>{selecting ? '保存中…' : '选择此文件夹'}</Button>
      </div>
    </DialogContent>
  </Dialog>
}
