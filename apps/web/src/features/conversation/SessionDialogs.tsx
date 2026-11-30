import type { FormEvent } from 'react'
import type { Session } from '@keiko/protocol/domain'
import { getSessionDisplayTitle } from '../../models/workspace/sidebar.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'

/** 侧栏会话的重命名与删除确认，页宽或替换项目区时保留同一次确认。 */
export function SessionDialogs({ renameTarget, setRenameTarget, isRenaming, handleRenameSubmit, renameValue, setRenameValue,
  deleteTarget, setDeleteTarget, isDeleting, handleDeleteSession }: {
  renameTarget: Session | null; setRenameTarget: (value: Session | null) => void; isRenaming: boolean
  handleRenameSubmit: (event: FormEvent) => void | Promise<void>; renameValue: string; setRenameValue: (value: string) => void
  deleteTarget: Session | null; setDeleteTarget: (value: Session | null) => void; isDeleting: boolean; handleDeleteSession: () => void | Promise<void>
}) {
  return <>
  {/* 重命名会话弹窗 */}
  <Dialog
    open={Boolean(renameTarget)}
    onOpenChange={(open) => !open && !isRenaming && setRenameTarget(null)}
  >
    <DialogContent className="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>重命名会话</DialogTitle>
        <DialogDescription>
          输入新的会话显示标题，留空将恢复为「未命名会话」。
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={handleRenameSubmit} className="space-y-4">
        <Input
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          placeholder="输入会话标题..."
          maxLength={120}
          autoFocus
        />
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={isRenaming}
            onClick={() => setRenameTarget(null)}
          >
            取消
          </Button>
          <Button type="submit" disabled={isRenaming}>
            {isRenaming ? '保存中...' : '保存'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>

  {/* 删除会话确认弹窗 */}
  <Dialog
    open={Boolean(deleteTarget)}
    onOpenChange={(open) => !open && !isDeleting && setDeleteTarget(null)}
  >
    <DialogContent>
      <DialogHeader>
        <DialogTitle>删除会话</DialogTitle>
        <DialogDescription>
          将永久删除会话「{deleteTarget ? getSessionDisplayTitle(deleteTarget) : ''}」及其消息、运行记录和审批历史。此操作无法撤销。
        </DialogDescription>
      </DialogHeader>
      <div className="rounded-[6px] border border-border bg-secondary/40 px-3 py-2 font-mono text-[12px] break-all">
        {deleteTarget?.id}
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={isDeleting} onClick={() => setDeleteTarget(null)}>
          取消
        </Button>
        <Button variant="destructive" disabled={isDeleting} onClick={handleDeleteSession}>
          {isDeleting ? '删除中...' : '确认删除'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  </>
}
