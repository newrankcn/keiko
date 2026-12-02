import { useStore } from 'zustand'
import type { PermissionCode } from '@keiko/protocol/gateway'
import {
  authStore,
  hasAnyPrincipalPermission,
  hasPrincipalPermission,
} from '../../models/auth/auth-store.js'

/** 读取当前认证主体、模式与权限工具。 */
export function useAuth() {
  const authMode = useStore(authStore, (state) => state.authMode)
  const principal = useStore(authStore, (state) => state.principal)
  const permissions = useStore(authStore, (state) => state.permissions)
  return {
    authMode,
    principal,
    permissions,
    isAdmin: principal?.isAdmin ?? false,
    hasPermission: (code: PermissionCode) => hasPrincipalPermission(principal, permissions, code),
    hasAnyPermission: (codes: readonly PermissionCode[]) => hasAnyPrincipalPermission(principal, permissions, codes),
  }
}

/** 订阅当前登录主体是否拥有指定权限点。 */
export function usePermission(code: PermissionCode): boolean {
  return useStore(authStore, (state) => hasPrincipalPermission(state.principal, state.permissions, code))
}

/** 订阅当前登录主体是否至少拥有指定权限点中的任意一项。 */
export function useAnyPermission(codes: readonly PermissionCode[]): boolean {
  return useStore(authStore, (state) => hasAnyPrincipalPermission(state.principal, state.permissions, codes))
}
