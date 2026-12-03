import type { ReactNode } from 'react'
import type { PermissionCode } from '@keiko/protocol/gateway'
import { useAnyPermission, usePermission } from './usePermission.js'

/** 声明式组件级权限守卫；满足权限时渲染 children，否则渲染可选 fallback。 */
export function RequirePermission({
  code,
  anyOf,
  fallback = null,
  children,
}: {
  code?: PermissionCode
  anyOf?: readonly PermissionCode[]
  fallback?: ReactNode
  children: ReactNode
}) {
  const hasSingle = usePermission(code ?? 'rbac:manage')
  const hasAny = useAnyPermission(anyOf ?? [])
  const allowed = code !== undefined ? hasSingle : anyOf !== undefined ? hasAny : true
  return allowed ? <>{children}</> : <>{fallback}</>
}
