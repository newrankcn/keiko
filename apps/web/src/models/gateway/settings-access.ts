import type { PermissionCode } from '@keiko/protocol/gateway'
import { isManagedBrowserAvailable } from './api.js'

const managementPermissions: readonly PermissionCode[] = [
  'agent:manage', 'provider:manage', 'mcp:manage', 'channel:manage', 'memory:manage',
  'extension:manage', 'vault:manage', 'system:manage', 'user:manage', 'role:manage',
]

/** 浏览器设置只需要观看权限，Gateway 还必须提供浏览器接口。 */
export function canAccessBrowserSettings(hasPermission: (code: PermissionCode) => boolean): boolean {
  return hasPermission('browser:view') && isManagedBrowserAvailable()
}

/** 任一管理分类或浏览器设置可用时，工作台提供设置入口。 */
export function canAccessSettings(hasPermission: (code: PermissionCode) => boolean): boolean {
  return managementPermissions.some(hasPermission) || canAccessBrowserSettings(hasPermission)
}
