import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Copy, Loader2, Lock, Plus, RefreshCw, Shield, ShieldAlert, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  ADMIN_ROLE_ID,
  RBAC_PERMISSION_GROUPS,
  RBAC_PERMISSIONS,
  type PermissionCode,
  type PermissionCatalogResponse,
  type RoleView,
} from '@keiko/protocol/gateway'
import {
  createRole,
  deleteRole,
  getRbacPermissions,
  isGatewayAuthenticationError,
  listRoles,
  updateRole,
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
import { Textarea } from '../../ui/textarea.js'

/** 自定义角色与权限点勾选视图；内置 admin 角色锁定全量权限，其余角色可自由勾选 14 项原子权限。 */
export function RoleSettingsView({
  searchQuery = '',
  onAuthenticationRequired,
}: {
  searchQuery?: string
  onAuthenticationRequired: () => void
}) {
  const [roles, setRoles] = useState<RoleView[]>([])
  const [catalog, setCatalog] = useState<PermissionCatalogResponse>({
    groups: RBAC_PERMISSION_GROUPS,
    permissions: RBAC_PERMISSIONS,
  })
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // 详情编辑态
  const [editName, setEditName] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editPermissions, setEditPermissions] = useState<PermissionCode[]>([])

  // 新建/复制角色弹窗
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [newPermissions, setNewPermissions] = useState<PermissionCode[]>([])
  const [createError, setCreateError] = useState('')

  // 删除确认弹窗
  const [deleteOpen, setDeleteOpen] = useState(false)

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError('')
    try {
      const [roleList, permissionCatalog] = await Promise.all([
        listRoles(signal),
        getRbacPermissions(signal),
      ])
      if (signal?.aborted) return
      setRoles(roleList)
      setCatalog(permissionCatalog)
      setSelectedRoleId((current) => {
        if (current && roleList.some((item) => item.id === current)) return current
        return roleList[0]?.id ?? null
      })
    } catch (cause) {
      if (signal?.aborted) return
      if (isGatewayAuthenticationError(cause)) {
        onAuthenticationRequired()
        return
      }
      setError(cause instanceof Error ? cause.message : '加载角色与权限目录失败')
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [onAuthenticationRequired])

  useEffect(() => {
    const controller = new AbortController()
    void loadData(controller.signal)
    return () => controller.abort()
  }, [loadData])

  const filteredRoles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return roles
    return roles.filter((role) =>
      role.name.toLowerCase().includes(q) ||
      role.id.toLowerCase().includes(q) ||
      (role.description ?? '').toLowerCase().includes(q),
    )
  }, [roles, searchQuery])

  const selectedRole = useMemo(
    () => roles.find((role) => role.id === selectedRoleId) ?? null,
    [roles, selectedRoleId],
  )

  useEffect(() => {
    if (!selectedRole) return
    setEditName(selectedRole.name)
    setEditDescription(selectedRole.description ?? '')
    setEditPermissions([...selectedRole.permissions])
  }, [selectedRole])

  const isSelectedAdmin = selectedRole?.id === ADMIN_ROLE_ID

  const togglePermission = (code: PermissionCode) => {
    if (isSelectedAdmin) return
    setEditPermissions((prev) =>
      prev.includes(code) ? prev.filter((item) => item !== code) : [...prev, code],
    )
  }

  const toggleGroup = (groupCodes: readonly PermissionCode[]) => {
    if (isSelectedAdmin) return
    const allSelected = groupCodes.every((code) => editPermissions.includes(code))
    setEditPermissions((prev) => {
      if (allSelected) return prev.filter((item) => !groupCodes.includes(item))
      const merged = new Set(prev)
      for (const code of groupCodes) merged.add(code)
      return [...merged]
    })
  }

  const handleSaveRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedRole || saving) return
    const name = editName.trim()
    if (!name) {
      toast.error('请填写角色名称')
      return
    }
    setSaving(true)
    try {
      const updated = await updateRole(
        selectedRole.id,
        {
          name,
          description: editDescription.trim() || null,
          ...(isSelectedAdmin ? {} : { permissions: editPermissions }),
        },
        selectedRole.revision,
      )
      setRoles((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      toast.success('角色与权限已保存并实时生效')
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '保存角色失败')
    } finally {
      setSaving(false)
    }
  }

  const openCreateDialog = (source?: RoleView) => {
    setCreateError('')
    setNewName(source ? `${source.name} 副本` : '')
    setNewDescription(source?.description ?? '')
    setNewPermissions(source ? [...source.permissions] : [])
    setCreateOpen(true)
  }

  const handleCreateRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const name = newName.trim()
    if (!name) {
      setCreateError('请填写角色名称')
      return
    }
    setSaving(true)
    setCreateError('')
    try {
      const created = await createRole({
        name,
        description: newDescription.trim() || null,
        permissions: newPermissions,
      })
      setRoles((prev) => [...prev, created])
      setSelectedRoleId(created.id)
      setCreateOpen(false)
      toast.success(`已创建角色「${created.name}」`)
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : '创建角色失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteRole = async () => {
    if (!selectedRole || saving) return
    setSaving(true)
    try {
      await deleteRole(selectedRole.id, selectedRole.revision)
      const remaining = roles.filter((item) => item.id !== selectedRole.id)
      setRoles(remaining)
      setSelectedRoleId(remaining[0]?.id ?? null)
      setDeleteOpen(false)
      toast.success(`已删除角色「${selectedRole.name}」`)
    } catch (cause) {
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
      else toast.error(cause instanceof Error ? cause.message : '删除角色失败')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        正在加载角色权限…
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden">
      {/* 中间栏：角色列表 */}
      <section className="flex w-[260px] shrink-0 flex-col border-r border-border bg-card/40">
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border/70 px-3.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold">角色列表</span>
            <Badge variant="secondary" className="text-[11px]">{filteredRoles.length}</Badge>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              onClick={() => void loadData()}
              aria-label="刷新角色列表"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" className="h-7 gap-1 px-2.5 text-[12px]" onClick={() => openCreateDialog()}>
              <Plus className="h-3.5 w-3.5" />
              新建
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
          {error && <p className="px-2 py-2 text-xs text-destructive">{error}</p>}
          {filteredRoles.map((role) => {
            const active = role.id === selectedRoleId
            return (
              <button
                key={role.id}
                type="button"
                onClick={() => setSelectedRoleId(role.id)}
                className={`flex w-full flex-col rounded-xl px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  active
                    ? 'bg-card ring-1 ring-border shadow-[var(--shadow-keiko-sm)]'
                    : 'hover:bg-accent/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-medium text-foreground">{role.name}</span>
                  {role.id === ADMIN_ROLE_ID ? (
                    <Badge variant="secondary" className="shrink-0 text-[10px]">内置全权</Badge>
                  ) : (
                    <span className="shrink-0 text-[11px] text-muted-foreground">{role.permissions.length} 项</span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span className="truncate font-mono">{role.id}</span>
                  <span className="shrink-0">{role.userCount} 人</span>
                </div>
              </button>
            )
          })}
        </div>
      </section>

      {/* 右侧栏：角色详情与权限勾选矩阵 */}
      <section className="min-w-0 flex-1 overflow-y-auto p-6">
        {!selectedRole ? (
          <EmptyState
            icon={Shield}
            title="请选择一个角色"
            description="选择内置或自定义角色查看并勾选其拥有的操作与管理权限点。"
          />
        ) : (
          <form onSubmit={handleSaveRole} className="mx-auto max-w-[760px] space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-semibold text-foreground">{selectedRole.name}</h2>
                  {isSelectedAdmin && (
                    <Badge variant="secondary" className="gap-1">
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      内置管理员
                    </Badge>
                  )}
                </div>
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  角色 ID：{selectedRole.id} · 绑定用户：{selectedRole.userCount} 人
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => openCreateDialog(selectedRole)} disabled={saving}>
                  <Copy className="mr-1.5 h-3.5 w-3.5" />
                  复制为新角色
                </Button>
                {!isSelectedAdmin && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => setDeleteOpen(true)}
                    disabled={saving || selectedRole.userCount > 0}
                    title={selectedRole.userCount > 0 ? '该角色仍绑定了用户，无法删除' : undefined}
                  >
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    删除
                  </Button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="role-name" className="text-sm font-medium">角色名称</label>
                <Input
                  id="role-name"
                  value={editName}
                  onChange={(event) => setEditName(event.target.value)}
                  required
                  disabled={saving}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="role-desc" className="text-sm font-medium">说明（可选）</label>
                <Textarea
                  id="role-desc"
                  rows={1}
                  value={editDescription}
                  onChange={(event) => setEditDescription(event.target.value)}
                  placeholder="简要描述该角色适用成员范围"
                  disabled={saving}
                />
              </div>
            </div>

            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">权限点配置</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {isSelectedAdmin
                      ? '内置管理员自动拥有全量权限，不可缩减或删除。'
                      : '所有已登录成员默认具备工作台只读浏览能力，在此按需勾选写操作与后台管理权限。'}
                  </p>
                </div>
                <Badge variant="outline" className="font-mono text-xs">
                  已选 {editPermissions.length} / {catalog.permissions.length}
                </Badge>
              </div>

              {catalog.groups.map((group) => {
                const items = catalog.permissions.filter((item) => item.group === group.id)
                const groupCodes = items.map((item) => item.code)
                const selectedCount = groupCodes.filter((code) => editPermissions.includes(code)).length
                const allSelected = selectedCount === groupCodes.length && groupCodes.length > 0

                return (
                  <div key={group.id} className="rounded-2xl border border-border bg-card p-4">
                    <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-3">
                      <div>
                        <div className="text-sm font-semibold text-foreground">{group.label}</div>
                        <p className="mt-0.5 text-xs text-muted-foreground">{group.description}</p>
                      </div>
                      {!isSelectedAdmin && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 shrink-0 text-xs"
                          onClick={() => toggleGroup(groupCodes)}
                          disabled={saving}
                        >
                          {allSelected ? '取消全选' : '本组全选'}
                        </Button>
                      )}
                    </div>
                    <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {items.map((item) => {
                        const checked = isSelectedAdmin || editPermissions.includes(item.code)
                        return (
                          <label
                            key={item.code}
                            className={`flex items-start gap-2.5 rounded-xl border p-3 transition-colors ${
                              isSelectedAdmin ? 'cursor-default opacity-85' : 'cursor-pointer'
                            } ${
                              checked ? 'border-primary/50 bg-primary/5' : 'border-border/80 hover:bg-accent/40'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePermission(item.code)}
                              disabled={saving || isSelectedAdmin}
                              className="mt-0.5 h-4 w-4 rounded accent-primary"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[13px] font-medium text-foreground">{item.label}</span>
                                {item.highRisk && (
                                  <Badge variant="destructive" className="gap-0.5 px-1.5 py-0 text-[10px]">
                                    <ShieldAlert className="h-2.5 w-2.5" aria-hidden="true" />
                                    高危
                                  </Badge>
                                )}
                              </div>
                              <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">{item.code}</div>
                              <p className="mt-1 text-xs leading-4 text-muted-foreground">{item.description}</p>
                            </div>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden="true" />}
                保存角色
              </Button>
            </div>
          </form>
        )}
      </section>

      {/* 新建/复制角色弹窗 */}
      <Dialog open={createOpen} onOpenChange={(open) => { if (!saving) setCreateOpen(open) }}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>新建自定义角色</DialogTitle>
            <DialogDescription>创建后可在右侧自由勾选 14 项原子权限点并分配给用户。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateRole} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="new-role-name" className="text-sm font-medium">角色名称</label>
              <Input
                id="new-role-name"
                value={newName}
                onChange={(event) => { setNewName(event.target.value); setCreateError('') }}
                placeholder="例如 前端研发、测试成员"
                required
                disabled={saving}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="new-role-desc" className="text-sm font-medium">角色说明（可选）</label>
              <Textarea
                id="new-role-desc"
                rows={2}
                value={newDescription}
                onChange={(event) => setNewDescription(event.target.value)}
                placeholder="简要描述该角色权限范围"
                disabled={saving}
              />
            </div>
            {createError && <p role="alert" className="text-xs text-destructive">{createError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={saving}>取消</Button>
              <Button type="submit" disabled={saving}>创建并配置权限</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除角色确认弹窗 */}
      <Dialog open={deleteOpen} onOpenChange={(open) => { if (!saving) setDeleteOpen(open) }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>确认删除角色</DialogTitle>
            <DialogDescription>
              确认永久删除角色「{selectedRole?.name}」？此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeleteOpen(false)} disabled={saving}>取消</Button>
            <Button type="button" variant="destructive" onClick={() => void handleDeleteRole()} disabled={saving}>
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
