import { EXTENSION_GRANTABLE_PERMISSION_CODES } from '../gateway/rbac.js'

/** 可跨宿主边界传递的纯 JSON；二进制使用独立的 Uint8Array 契约。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }
export type JsonSchema = JsonObject

/** 只结束本次等待；取消不承诺回滚已经提交的业务。 */
export interface RequestOptions { signal?: AbortSignal }
/** 同一次业务提交保持稳定的键；结果未知时不得自动换键重放。 */
export interface IdempotentOptions extends RequestOptions { idempotencyKey: string }
/** 未分页的完整列表和末页均使用 nextCursor: null。 */
export interface ListResult<T> { items: readonly T[]; nextCursor: string | null }
/** 释放可以异步完成；宿主等待实际退出后才放开资源引用。 */
export interface Disposable { dispose(): void | Promise<void> }

/**
 * Host 扩展可申请的受管权限白名单，直接派生自统一 RBAC 权限目录中显式标记开放的项。
 * 未入白名单的系统控制面与高危权限默认不可授予扩展；基础只读能力与 HTTP 路由对齐，不设独立权限点。
 */
export const EXTENSION_PERMISSIONS = EXTENSION_GRANTABLE_PERMISSION_CODES
export type ExtensionPermission = (typeof EXTENSION_PERMISSIONS)[number]

/**
 * 扩展侧权限校验开关（过渡期默认关闭，放行白名单内能力并记录告警，为插件适配留出窗口）。
 * 切换为 true 后将严格要求插件声明并获批对应白名单权限；未入白名单的高危控制面能力始终不开放。
 */
export const EXTENSION_ENFORCE_PERMISSIONS = false

/**
 * 过渡期旧版扩展权限名到统一权限点的映射；`null` 表示对应能力已对齐为基础只读（无需权限点）。
 * 仅用于存量清单与已落盘安装记录的平滑兼容，不进入公开 `ExtensionPermission` 契约。
 */
export const LEGACY_EXTENSION_PERMISSION_MAP: Readonly<Record<string, ExtensionPermission | null>> = Object.freeze({
  'agents.read': null,
  'agents.write': 'agent:manage',
  'sessions.read': null,
  'sessions.write': 'chat:write',
  'runs.read': null,
  'runs.write': 'chat:write',
  'approvals.resolve': 'chat:approve',
  'questions.answer': 'chat:write',
  'projects.read': null,
  'projects.write': 'project:write',
  'workspace.read': null,
  'workspace.write': 'project:write',
  'workspace.select': 'project:write',
  'skills.read': null,
  'models.read': null,
  'models.write': 'provider:manage',
  'mcp.read': null,
  'mcp.write': 'mcp:manage',
  'memory.read': 'memory:manage',
  'memory.write': 'memory:manage',
  'channels.read': 'channel:manage',
  'channels.write': 'channel:manage',
  'channels.credentials.write': 'channel:manage',
  'attachments.read': null,
  'attachments.write': 'chat:write',
  'telemetry.read': null,
  'gateway.read': null,
})

const extensionPermissionSet = new Set<string>(EXTENSION_PERMISSIONS)

/** 判断给定值是否属于当前统一白名单内允许授予扩展的权限点。 */
export function isExtensionPermission(value: unknown): value is ExtensionPermission {
  return typeof value === 'string' && extensionPermissionSet.has(value)
}

/** 过渡期校验：接受当前扩展白名单权限或已登记的旧版权限别名，严格拒绝白名单外控制面权限。 */
export function isAcceptedExtensionPermission(value: unknown): boolean {
  return isExtensionPermission(value) || (typeof value === 'string' && Object.hasOwn(LEGACY_EXTENSION_PERMISSION_MAP, value))
}

/** 将包含旧版别名的权限列表去重归一化为统一扩展白名单权限点，忽略已取消权限点的基础只读旧名。 */
export function normalizeExtensionPermissions(permissions: readonly string[] | undefined): ExtensionPermission[] {
  if (!permissions?.length) return []
  const normalized = new Set<ExtensionPermission>()
  for (const permission of permissions) {
    if (isExtensionPermission(permission)) {
      normalized.add(permission)
      continue
    }
    if (Object.hasOwn(LEGACY_EXTENSION_PERMISSION_MAP, permission)) {
      const mapped = LEGACY_EXTENSION_PERMISSION_MAP[permission]
      if (mapped) normalized.add(mapped)
    }
  }
  return [...normalized]
}

/** 公开 API 独立版本；与 Keiko 主程序的发布版本分别校验。 */
export const EXTENSION_API_VERSION = '1.0.0-alpha.1'
export type OperationOutcome = 'not-dispatched' | 'known' | 'unknown'
/** 业务判断使用 code/outcome；details 只能包含可公开核对的脱敏事实。 */
export interface KeikoErrorDetails {
  code: string
  message: string
  operationId?: string
  outcome: OperationOutcome
  details?: JsonValue
}

/** 跨 IPC、命令桥和浏览器保持稳定字段，不依赖传输数字码。 */
export class KeikoError extends Error implements KeikoErrorDetails {
  readonly code: string
  readonly operationId?: string
  readonly outcome: OperationOutcome
  readonly details?: JsonValue

  constructor(input: KeikoErrorDetails) {
    super(input.message)
    this.name = 'KeikoError'
    this.code = input.code
    this.operationId = input.operationId
    this.outcome = input.outcome
    this.details = input.details
  }
}

/** 支持来自另一模块实例或另一传输边界的公开错误，不依赖 instanceof。 */
export function isKeikoError(value: unknown): value is KeikoError {
  if (!value || typeof value !== 'object') return false
  const error = value as Partial<KeikoError>
  return typeof error.code === 'string' && typeof error.message === 'string' &&
    ['not-dispatched', 'known', 'unknown'].includes(error.outcome ?? '') &&
    (error.operationId === undefined || typeof error.operationId === 'string')
}
