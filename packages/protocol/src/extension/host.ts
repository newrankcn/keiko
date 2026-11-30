import type { ExtensionBusinessApi } from './business.js'
import type { ExtensionPermission, JsonValue, RequestOptions } from './common.js'
import { EXTENSION_HOST_LIMITS, type ExtensionHostMethod } from './runtime.js'
import type { ExtensionPackage } from './manifest.js'
import type { ExtensionDescriptor, ExtensionLogger, SecretStorage } from './lifecycle.js'
export { EXTENSION_API_VERSION, EXTENSION_PERMISSIONS, KeikoError, isKeikoError } from './common.js'
export type * from './index.js'
export type * from './installation.js'
export * from './runtime.js'
export { assertJsonValue, assertJsonSchema, validateExtensionValue, canonicalJsonValue } from './json-validation.js'
export { normalizeExtensionConfig, validateExtensionSource, validateExtensionRecord, validateExtensionSetting, validateExtensionToolSelection, isExtensionId, isExtensionVersion } from './runtime-validation.js'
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
export interface ExtensionOperationRequest { operation: ExtensionOperationId; args: JsonValue[]; idempotencyKey?: string }
/** 注册表为两端共用的权限、副作用、参数个数、幂等及预算来源。 */
export interface ExtensionOperationDefinition {
  permission: ExtensionPermission
  effect: 'read' | 'write'
  arguments: number
  idempotent?: true
  timeoutMs?: number
  binary?: 'input' | 'output'
}

const read = (permission: ExtensionPermission, args: number): ExtensionOperationDefinition => ({ permission, effect: 'read', arguments: args })
const write = (permission: ExtensionPermission, args: number, idempotent?: true): ExtensionOperationDefinition => ({ permission, effect: 'write', arguments: args, ...(idempotent ? { idempotent } : {}) })
/** 编译期检查方法覆盖，新增内置方法必须同时登记准入规则。watch 使用独立流生命周期。 */
export const EXTENSION_OPERATIONS: Readonly<Record<ExtensionOperationId, ExtensionOperationDefinition>> = Object.freeze({
  'agents.list': read('agents.read', 1),
  'agents.get': read('agents.read', 1),
  'agents.create': write('agents.write', 1),
  'agents.update': write('agents.write', 2),
  'agents.setModel': write('agents.write', 2),
  'agents.setAccessMode': write('agents.write', 2),
  'agents.previewDeletion': read('agents.write', 1),
  'agents.delete': { ...write('agents.write', 2, true), timeoutMs: 900_000 },
  'agents.instructions.get': read('agents.read', 1),
  'agents.instructions.update': write('agents.write', 2),
  'sessions.list': read('sessions.read', 1),
  'sessions.listSummaries': read('sessions.read', 1),
  'sessions.get': read('sessions.read', 1),
  'sessions.findByKey': read('sessions.read', 1),
  'sessions.create': write('sessions.write', 1, true),
  'sessions.update': write('sessions.write', 2),
  'sessions.delete': write('sessions.write', 1),
  'sessions.getConversation': read('sessions.read', 2),
  'sessions.listMessages': read('sessions.read', 2),
  'sessions.inputs.get': read('sessions.read', 1),
  'sessions.inputs.enqueue': write('runs.write', 2, true),
  'sessions.inputs.edit': write('runs.write', 2),
  'sessions.inputs.cancel': write('runs.write', 2),
  'sessions.inputs.steer': write('runs.write', 2),
  'sessions.inputs.resume': write('runs.write', 1),
  'runs.start': write('runs.write', 1, true),
  'runs.get': read('runs.read', 1),
  'runs.edit': write('runs.write', 2, true),
  'runs.continue': write('runs.write', 1, true),
  'runs.cancel': write('runs.write', 1),
  'runs.resume': write('runs.write', 1),
  'runs.listEvents': read('runs.read', 2),
  'approvals.resolve': write('approvals.resolve', 2),
  'questions.answer': write('questions.answer', 1),
  'plans.list': read('sessions.read', 1),
  'plans.get': read('sessions.read', 2),
  'plans.download': { ...read('sessions.read', 2), binary: 'output' },
  'attachments.getLimits': read('attachments.read', 0),
  'attachments.upload': { ...write('attachments.write', 2), binary: 'input' },
  'attachments.get': { ...read('attachments.read', 2), binary: 'output' },
  'projects.list': read('projects.read', 1),
  'projects.get': read('projects.read', 1),
  'projects.create': write('projects.write', 1),
  'projects.update': write('projects.write', 2),
  'projects.delete': write('projects.write', 1),
  'worktrees.list': read('workspace.read', 1),
  'worktrees.create': write('workspace.write', 2),
  'worktrees.previewDeletion': read('workspace.write', 2),
  'worktrees.delete': write('workspace.write', 2),
  'workspace.getGitStatus': read('workspace.read', 1),
  'workspace.listFileMentions': read('workspace.read', 1),
  'workspace.previewFile': read('workspace.read', 1),
  'workspace.pickDirectory': write('workspace.select', 1),
  'skills.list': read('skills.read', 2),
  'models.providers.list': read('models.read', 0),
  'models.providers.create': write('models.write', 1),
  'models.providers.update': write('models.write', 2),
  'models.providers.delete': write('models.write', 1),
  'models.providers.discover': write('models.write', 1),
  'models.create': write('models.write', 2),
  'models.update': write('models.write', 3),
  'models.delete': write('models.write', 2),
  'models.getThinkingDefaults': read('models.read', 2),
  'mcp.servers.list': read('mcp.read', 0),
  'mcp.servers.get': read('mcp.read', 1),
  'mcp.servers.create': write('mcp.write', 1),
  'mcp.servers.update': write('mcp.write', 2),
  'mcp.servers.delete': write('mcp.write', 2),
  'mcp.servers.test': write('mcp.write', 1),
  'mcp.tools.list': read('mcp.read', 1),
  'mcp.tools.refresh': write('mcp.write', 1),
  'memory.getInfo': read('memory.read', 1),
  'memory.documents.list': read('memory.read', 1),
  'memory.documents.get': read('memory.read', 2),
  'memory.documents.write': write('memory.write', 2),
  'memory.documents.delete': write('memory.write', 2),
  'memory.search': read('memory.read', 2),
  'memory.getFragment': read('memory.read', 2),
  'memory.history.search': read('memory.read', 2),
  'memory.history.get': read('memory.read', 2),
  'memory.explain': read('memory.read', 2),
  'memory.getRecallAudit': read('memory.read', 2),
  'memory.curations.create': write('memory.write', 2),
  'memory.curations.list': read('memory.read', 2),
  'memory.curations.preview': read('memory.read', 2),
  'memory.curations.apply': write('memory.write', 3),
  'memory.curations.cancel': write('memory.write', 3),
  'memory.curations.discard': write('memory.write', 3),
  'memory.curations.rebaseline': write('memory.write', 1),
  'channels.accounts.list': read('channels.read', 0),
  'channels.wecom.getConfiguration': read('channels.read', 0),
  'channels.wecom.updateConfiguration': write('channels.write', 1),
  'channels.wecom.setCredential': write('channels.credentials.write', 2),
  'jobs.list': read('agents.read', 1),
  'jobs.get': read('agents.read', 1),
  'jobs.findAgentDeletion': read('agents.read', 2),
  'jobs.retry': { ...write('agents.write', 1), timeoutMs: 900_000 },
  'jobs.cancel': write('agents.write', 1),
  'telemetry.listRunTraces': read('telemetry.read', 2),
  'telemetry.getRunTrace': read('telemetry.read', 3),
  'telemetry.listRunSpanEvents': read('telemetry.read', 4),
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
