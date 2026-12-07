import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { KeyRound, Loader2, LogOut, Plus, RefreshCw, ShieldCheck, Trash2, UserCheck, UserPlus, Users, UserX } from 'lucide-react'
import { toast } from 'sonner'
import {
  ADMIN_ROLE_ID,
  isValidNickname,
  isValidUsername,
  type RoleView,
  type UserView,
} from '@keiko/protocol/gateway'
import { authStore } from '../../models/auth/auth-store.js'
import { rememberSetupSkipped } from '../../models/gateway/desktop-preferences.js'
import { useAuth } from '../../features/auth/usePermission.js'
import {
  bootstrapAdminAccount,
  createUser,
  deleteUser,
  getAuthMode,
  isGatewayAuthenticationError,
  listRoles,
  listUsers,
  resetUserPassword,
  revokeUserSessions,
  updateUser,
} from '../../models/gateway/api.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import { EmptyState } from '../../ui/empty-state.js'
import { Input } from '../../ui/input.js'

/** 用户管理视图；未初始化 RBAC 时提供首个管理员初始化引导，已初始化后支持完整用户生命周期管理。 */
export function UserSettingsView({
  searchQuery = '',
  onAuthenticationRequired,
  onOpenSystemSettings,
}: {
  searchQuery?: string
  onAuthenticationRequired: () => void
  onOpenSystemSettings?: () => void
}) {
  const { authMode, principal } = useAuth()
  const [users, setUsers] = useState<UserView[]>([])
  const [roles, setRoles] = useState<RoleView[]>([])
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  // 初始化首个管理员表单（userId 由系统自动生成）
  const [bootUsername, setBootUsername] = useState('admin')
  const [bootNickname, setBootNickname] = useState('管理员')
  const [bootPassword, setBootPassword] = useState('')
  const [bootConfirm, setBootConfirm] = useState('')
  const [bootError, setBootError] = useState('')

  // 新建用户弹窗（userId 由系统自动生成）
  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newNickname, setNewNickname] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newRoleIds, setNewRoleIds] = useState<string[]>(['member'])
  const [createError, setCreateError] = useState('')

  // 重置密码弹窗
  const [resetOpen, setResetOpen] = useState(false)
  const [resetPasswordValue, setResetPasswordValue] = useState('')
  const [resetError, setResetError] = useState('')

  // 删除确认弹窗
  const [deleteOpen, setDeleteOpen] = useState(false)

  // 详情编辑态
  const [editUsername, setEditUsername] = useState('')
  const [editNickname, setEditNickname] = useState('')
  const [editRoleIds, setEditRoleIds] = useState<string[]>([])

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError('')
    try {
      const [mode, roleList, userList] = await Promise.all([
        getAuthMode(signal),
        listRoles(signal),
        listUsers(signal),
      ])
      if (signal?.aborted) return
      authStore.getState().setAuthMode(mode)
      setRoles(roleList)
      setUsers(userList)
      setSelectedUserId((current) => {
        if (current && userList.some((item) => item.id === current)) return current
        return userList[0]?.id ?? null
      })
    } catch (cause) {
      if (signal?.aborted) return
      if (isGatewayAuthenticationError(cause)) {
        onAuthenticationRequired()
        return
      }
      setError(cause instanceof Error ? cause.message : '加载用户数据失败')
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [onAuthenticationRequired])

  useEffect(() => {
    const controller = new AbortController()
    void loadData(controller.signal)
    return () => controller.abort()
  }, [loadData])

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return users
    return users.filter((item) =>
      item.id.toLowerCase().includes(q) ||
      item.username.toLowerCase().includes(q) ||
      item.nickname.toLowerCase().includes(q) ||
      item.roles.some((role) => role.name.toLowerCase().includes(q)),
    )
  }, [users, searchQuery])

  const selectedUser = useMemo(
    () => users.find((item) => item.id === selectedUserId) ?? null,
    [users, selectedUserId],
  )

  useEffect(() => {
    if (!selectedUser) return
    setEditUsername(selectedUser.username)
    setEditNickname(selectedUser.nickname)
    setEditRoleIds([...selectedUser.roleIds])
  }, [selectedUser])

  const initialized = authMode?.initialized ?? users.length > 0

  const handleBootstrap = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const username = bootUsername.trim()
    const nickname = bootNickname.trim()
    if (!isValidUsername(username)) {
      setBootError('用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名。')
      return
    }
    if (!isValidNickname(nickname)) {
      setBootError('昵称长度需在 1–32 个字符之间（支持 Emoji），不能包含控制字符、尖括号或连续多空格。')
      return
    }
    if (bootPassword.length < 8 || bootPassword.length > 128) {
      setBootError('密码长度需在 8 到 128 个字符之间。')
      return
    }
    if (bootPassword !== bootConfirm) {
      setBootError('两次输入的密码不一致。')
      return
    }
    setSaving(true)
    setBootError('')
    try {
      const result = await bootstrapAdminAccount({ username, nickname, password: bootPassword })
      authStore.getState().setPrincipal(result.principal)
      authStore.getState().setAuthMode({
        initialized: true,
        allowGatewayTokenWebLogin: authMode?.allowGatewayTokenWebLogin ?? true,
        ...(authMode?.instanceId ? { instanceId: authMode.instanceId } : {}),
      })
      rememberSetupSkipped(false)
      setBootPassword('')
      setBootConfirm('')
      toast.success(`已启用团队用户管理并自动以管理员「${result.principal.nickname}」身份登录`)
      await loadData()
    } catch (cause) {
      setBootError(cause instanceof Error ? cause.message : '初始化失败，请重试。')
    } finally {
      setSaving(false)
    }
  }

  const handleCreateUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const username = newUsername.trim()
    const nickname = newNickname.trim()
    if (!isValidUsername(username)) {
      setCreateError('用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名。')
      return
    }
    if (!isValidNickname(nickname)) {
      setCreateError('昵称长度需在 1–32 个字符之间（支持 Emoji），不能包含控制字符、尖括号或连续多空格。')
      return
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      setCreateError('初始密码长度需在 8 到 128 个字符之间。')
      return
    }
    setSaving(true)
    setCreateError('')
    try {
      const created = await createUser({
        username,
        nickname,
        password: newPassword,
        roleIds: newRoleIds,
      })
      setUsers((prev) => [...prev, created])
      setSelectedUserId(created.id)
      setCreateOpen(false)
      setNewUsername('')
      setNewNickname('')
      setNewPassword('')
      setNewRoleIds(roles.some((r) => r.id === 'member') ? ['member'] : [])
      toast.success(`已创建用户「${created.nickname}」(${created.id})`)
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : '创建用户失败')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedUser || saving) return
    const username = editUsername.trim()
    const nickname = editNickname.trim()
    if (!isValidUsername(username)) {
      toast.error('用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名')
      return
    }
    if (!isValidNickname(nickname)) {
      toast.error('昵称长度需在 1–32 个字符之间（支持 Emoji），不能包含控制字符、尖括号或连续多空格')
      return
    }
    setSaving(true)
    try {
      const updated = await updateUser(
        selectedUser.id,
        { username, nickname, roleIds: editRoleIds },
        selectedUser.revision,
      )
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      toast.success('用户资料与角色已保存')
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleStatus = async () => {
    if (!selectedUser || saving) return
    const nextStatus = selectedUser.status === 'active' ? 'disabled' : 'active'
    setSaving(true)
    try {
      const updated = await updateUser(
        selectedUser.id,
        { status: nextStatus },
        selectedUser.revision,
      )
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      toast.success(nextStatus === 'disabled' ? '已禁用该账号并使其全部旧令牌失效' : '已重新启用该账号')
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '状态切换失败')
    } finally {
      setSaving(false)
    }
  }

  const handleResetPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedUser || saving) return
    if (resetPasswordValue.length < 8 || resetPasswordValue.length > 128) {
      setResetError('新密码长度需在 8 到 128 个字符之间。')
      return
    }
    setSaving(true)
    setResetError('')
    try {
      const updated = await resetUserPassword(selectedUser.id, { newPassword: resetPasswordValue })
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      setResetOpen(false)
      setResetPasswordValue('')
      toast.success('密码已重置，该用户全部旧登录令牌已立即失效')
    } catch (cause) {
      setResetError(cause instanceof Error ? cause.message : '重置密码失败')
    } finally {
      setSaving(false)
    }
  }

  const handleRevokeSessions = async () => {
    if (!selectedUser || saving) return
    setSaving(true)
    try {
      const updated = await revokeUserSessions(selectedUser.id)
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      toast.success(`已强制下线「${updated.nickname}」全部设备`)
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '强制下线失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteUser = async () => {
    if (!selectedUser || saving) return
    setSaving(true)
    try {
      await deleteUser(selectedUser.id, selectedUser.revision)
      const remaining = users.filter((item) => item.id !== selectedUser.id)
      setUsers(remaining)
      setSelectedUserId(remaining[0]?.id ?? null)
      setDeleteOpen(false)
      toast.success(`已删除用户「${selectedUser.nickname}」`)
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '删除用户失败')
    } finally {
      setSaving(false)
    }
  }

  const toggleRoleSelection = (roleId: string, list: string[], setter: (next: string[]) => void) => {
    if (list.includes(roleId)) setter(list.filter((id) => id !== roleId))
    else setter([...list, roleId])
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        正在加载用户管理…
      </div>
    )
  }

  if (!initialized) {
    return (
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-[540px] rounded-2xl border border-border bg-card p-6 shadow-[var(--shadow-keiko-sm)]">
          <div className="flex items-center gap-2.5 text-foreground">
            <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold">启用团队用户与权限管理</h2>
          </div>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            当前实例运行在单机模式（仅使用 Gateway Token）。创建首个内置管理员账号后，系统将启用团队多用户登录与自定义角色分权，原有本机 CLI、Desktop 及折叠 Token 入口继续保持兼容。
          </p>
          <form onSubmit={handleBootstrap} className="mt-5 space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="boot-username" className="text-sm font-medium">登录用户名（小写字母或数字）</label>
                <Input
                  id="boot-username"
                  value={bootUsername}
                  onChange={(event) => { setBootUsername(event.target.value); setBootError('') }}
                  placeholder="2–32 位，例如 admin"
                  className="font-mono"
                  required
                  disabled={saving}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="boot-nickname" className="text-sm font-medium">显示昵称</label>
                <Input
                  id="boot-nickname"
                  value={bootNickname}
                  onChange={(event) => { setBootNickname(event.target.value); setBootError('') }}
                  placeholder="1–32 字符，例如 管理员"
                  required
                  disabled={saving}
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="boot-password" className="text-sm font-medium">初始密码</label>
                <Input
                  id="boot-password"
                  type="password"
                  value={bootPassword}
                  onChange={(event) => { setBootPassword(event.target.value); setBootError('') }}
                  placeholder="至少 8 位字符"
                  autoComplete="new-password"
                  required
                  disabled={saving}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="boot-confirm" className="text-sm font-medium">确认密码</label>
                <Input
                  id="boot-confirm"
                  type="password"
                  value={bootConfirm}
                  onChange={(event) => { setBootConfirm(event.target.value); setBootError('') }}
                  placeholder="再次输入密码"
                  autoComplete="new-password"
                  required
                  disabled={saving}
                />
              </div>
            </div>
            {bootError && <p role="alert" className="text-xs text-destructive">{bootError}</p>}
            <Button type="submit" disabled={saving || principal?.kind !== 'gateway-token'} className="gap-1.5">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <UserPlus className="h-4 w-4" aria-hidden="true" />}
              创建首个管理员并启用
            </Button>
          </form>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden">
      {/* 中间栏：用户列表 */}
      <section className="flex w-[280px] shrink-0 flex-col border-r border-border bg-card/40">
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border/70 px-3.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold">用户列表</span>
            <Badge variant="secondary" className="text-[11px]">{filteredUsers.length}</Badge>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              onClick={() => void loadData()}
              aria-label="刷新用户列表"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
            <Button
              size="sm"
              className="h-7 gap-1 px-2.5 text-[12px]"
              onClick={() => {
                setCreateError('')
                setNewRoleIds(roles.some((r) => r.id === 'member') ? ['member'] : [])
                setCreateOpen(true)
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              新建
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
          {error && <p className="px-2 py-2 text-xs text-destructive">{error}</p>}
          {authMode?.allowGatewayTokenWebLogin && onOpenSystemSettings && (
            <div className="mb-1.5 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-[11px] leading-4 text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">Web Token 登录仍开启</span>
                <button
                  type="button"
                  onClick={onOpenSystemSettings}
                  className="shrink-0 font-medium text-primary hover:underline cursor-pointer"
                >
                  前往关闭
                </button>
              </div>
              <p className="mt-1">可在「系统设置」中手动关闭，仅保留账号密码登录。</p>
            </div>
          )}
          {filteredUsers.map((user) => {
            const active = user.id === selectedUserId
            return (
              <button
                key={user.id}
                type="button"
                onClick={() => setSelectedUserId(user.id)}
                className={`flex w-full flex-col rounded-xl px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  active
                    ? 'bg-card ring-1 ring-border shadow-[var(--shadow-keiko-sm)]'
                    : 'hover:bg-accent/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-medium text-foreground">{user.nickname}</span>
                  <Badge variant={user.status === 'active' ? 'secondary' : 'destructive'} className="shrink-0 text-[10px]">
                    {user.status === 'active' ? '启用' : '已禁用'}
                  </Badge>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {user.id} · @{user.username}
                </div>
                {user.roles.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {user.roles.map((role) => (
                      <span
                        key={role.id}
                        className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground"
                      >
                        {role.name}
                      </span>
                    ))}
                  </div>
                )}
              </button>
            )
          })}
        </div>
      </section>

      {/* 右侧栏：用户详情与角色分配 */}
      <section className="min-w-0 flex-1 overflow-y-auto p-6">
        {!selectedUser ? (
          <EmptyState
            icon={Users}
            title="请选择一名用户"
            description="在左侧选择用户查看和编辑其用户名、昵称、角色分配与账号状态。"
          />
        ) : (
          <div className="mx-auto max-w-[680px] space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-semibold text-foreground">{selectedUser.nickname}</h2>
                  <Badge variant={selectedUser.status === 'active' ? 'secondary' : 'destructive'}>
                    {selectedUser.status === 'active' ? '启用中' : '已禁用'}
                  </Badge>
                </div>
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  用户 ID：{selectedUser.id} · 最近登录：{selectedUser.lastLoginAt ? new Date(selectedUser.lastLoginAt).toLocaleString() : '从未登录'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => { setResetPasswordValue(''); setResetError(''); setResetOpen(true) }} disabled={saving}>
                  <KeyRound className="mr-1.5 h-3.5 w-3.5" />
                  重置密码
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => void handleRevokeSessions()} disabled={saving}>
                  <LogOut className="mr-1.5 h-3.5 w-3.5" />
                  强制下线
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => void handleToggleStatus()} disabled={saving}>
                  {selectedUser.status === 'active' ? (
                    <>
                      <UserX className="mr-1.5 h-3.5 w-3.5" />
                      禁用账号
                    </>
                  ) : (
                    <>
                      <UserCheck className="mr-1.5 h-3.5 w-3.5" />
                      启用账号
                    </>
                  )}
                </Button>
                <Button type="button" variant="destructive" size="sm" onClick={() => setDeleteOpen(true)} disabled={saving}>
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  删除
                </Button>
              </div>
            </div>

            <form onSubmit={handleSaveUser} className="space-y-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-sm font-medium">用户 ID（系统生成，不可修改）</label>
                  <Input value={selectedUser.id} disabled className="font-mono bg-secondary/50" />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-username" className="text-sm font-medium">登录用户名（小写字母或数字）</label>
                  <Input
                    id="edit-username"
                    value={editUsername}
                    onChange={(event) => setEditUsername(event.target.value)}
                    placeholder="2–32 位小写字母或数字"
                    className="font-mono"
                    required
                    disabled={saving}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="edit-nickname" className="text-sm font-medium">显示昵称</label>
                <Input
                  id="edit-nickname"
                  value={editNickname}
                  onChange={(event) => setEditNickname(event.target.value)}
                  required
                  disabled={saving}
                />
              </div>

              <div className="space-y-2">
                <div className="text-sm font-medium">分配角色（权限实时合并生效）</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {roles.map((role) => {
                    const checked = editRoleIds.includes(role.id)
                    return (
                      <label
                        key={role.id}
                        className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors ${
                          checked ? 'border-primary/60 bg-primary/5' : 'border-border bg-card hover:bg-accent/40'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRoleSelection(role.id, editRoleIds, setEditRoleIds)}
                          className="mt-0.5 h-4 w-4 rounded accent-primary"
                          disabled={saving}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">{role.name}</span>
                            {role.id === ADMIN_ROLE_ID && (
                              <Badge variant="secondary" className="text-[10px]">内置全权</Badge>
                            )}
                          </div>
                          {role.description && (
                            <p className="mt-0.5 text-xs text-muted-foreground line-clamp-2">{role.description}</p>
                          )}
                        </div>
                      </label>
                    )
                  })}
                </div>
              </div>

              <div className="flex justify-end">
                <Button type="submit" disabled={saving}>
                  {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />}
                  保存修改
                </Button>
              </div>
            </form>
          </div>
        )}
      </section>

      {/* 新建用户弹窗 */}
      <Dialog open={createOpen} onOpenChange={(open) => { if (!saving) setCreateOpen(open) }}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>新建用户</DialogTitle>
            <DialogDescription>用户 ID 将由系统自动生成；请填写唯一的登录用户名、展示昵称和初始密码。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateUser} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="new-user-username" className="text-sm font-medium">用户名（小写字母或数字）</label>
                <Input
                  id="new-user-username"
                  value={newUsername}
                  onChange={(event) => { setNewUsername(event.target.value); setCreateError('') }}
                  placeholder="2–32 位，例如 zhangsan01"
                  className="font-mono"
                  required
                  disabled={saving}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="new-user-nickname" className="text-sm font-medium">昵称</label>
                <Input
                  id="new-user-nickname"
                  value={newNickname}
                  onChange={(event) => { setNewNickname(event.target.value); setCreateError('') }}
                  placeholder="1–32 字符，例如 张三"
                  required
                  disabled={saving}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="new-user-password" className="text-sm font-medium">初始密码</label>
              <Input
                id="new-user-password"
                type="password"
                value={newPassword}
                onChange={(event) => { setNewPassword(event.target.value); setCreateError('') }}
                placeholder="至少 8 位字符"
                autoComplete="new-password"
                required
                disabled={saving}
              />
            </div>
            <div className="space-y-2">
              <div className="text-sm font-medium">分配角色</div>
              <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-xl border border-border p-2.5">
                {roles.map((role) => (
                  <label key={role.id} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-accent/50">
                    <input
                      type="checkbox"
                      checked={newRoleIds.includes(role.id)}
                      onChange={() => toggleRoleSelection(role.id, newRoleIds, setNewRoleIds)}
                      className="h-4 w-4 rounded accent-primary"
                      disabled={saving}
                    />
                    <span className="font-medium">{role.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">({role.id})</span>
                  </label>
                ))}
              </div>
            </div>
            {createError && <p role="alert" className="text-xs text-destructive">{createError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={saving}>取消</Button>
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />}
                创建用户
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 重置密码弹窗 */}
      <Dialog open={resetOpen} onOpenChange={(open) => { if (!saving) setResetOpen(open) }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>重置密码</DialogTitle>
            <DialogDescription>
              为「{selectedUser?.nickname}」设置新密码。提交后该用户所有已签发 JWT 将立即失效。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleResetPassword} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="reset-new-password" className="text-sm font-medium">新密码</label>
              <Input
                id="reset-new-password"
                type="password"
                value={resetPasswordValue}
                onChange={(event) => { setResetPasswordValue(event.target.value); setResetError('') }}
                placeholder="8–128 位字符"
                autoComplete="new-password"
                required
                disabled={saving}
              />
            </div>
            {resetError && <p role="alert" className="text-xs text-destructive">{resetError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setResetOpen(false)} disabled={saving}>取消</Button>
              <Button type="submit" disabled={saving || !resetPasswordValue}>确认重置</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除用户确认弹窗 */}
      <Dialog open={deleteOpen} onOpenChange={(open) => { if (!saving) setDeleteOpen(open) }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>确认删除用户</DialogTitle>
            <DialogDescription>
              删除后「{selectedUser?.nickname}」({selectedUser?.id}) 将无法再登录，且操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeleteOpen(false)} disabled={saving}>取消</Button>
            <Button type="button" variant="destructive" onClick={() => void handleDeleteUser()} disabled={saving}>
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
