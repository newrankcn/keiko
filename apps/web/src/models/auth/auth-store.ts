import { createStore } from 'zustand/vanilla'
import type { AuthModeResponse, AuthPrincipalView, PermissionCode } from '@keiko/protocol/gateway'

export interface AuthState {
  authMode: AuthModeResponse | null
  principal: AuthPrincipalView | null
  permissions: ReadonlySet<PermissionCode>
  setAuthMode: (mode: AuthModeResponse | null) => void
  setPrincipal: (principal: AuthPrincipalView | null) => void
  clearAuth: () => void
}

/** React-free 认证与权限状态存储；连接建立后由应用层同步最新主体与实时权限点。 */
export const authStore = createStore<AuthState>()((set) => ({
  authMode: null,
  principal: null,
  permissions: new Set<PermissionCode>(),
  setAuthMode: (authMode) => set({ authMode }),
  setPrincipal: (principal) => set({
    principal,
    permissions: new Set<PermissionCode>(principal?.permissions ?? []),
  }),
  clearAuth: () => set({
    principal: null,
    permissions: new Set<PermissionCode>(),
  }),
}))

/** 判断主体是否拥有单个权限点（管理员自动全量放行；未启用 RBAC 且无主体时不误拦）。 */
export function hasPrincipalPermission(
  principal: AuthPrincipalView | null,
  permissions: ReadonlySet<PermissionCode>,
  code: PermissionCode,
): boolean {
  if (!principal) return false
  if (principal.isAdmin) return true
  return permissions.has(code)
}

/** 判断主体是否至少拥有给定权限集合中的任一项。 */
export function hasAnyPrincipalPermission(
  principal: AuthPrincipalView | null,
  permissions: ReadonlySet<PermissionCode>,
  codes: readonly PermissionCode[],
): boolean {
  if (!principal) return false
  if (principal.isAdmin) return true
  return codes.some((code) => permissions.has(code))
}
