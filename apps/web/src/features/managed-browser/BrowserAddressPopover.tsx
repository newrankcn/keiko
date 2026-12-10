import { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Copy, X } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { parseBrowserAddress } from './browser-address.js'

/** 在工具栏下方按需显示完整网址，只有写连接可提交导航。卸载即丢弃编辑草稿。 */
export function BrowserAddressPopover({ url, editable, onNavigate, onClose, onRestoreFocus }: {
  url: string
  editable: boolean
  onNavigate: (url: string) => boolean
  onClose: () => void
  onRestoreFocus: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(url === 'about:blank' ? '' : url)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const value = editable ? draft : url

  const copy = async () => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      setNotice('已复制网址')
    } catch {
      input.current?.focus()
      input.current?.select()
      setNotice('已选中网址，请使用复制快捷键。')
    }
  }

  return <Dialog.Root open modal={false} onOpenChange={open => { if (!open) onClose() }}>
    <Dialog.Content aria-describedby={undefined}
      className="absolute inset-x-2 top-full z-20 ml-auto mt-1 max-w-96 space-y-2 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-[var(--shadow-keiko-float)]"
      onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); input.current?.select() }}
      onCloseAutoFocus={event => { event.preventDefault(); onRestoreFocus() }}>
      <div className="flex items-center justify-between gap-2">
        <Dialog.Title className="text-sm font-medium">网页地址</Dialog.Title>
        <Dialog.Close asChild>
          <IconButton aria-label="关闭网页地址" size="icon-sm"><X className="size-4" /></IconButton>
        </Dialog.Close>
      </div>
      <form className="flex items-center gap-1.5" onSubmit={event => {
        event.preventDefault()
        if (!editable) return
        const result = parseBrowserAddress(draft)
        setError('error' in result ? result.error : onNavigate(result.url) ? '' : '当前网页或控制连接已变化，请重试。')
      }}>
        <Input ref={input} aria-label="网页网址" type="text" inputMode="url" className="h-8 min-w-0 flex-1 text-xs"
          placeholder="https://…" value={value} readOnly={!editable} spellCheck={false} autoComplete="off"
          aria-invalid={Boolean(error)} onChange={event => { setDraft(event.target.value); setError(''); setNotice('') }} />
        <IconButton aria-label="复制网址" type="button" size="icon-sm" disabled={!value} onClick={() => void copy()}>
          <Copy className="size-4" />
        </IconButton>
        {editable && <Button type="submit" size="sm" className="shrink-0" disabled={!draft.trim()}>转到</Button>}
      </form>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    </Dialog.Content>
  </Dialog.Root>
}
