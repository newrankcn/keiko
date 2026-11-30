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

/** 批准的能力互不隐含，写权限不包含对应的读权限。 */
export const EXTENSION_PERMISSIONS = [
  'agents.read', 'agents.write', 'sessions.read', 'sessions.write', 'runs.read', 'runs.write',
  'approvals.resolve', 'questions.answer', 'projects.read', 'projects.write',
  'workspace.read', 'workspace.write', 'workspace.select', 'skills.read',
  'models.read', 'models.write', 'mcp.read', 'mcp.write', 'memory.read', 'memory.write',
  'channels.read', 'channels.write', 'channels.credentials.write',
  'attachments.read', 'attachments.write', 'telemetry.read',
] as const
export type ExtensionPermission = typeof EXTENSION_PERMISSIONS[number]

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
