import { useState, type FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { changeMyPassword } from '../../models/gateway/api.js'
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

/** 当前真实用户的自助修改密码弹窗；成功后自动刷新本页 JWT 并使其他设备旧令牌立即失效。 */
export function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const reset = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setError('')
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && submitting) return
    if (!next) reset()
    onOpenChange(next)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting) return
    if (newPassword.length < 8 || newPassword.length > 128) {
      setError('新密码长度需在 8 到 128 个字符之间。')
      return
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await changeMyPassword({ currentPassword, newPassword })
      toast.success('密码已修改，其他设备的旧登录态已自动失效')
      reset()
      onOpenChange(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改密码失败，请稍后重试。')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>修改登录密码</DialogTitle>
          <DialogDescription>
            修改成功后当前页面保持在线，其他设备上的旧登录令牌将立即失效。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="change-current-password" className="text-sm font-medium">当前密码</label>
            <Input
              id="change-current-password"
              type="password"
              value={currentPassword}
              onChange={(event) => { setCurrentPassword(event.target.value); setError('') }}
              autoComplete="current-password"
              required
              disabled={submitting}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="change-new-password" className="text-sm font-medium">新密码</label>
            <Input
              id="change-new-password"
              type="password"
              value={newPassword}
              onChange={(event) => { setNewPassword(event.target.value); setError('') }}
              placeholder="8–128 位字符"
              autoComplete="new-password"
              required
              disabled={submitting}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="change-confirm-password" className="text-sm font-medium">确认新密码</label>
            <Input
              id="change-confirm-password"
              type="password"
              value={confirmPassword}
              onChange={(event) => { setConfirmPassword(event.target.value); setError('') }}
              autoComplete="new-password"
              required
              disabled={submitting}
            />
          </div>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={submitting}>
              取消
            </Button>
            <Button type="submit" disabled={submitting || !currentPassword || !newPassword || !confirmPassword}>
              {submitting && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />}
              保存新密码
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
