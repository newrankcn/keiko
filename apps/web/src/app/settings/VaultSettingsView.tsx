import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { VaultView } from '@keiko/protocol/domain'
import { KeyRound, Loader2, Lock, RefreshCw, ShieldCheck, Unlock } from 'lucide-react'
import { toast } from 'sonner'
import { changeVaultPassword, getVault, initializeVault, isGatewayAuthenticationError, lockVault, unlockVault } from '../../models/gateway/api.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { EmptyState } from '../../ui/empty-state.js'
import { Input } from '../../ui/input.js'

/** 保险库设置只管理状态和口令，记录增删改与秘密输入统一由模型工具审批链发起。 */
export function VaultSettingsView({ onAuthenticationRequired }: { onAuthenticationRequired: () => void }) {
  const [vault, setVault] = useState<VaultView>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [initDialogOpen, setInitDialogOpen] = useState(false)
  const [initError, setInitError] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newPasswordConfirmation, setNewPasswordConfirmation] = useState('')

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setVault(await getVault(signal))
      setError('')
    } catch (failure) {
      if (signal?.aborted) return
      setError((failure as Error).message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
    }
  }, [onAuthenticationRequired])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const perform = async (
    action: () => Promise<VaultView>,
    success: string,
    onError: (message: string) => void = setError,
  ): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setError('')
    setInitError('')
    try {
      setVault(await action())
      setPassword('')
      setConfirmation('')
      setCurrentPassword('')
      setNewPassword('')
      setNewPasswordConfirmation('')
      toast.success(success)
      return true
    } catch (failure) {
      onError((failure as Error).message)
      if (isGatewayAuthenticationError(failure)) onAuthenticationRequired()
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleInitDialogOpenChange = (open: boolean) => {
    if (!open && busy) return
    setInitDialogOpen(open)
    setPassword('')
    setConfirmation('')
    setInitError('')
  }

  const initialize = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!password) { setInitError('请输入保险库口令'); return }
    if (password !== confirmation) { setInitError('两次输入的保险库口令不一致'); return }
    const succeeded = await perform(() => initializeVault(password), '保险库已初始化', setInitError)
    if (succeeded) setInitDialogOpen(false)
  }

  const changePassword = async () => {
    if (!currentPassword || !newPassword) { setError('请输入当前口令和新口令'); return }
    if (newPassword !== newPasswordConfirmation) { setError('两次输入的新口令不一致'); return }
    await perform(() => changeVaultPassword({ currentPassword, newPassword }), '保险库口令已修改')
  }

  const statusDescription = !vault
    ? '正在同步当前实例的保险库状态。'
    : !vault.initialized
      ? '初始化后即可在任务中安全保存和使用秘密。'
      : vault.unlocked
        ? '当前已解锁，可在审批后解密并注入秘密。'
        : '当前已锁定，使用秘密时需输入保险库口令。'

  return <div className="min-w-0 flex-1 overflow-y-auto">
    <div className="border-b border-border px-6 py-4">
      <h1 className="text-[15px] font-semibold">密码保险库</h1>
      <p className="mt-1 text-[12px] text-muted-foreground">管理当前 Keiko 实例的保险库状态。秘密由 Agent 在任务中按需保存和使用。</p>
    </div>
    <div className="mx-auto w-full max-w-4xl space-y-5 p-6">
      {error && <div className="rounded-2xl border border-destructive/30 bg-destructive-muted p-3.5 text-[13px] text-destructive" role="alert">{error}</div>}
      <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary">
              <ShieldCheck className="h-5 w-5" />
            </span>
            <div>
              <h2 className="text-[14px] font-semibold">{!vault ? '保险库状态' : vault.initialized ? '保险库已初始化' : '保险库尚未初始化'}</h2>
              <p className="mt-0.5 text-[12px] text-muted-foreground">{statusDescription}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={busy} onClick={() => { void load() }}>
              <RefreshCw className="h-3.5 w-3.5" />刷新
            </Button>
            {vault && !vault.initialized && (
              <Button type="button" size="sm" className="gap-1.5" disabled={busy} onClick={() => handleInitDialogOpenChange(true)}>
                <KeyRound className="h-3.5 w-3.5" />初始化保险库
              </Button>
            )}
            {vault?.initialized && vault.unlocked && <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={busy} onClick={() => { void perform(lockVault, '保险库已锁定') }}>
              <Lock className="h-3.5 w-3.5" />锁定
            </Button>}
          </div>
        </div>
        {!vault ? <div className="flex items-center gap-2 border-t border-border pt-4 text-[12px] text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在读取保险库状态…</div> : vault.initialized && !vault.unlocked ? <div className="flex flex-wrap items-end gap-3 border-t border-border pt-4">
          <label className="min-w-56 flex-1 space-y-1.5 text-[12px] font-medium">保险库口令
            <Input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} />
          </label>
          <Button type="button" className="gap-1.5" disabled={busy || !password} onClick={() => { void perform(() => unlockVault(password), '保险库已解锁') }}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Unlock className="h-4 w-4" />}解锁
          </Button>
        </div> : null}
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-[var(--shadow-keiko-sm)]">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[14px] font-semibold">秘密记录</h2>
          <p className="mt-1 text-[12px] text-muted-foreground">这里只展示名称和说明。新增、修改、轮换和删除请在任务中交由 Agent 发起。</p>
        </div>
        {!vault?.items.length ? <EmptyState icon={KeyRound} title="暂无秘密记录" description="在任务中告诉 Agent 需要保存的凭据，Agent 会生成名称和说明，并在审批时请你输入秘密值。" /> : <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead className="border-b border-border bg-secondary/40 text-muted-foreground"><tr><th className="px-5 py-3 font-medium">名称</th><th className="px-5 py-3 font-medium">说明</th><th className="px-5 py-3 font-medium">记录 ID</th><th className="px-5 py-3 font-medium">更新时间</th></tr></thead>
            <tbody className="divide-y divide-border">{vault.items.map((item) => <tr key={item.itemId}>
              <td className="px-5 py-3 font-medium text-foreground">{item.name}</td>
              <td className="max-w-72 px-5 py-3 text-muted-foreground">{item.description || '—'}</td>
              <td className="px-5 py-3 font-mono text-[11px] text-muted-foreground">{item.itemId}</td>
              <td className="whitespace-nowrap px-5 py-3 text-muted-foreground">{new Date(item.updatedAt).toLocaleString()}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>

      {vault?.initialized && <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]">
        <div><h2 className="text-[14px] font-semibold">修改保险库口令</h2><p className="mt-1 text-[12px] text-muted-foreground">只重新包装保险库主密钥，不会修改已有秘密记录。</p></div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="space-y-1.5 text-[12px] font-medium">当前口令<Input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} disabled={busy || !vault.unlocked} /></label>
          <label className="space-y-1.5 text-[12px] font-medium">新口令<Input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} disabled={busy || !vault.unlocked} /></label>
          <label className="space-y-1.5 text-[12px] font-medium">确认新口令<Input type="password" autoComplete="new-password" value={newPasswordConfirmation} onChange={(event) => setNewPasswordConfirmation(event.target.value)} disabled={busy || !vault.unlocked} /></label>
        </div>
        <Button type="button" variant="outline" disabled={busy || !vault.unlocked} onClick={() => { void changePassword() }}>修改口令</Button>
        {!vault.unlocked && <p className="text-[12px] text-muted-foreground">请先解锁保险库。</p>}
      </section>}
    </div>

    <Dialog open={initDialogOpen} onOpenChange={handleInitDialogOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>初始化保险库</DialogTitle>
          <DialogDescription>口令无法找回。忘记口令后，已有秘密无法恢复。</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { void initialize(event) }} className="space-y-4">
          <div className="space-y-3">
            <label className="block space-y-1.5 text-[12px] font-medium">
              <span>保险库口令</span>
              <Input
                type="password"
                autoComplete="new-password"
                autoFocus
                placeholder="输入保险库口令"
                value={password}
                onChange={(event) => { setPassword(event.target.value); setInitError('') }}
                disabled={busy}
                error={Boolean(initError && !password)}
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium">
              <span>确认口令</span>
              <Input
                type="password"
                autoComplete="new-password"
                placeholder="再次输入以确认口令"
                value={confirmation}
                onChange={(event) => { setConfirmation(event.target.value); setInitError('') }}
                disabled={busy}
                error={Boolean(initError && password !== confirmation)}
              />
            </label>
          </div>
          {initError && (
            <div className="rounded-xl border border-destructive/30 bg-destructive-muted px-3 py-2 text-[12px] text-destructive" role="alert">
              {initError}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => handleInitDialogOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" className="gap-1.5" disabled={busy || !password || !confirmation}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
              {busy ? '初始化中…' : '确认初始化'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </div>
}
