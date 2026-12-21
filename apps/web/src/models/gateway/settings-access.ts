import type { PermissionCode } from '@keiko/protocol/gateway'
import { isManagedBrowserAvailable } from './api.js'

/** 浏览器设置只需要观看权限，Gateway 还必须提供浏览器接口。 */
export function canAccessBrowserSettings(hasPermission: (code: PermissionCode) => boolean): boolean {
  return hasPermission('browser:view') && isManagedBrowserAvailable()
}
