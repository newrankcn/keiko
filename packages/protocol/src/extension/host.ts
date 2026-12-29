import type { ExtensionBusinessApi } from './business.js'
import { normalizeExtensionPermissions, type ExtensionPermission, type JsonValue, type RequestOptions } from './common.js'
import { EXTENSION_HOST_LIMITS, type ExtensionHostMethod } from './runtime.js'
import type { ExtensionPackage } from './manifest.js'
import type { ExtensionDescriptor, ExtensionLogger, SecretStorage } from './lifecycle.js'
export {
  EXTENSION_API_VERSION,
  EXTENSION_ENFORCE_PERMISSIONS,
  EXTENSION_PERMISSIONS,
  LEGACY_EXTENSION_PERMISSION_MAP,
  KeikoError,
  isKeikoError,
  isExtensionPermission,
  isAcceptedExtensionPermission,
  normalizeExtensionPermissions,
} from './common.js'
export type * from './index.js'
export type * from './installation.js'
export * from './runtime.js'
export { assertJsonValue, assertJsonSchema, validateExtensionValue, canonicalJsonValue } from './json-validation.js'
export { normalizeExtensionConfig, validateExtensionSource, validateExtensionRecord, validateExtensionSetting, isExtensionId, isExtensionVersion } from './runtime-validation.js'
export { planExtensionServices } from './service-plan.js'
export { isExtensionName, isExtensionLocalId, isExtensionServiceId, satisfiesExtensionVersion, resolveExtensionEntry, validateExtensionPackage, extensionPackageFields, activatesAtStartup } from './manifest-validation.js'
export { validateExtensionOperation, readExtensionResult } from './operation-validation.js'

type PromiseMethodPaths<T> = { [K in keyof T & string]: T[K] extends (...args: never[]) => Promise<unknown>
  ? K : T[K] extends (...args: never[]) => unknown ? never : `${K}.${PromiseMethodPaths<T[K]>}` }[keyof T & string]
type AtPath<T, P extends string> = P extends `${infer K}.${infer R}` ? K extends keyof T ? AtPath<T[K], R> : never : P extends keyof T ? T[P] : never
export type ExtensionOperationId = PromiseMethodPaths<ExtensionBusinessApi>
export type ExtensionOperationMethod<K extends ExtensionOperationId> = AtPath<ExtensionBusinessApi, K>
export type ExtensionOperationArguments<K extends ExtensionOperationId> = ExtensionOperationMethod<K> extends (...args: infer A) => unknown ? A : never
export type ExtensionOperationResult<K extends ExtensionOperationId> = ExtensionOperationMethod<K> extends (...args: never[]) => infer R ? Awaited<R> : never

/** 私有传输只接受已登记的操作 ID，不接收路径、认证头或任意字段选择树。 */
export interface ExtensionOperationRequest {
  operation: ExtensionOperationId
  args: JsonValue[]
  idempotencyKey?: string
  /** 由受管命令或工具触发时附带的在途 callId；来源与权限以父进程登记为准。 */
  originCallId?: string
}

/** 业务操作所需权限要求：`null` 表示基础只读免权限点，数组表示满足其一即可。 */
export type ExtensionOperationPermission = ExtensionPermission | readonly ExtensionPermission[] | null

/** 注册表为两端共用的权限、副作用、参数个数、幂等及预算来源。 */
export interface ExtensionOperationDefinition {
  permission: ExtensionOperationPermission
  effect: 'read' | 'write'
  arguments: number
  idempotent?: true
  timeoutMs?: number
  binary?: 'input' | 'output'
}

/** 核验扩展清单与已批准权限是否同时满足目标操作所需的统一白名单权限（自动兼容过渡期旧权限别名）。 */
export function hasExtensionOperationPermission(
  manifestPermissions: readonly string[] | undefined,
  approvedPermissions: readonly string[] | undefined,
  required: ExtensionOperationPermission,
): boolean {
  if (required === null) return true
  const declared = new Set(normalizeExtensionPermissions(manifestPermissions))
  const approved = new Set(normalizeExtensionPermissions(approvedPermissions))
  const candidates = typeof required === 'string' ? [required] : required
  return candidates.some((permission) => declared.has(permission) && approved.has(permission))
}

const read = (permission: ExtensionOperationPermission, args: number): ExtensionOperationDefinition => ({ permission, effect: 'read', arguments: args })
const write = (permission: ExtensionOperationPermission, args: number, idempotent?: true): ExtensionOperationDefinition => ({ permission, effect: 'write', arguments: args, ...(idempotent ? { idempotent } : {}) })
/** 编译期检查方法覆盖，新增内置方法必须同时登记准入规则。watch 使用独立流生命周期。 */
export const EXTENSION_OPERATIONS: Readonly<Record<ExtensionOperationId, ExtensionOperationDefinition>> = Object.freeze({
  'agents.list': read(null, 1),
  'agents.get': read(null, 1),
  'agents.create': write('agent:manage', 1),
  'agents.update': write('agent:manage', 2),
  'agents.setModel': write('agent:manage', 2),
  'agents.setAccessMode': write('agent:manage', 2),
  'agents.previewDeletion': read('agent:manage', 1),
  'agents.delete': { ...write('agent:manage', 2, true), timeoutMs: 900_000 },
  'agents.instructions.get': read(null, 1),
  'agents.instructions.update': write('agent:manage', 2),
  'sessions.list': read(null, 1),
  'sessions.listSummaries': read(null, 1),
  'sessions.get': read(null, 1),
  'sessions.findByKey': read(null, 1),
  'sessions.create': write('chat:write', 1, true),
  'sessions.update': write('chat:write', 2),
  'sessions.delete': write('chat:write', 1),
  'sessions.getConversation': read(null, 2),
  'sessions.listMessages': read(null, 2),
  'sessions.listFiles': read(null, 1),
  'sessions.listFilePage': read(null, 2),
  'sessions.uploadFile': { ...write('chat:write', 2, true), binary: 'input' },
  'sessions.inputs.get': read(null, 1),
  'sessions.inputs.enqueue': write('chat:write', 2, true),
  'sessions.inputs.edit': write('chat:write', 2),
  'sessions.inputs.cancel': write('chat:write', 2),
  'sessions.inputs.steer': write('chat:write', 2),
  'sessions.inputs.resume': write('chat:write', 1),
  'runs.start': write('chat:write', 1, true),
  'runs.get': read(null, 1),
  'runs.edit': write('chat:write', 2, true),
  'runs.continue': write('chat:write', 1, true),
  'runs.cancel': write('chat:write', 1),
  'runs.resume': write('chat:write', 1),
  'runs.listEvents': read(null, 2),
  'approvals.resolve': write('chat:approve', 2),
  'questions.answer': write('chat:write', 1),
  'plans.list': read(null, 1),
  'plans.get': read(null, 2),
  'plans.download': { ...read(null, 2), binary: 'output' },
  'attachments.getLimits': read(null, 0),
  'attachments.upload': { ...write('chat:write', 2), binary: 'input' },
  'attachments.get': { ...read(null, 2), binary: 'output' },
  'projects.list': read(null, 1),
  'projects.get': read(null, 1),
  'projects.create': write('project:write', 1),
  'projects.update': write('project:write', 2),
  'projects.delete': write('project:write', 1),
  'worktrees.list': read(null, 1),
  'worktrees.create': write('project:write', 2),
  'worktrees.previewDeletion': read('project:write', 2),
  'worktrees.delete': write('project:write', 2),
  'workspace.getGitStatus': read(null, 1),
  'workspace.listFileMentions': read(null, 1),
  'workspace.previewFile': read(null, 1),
  'workspace.pickDirectory': write(['chat:write', 'project:write', 'agent:manage'], 1),
  'skills.list': read(null, 2),
  'models.providers.list': read(null, 0),
  'models.providers.create': write('provider:manage', 1),
  'models.providers.update': write('provider:manage', 2),
  'models.providers.delete': write('provider:manage', 1),
  'models.providers.discover': write('provider:manage', 1),
  'models.create': write('provider:manage', 2),
  'models.update': write('provider:manage', 3),
  'models.delete': write('provider:manage', 2),
  'models.getThinkingDefaults': read(null, 2),
  'mcp.servers.list': read(null, 0),
  'mcp.servers.get': read(null, 1),
  'mcp.servers.create': write('mcp:manage', 1),
  'mcp.servers.update': write('mcp:manage', 2),
  'mcp.servers.delete': write('mcp:manage', 2),
  'mcp.servers.test': write('mcp:manage', 1),
  'mcp.tools.list': read(null, 1),
  'mcp.tools.refresh': write('mcp:manage', 1),
  'memory.getInfo': read('memory:manage', 1),
  'memory.documents.list': read('memory:manage', 1),
  'memory.documents.get': read('memory:manage', 2),
  'memory.documents.write': write('memory:manage', 2),
  'memory.documents.delete': write('memory:manage', 2),
  'memory.search': read('memory:manage', 2),
  'memory.getFragment': read('memory:manage', 2),
  'memory.history.search': read('memory:manage', 2),
  'memory.history.get': read('memory:manage', 2),
  'memory.explain': read('memory:manage', 2),
  'memory.getRecallAudit': read('memory:manage', 2),
  'memory.curations.create': write('memory:manage', 2),
  'memory.curations.list': read('memory:manage', 2),
  'memory.curations.preview': read('memory:manage', 2),
  'memory.curations.apply': write('memory:manage', 3),
  'memory.curations.cancel': write('memory:manage', 3),
  'memory.curations.discard': write('memory:manage', 3),
  'memory.curations.rebaseline': write('memory:manage', 1),
  'channels.accounts.list': read('channel:manage', 0),
  'channels.wecom.getConfiguration': read('channel:manage', 0),
  'channels.wecom.updateConfiguration': write('channel:manage', 1),
  'channels.wecom.setCredential': write('channel:manage', 2),
  'jobs.list': read(null, 1),
  'jobs.get': read(null, 1),
  'jobs.findAgentDeletion': read(null, 2),
  'jobs.retry': { ...write('agent:manage', 1), timeoutMs: 900_000 },
  'jobs.cancel': write('agent:manage', 1),
  'telemetry.listRunTraces': read(null, 2),
  'telemetry.getRunTrace': read(null, 3),
  'telemetry.listRunSpanEvents': read(null, 4),
  'gateway.getStatus': read(null, 0),
} satisfies Record<ExtensionOperationId, ExtensionOperationDefinition>)

/** 独立门面通过此端口绑定归属；身份不由作者传入。 */
export interface ExtensionOperationPort {
  invoke<K extends ExtensionOperationId>(operation: K, args: ExtensionOperationArguments<K>, options?: RequestOptions): Promise<ExtensionOperationResult<K>>
  watchRun(runId: string, input: import('./business.js').RunWatchInput, options?: RequestOptions): AsyncIterable<import('./business.js').RunEvent>
  watchInputs(sessionId: string, options?: RequestOptions): AsyncIterable<import('../domain/session-input.js').SessionInputSnapshot>
}

/** 宿主装配参数只在可信加载边界使用，不作为公开 API 的身份注入参数。 */
export interface ExtensionHostEnvironment {
  runtime: 'host' | 'client'
  extension: ExtensionDescriptor
  manifest: ExtensionPackage['keiko']
  approvedPermissions: readonly ExtensionPermission[]
  /** 是否严格校验扩展权限声明；默认读取 EXTENSION_ENFORCE_PERMISSIONS（严格校验）。 */
  enforcePermissions?: boolean
  configuration: Readonly<import('./common.js').JsonObject>
  logger: ExtensionLogger
  operations: ExtensionOperationPort
  extensionDirectory?: string
  dataDirectory?: string
  secrets?: SecretStorage
  services?: import('./lifecycle.js').ExtensionServiceRegistry
  ui?: import('./lifecycle.js').ExtensionUiApi
  call(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>
}

/** 两端使用同一操作预算；永久删除等长操作等待实际业务退出。 */
export function extensionGatewayCallBudget(_method: ExtensionHostMethod, input: ExtensionOperationRequest): number {
  return EXTENSION_OPERATIONS[input?.operation]?.timeoutMs ?? EXTENSION_HOST_LIMITS.callMs
}
