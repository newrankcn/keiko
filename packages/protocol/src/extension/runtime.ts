import type { JsonObject, JsonSchema, JsonValue } from './common.js'
import type { ToolEffect } from '../domain/tool.js'
import type { ExtensionToolCallContext } from './lifecycle.js'
import type { ExtensionPackage, ExtensionCommandDeclaration, ExtensionToolDeclaration } from './manifest.js'

/** 由宿主按扩展身份和静态声明派生的工具描述，不包含执行函数。 */
export interface HostToolDescriptor {
  readonly extensionId: string
  readonly toolId: string
  /** 宿主内唯一稳定工具名（ext/<encodedExtensionId>/<toolId>）。 */
  readonly name: string
  readonly version: string
  readonly description: string
  readonly effect: ToolEffect
  readonly parameters: JsonSchema
}

/** 浏览器文档的 ESM 缓存预算；Host 侧通过重启扩展子进程彻底回收。 */
export const EXTENSION_MODULE_LIMIT = 64
export const EXTENSION_TRUST_NOTICE = '扩展作为受信代码运行；授权与子进程隔离不构成安全沙箱。客户端扩展可接触当前页面可达的 Gateway 凭据并使用其 API 权限。'

/** 扩展模型工具的统一内部前缀；与历史退役的 `extension/` 前缀严格分离。 */
export const EXTENSION_TOOL_PREFIX = 'ext/'

/** 将扩展包名与局部工具 ID 编码为唯一内部稳定工具名。 */
export function formatExtensionToolName(extensionId: string, toolId: string): string {
  return `${EXTENSION_TOOL_PREFIX}${encodeURIComponent(extensionId)}/${toolId}`
}

/** 待触发目录和激活上报使用同一种投影；工具不能自行指定提供者、版本或内部名。 */
export function describeExtensionTool(extension: { name: string; version: string }, tool: ExtensionToolDeclaration): HostToolDescriptor {
  return {
    extensionId: extension.name, toolId: tool.id, name: formatExtensionToolName(extension.name, tool.id),
    version: extension.version, description: tool.description, effect: tool.effect, parameters: structuredClone(tool.parameters),
  }
}

/** 解析新版受管扩展工具名；非 `ext/` 工具返回 undefined。 */
export function parseExtensionToolName(name: string): { extensionId: string; toolId: string } | undefined {
  if (!name.startsWith(EXTENSION_TOOL_PREFIX)) return undefined
  const rest = name.slice(EXTENSION_TOOL_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1 || rest.includes('/', slash + 1)) return undefined
  try {
    return { extensionId: decodeURIComponent(rest.slice(0, slash)), toolId: rest.slice(slash + 1) }
  } catch {
    return undefined
  }
}

/** 单一运行域（host 或 client）的细粒度启用开关。 */
export interface ExtensionDomainSetting {
  enabled?: boolean
}

/** 配置选择已安装的精确版本；安装只登记产物，Host 侧经宿主应用生效，Client 侧由客户端热重组。 */
export interface ExtensionSetting {
  version: string
  enabled?: boolean
  host?: ExtensionDomainSetting
  client?: ExtensionDomainSetting & {
    /** 保存启用设置时固定已确认的产物，安装同版本新摘要不会直接替换活动客户端。 */
    artifactDigest?: string
  }
  configVersion?: number
  config?: Record<string, JsonValue>
  /** 宿主保存只写输入时生成的不透明修订；不含正文，用于并发校验及标记待应用。 */
  configurationRevision?: string
}

/** 计算扩展在 Host 域是否目标启用；顶层 enabled 为 false 时强制关闭两端。 */
export function isHostExtensionEnabled(setting: ExtensionSetting | undefined): boolean {
  if (!setting) return false
  if (setting.enabled === false) return false
  if (setting.host?.enabled !== undefined) return setting.host.enabled
  return Boolean(setting.enabled)
}

/** 计算扩展在 Client 域是否目标启用；顶层 enabled 为 false 时强制关闭两端。 */
export function isClientExtensionEnabled(setting: ExtensionSetting | undefined): boolean {
  if (!setting) return false
  if (setting.enabled === false) return false
  if (setting.client?.enabled !== undefined) return setting.client.enabled
  return Boolean(setting.enabled)
}

/** 内部函数式释放句柄；与作者 subscriptions 接受的 Disposable 对象区分。 */
export type ExtensionDisposer = () => void | Promise<void>

/** 单次激活的只读配置快照，不包含只写配置输入。 */
export interface ExtensionConfiguration { readonly schemaVersion: number | null; readonly values: Readonly<Record<string, JsonValue>> }

/** invoke 的两类载荷；工具身份与业务输入分开，实例身份在 IPC scope 中单独校验。 */
export type ExtensionHostInvocation =
  | { kind: 'commands'; localId: string; callId: string; input: JsonValue; clientId: string }
  | ({ kind: 'tools'; localId: string; input: JsonObject } & Omit<ExtensionToolCallContext, 'signal'>)

/** 可传入宿主的纯数据候选；路径由 Gateway 核验，不携带数据库、函数或认证材料。 */
export interface ExtensionHostCandidate {
  package: ExtensionPackage
  /** 已核验的扩展包根目录，不通过入口字符串推导。 */
  extensionDirectory: string
  dataDirectory: string
  entryPath?: string
  artifact: ExtensionArtifact
  configuration: ExtensionConfiguration
  configFingerprint: string
  approvedPermissions: readonly import('./common.js').ExtensionPermission[]
}

/** 父进程候选的控制回调留在 Gateway，不序列化到宿主。 */
export interface ExtensionCandidate extends ExtensionHostCandidate {
  assertArtifact(): void
  /** 记录或确认通过 ctx.api 执行的受管业务写入。 */
  clientWrite?(callId: string, confirmed: boolean): void
}

/** 调用绑定活动实例；callId 固定单次提交，未知写入不得换 ID 自动重放。 */
export interface ExtensionClientCallRequest { expectedActivationId: string; callId: string; input: JsonValue }

/** 只交付当前调用已核验的结果，不把接收受理解释为业务成功。 */
export interface ExtensionClientCallResponse { callId: string; output: JsonValue }

/** 已安装产物的内容身份，与软件版本及激活身份分别核验。 */
export interface ExtensionArtifact { kind: 'installed'; digest: string }

/** Run 持有的不可变 Host 工具版本、产物和激活身份。 */
export interface ExtensionToolSnapshot extends HostToolDescriptor {
  readonly digest: string
  readonly activationId: string
  readonly generation: number
}

/** 由 TaskRuntime 在接管执行时登记的归属，不随模型输入传入。 */
export type ExtensionToolOwner = Pick<ExtensionToolCallContext, 'agentId' | 'sessionId' | 'runId'>

/** 发现、占用、激活与分发分开；只有最后一步可进入工具回调。 */
export interface ExtensionToolPort {
  /** 枚举已应用的可用 Host 声明，不启动按需实例。 */
  prepareTools(signal: AbortSignal): Promise<readonly ExtensionToolSnapshot[]>
  /** 登记本次执行的可见集合；返回的释放函数只在执行器物理退出时调用。 */
  holdTools(tools: readonly ExtensionToolSnapshot[], owner: ExtensionToolOwner): () => void
  /** 通过参数检查后、审批前固定该扩展的代际，同一 Run 重复取得不增加占用。 */
  retainTool(tool: ExtensionToolSnapshot, runId: string): void
  /** 获准后等待同代激活，返回时尚未分发，调用方仍须复核权限。 */
  activateTool(tool: ExtensionToolSnapshot, runId: string, signal: AbortSignal): Promise<void>
  /** 仅在工具意图已持久化后调用，响应不明的写入不得自动重放。 */
  invokeTool(tool: ExtensionToolSnapshot, input: JsonObject, call: {
    runId: string; toolCallId: string; deadline: number; signal: AbortSignal
  }): Promise<JsonValue>
}

/** 扩展模型工具的持久化来源事实，用于审批核验、审计与安全恢复。 */
export interface ExtensionToolProvider {
  kind: 'extension'
  extensionId: string
  toolId: string
  effect: ToolEffect
}

/** 扩展实际生命周期状态，独立于配置中的启停目标。 */
export type ExtensionStatus = 'disabled' | 'registered' | 'activating' | 'active' | 'failed' | 'blocked' | 'draining'

/** 稳定错误码与脱敏说明，不包含异常栈、凭据或业务正文。 */
export interface ExtensionDiagnostic { code: string; message: string }

/** 固定产物与激活的公开资源；只允许安装时核验的 Client 可达文件。 */
export interface ExtensionClientModuleResource {
  access: 'public-static-v1'
  extensionId: string
  activationId: string
  generation: number
  artifact: ExtensionArtifact
  resourceBasePath: string
  entryPath: string
  publicFiles: readonly string[]
}

/** 管理目录区分期望内容和各域激活快照；每版本只返回最新安装摘要，卸载后不再返回。 */
export interface ExtensionView {
  extensionId: string
  /** 最近一次成功安装的版本；未安装产物时为 null，与运行版本独立。 */
  version: string | null
  settings?: ExtensionSetting
  activeSettings?: ExtensionSetting
  package?: ExtensionPackage
  status: ExtensionStatus
  diagnostic?: ExtensionDiagnostic
  /** Host 域独立运行状态与诊断。 */
  hostStatus: ExtensionStatus
  hostDiagnostic?: ExtensionDiagnostic
  /** Client 域独立目录发布状态与诊断（不依赖 Host 进程是否运行）。 */
  clientStatus: 'disabled' | 'active' | 'blocked'
  clientDiagnostic?: ExtensionDiagnostic
  /** 已应用 Host 候选的工具目录，活动状态由 hostStatus 标明。 */
  hostTools?: readonly HostToolDescriptor[]
  activationId?: string
  generation?: number
  installed: readonly { version: string; digest: string; packageName: string; package: ExtensionPackage }[]
  /** 期望配置或安装内容尚未生效，需要重启扩展。 */
  pendingChanges: boolean
}

/** 同一配置修订下的扩展管理目录；安装与运行状态分别展示。 */
export interface ExtensionListResponse {
  settingsRevision: string
  extensions: ExtensionView[]
  trustNotice: string
}

/** Client 装配独立交付允许的包字段、普通配置、公开资源及关联 Host 可用性。 */
export interface ExtensionClientCatalogEntry {
  package: ExtensionPackage
  configuration: ExtensionConfiguration
  resource: ExtensionClientModuleResource
  /** 同一扩展的 Host 域是否处于 active；纯 Client 插件为 false 且不受阻断。 */
  hostActive: boolean
  /** 同摘要 Host 已受管时交付代际身份，待触发时也可用于命令和 RPC 调用。 */
  hostActivationId?: string
}

/** 客户端按构建与协议修订核对目录，不借用公开 API 包版本代表宿主版本。 */
export interface ExtensionClientCatalog {
  keikoVersion: string
  viewProtocolVersion: 'extension-client/3'
  settingsRevision: string
  extensions: ExtensionClientCatalogEntry[]
}

/** 预检固定候选，正式安装必须核对摘要；安装本身不激活扩展。 */
export type ExtensionInstallRequest = {
  extensionId?: string
  source: import('./installation.js').ExtensionSource
  /** 手动更新固定预检时的整份配置修订；冲突时不登记候选内容。 */
  expectedRevision?: string
} & ({ dryRun: true; expectedDigest?: string } | { dryRun?: false; expectedDigest: string })

/** 预检固定候选摘要；正式安装仅登记内容，不自动启用或切换实例。 */
export interface ExtensionInstallPreview {
  extensionId: string
  candidate: { packageName: string; digest: string; package: ExtensionPackage }
  installed: boolean
  installation: import('./installation.js').ExtensionInstallation
}

/** 一次保存普通目标与可选只写输入，不激活扩展；Host 变更须重启扩展生效。 */
export interface ExtensionSettingsPatch {
  expectedRevision: string
  settings: ExtensionSetting
  /** 一次性只写输入；留空省略表示保留原值，不写入 settings、日志、快照或响应。 */
  inputs?: Record<string, JsonValue>
}

/** 保存后的生效提示；pendingChanges 表示需要重启扩展使 Host 变更生效。 */
export interface ExtensionSettingsPatchResponse { settingsRevision: string; pendingChanges: boolean }

/** 共享宿主操作阶段；只有 committed 表示本次目标已处理完毕。 */
export type ExtensionHostPhase = 'preflight' | 'draining' | 'stopping' | 'starting' | 'activating' | 'committed' | 'blocked' | 'failed'

/** 管理操作检查时的阻塞快照；只含定位标识，不包含调用参数、配置或业务正文。 */
export interface ExtensionHostBlocker {
  extensionId?: string
  reason: string
  kind?: 'tool_call' | 'pending_call'
  message?: string
  agentId?: string
  runId?: string
  callId?: string
  references?: number
}

/** 操作只保留当前 Gateway 最近一次结果；受理不代表目标已生效，不自动重试。 */
export interface ExtensionHostOperation {
  operationId: string
  kind: 'restart' | 'recover'
  /** 来源仅用于诊断；客户端标识不参与鉴权。 */
  source: 'web' | 'cli' | 'api' | 'automatic' | 'uninstall'
  startedAt: string
  finishedAt?: string
  targetFingerprint: string
  phase: ExtensionHostPhase
  /** 失败或阻塞发生前的执行阶段，终态不覆盖此诊断事实。 */
  failedPhase?: ExtensionHostPhase
  extensions: string[]
  results: { extensionId: string; status: ExtensionStatus; reason?: string }[]
  reason?: string
}

/** 修订和目标指纹必须同时匹配，安装同版本新摘要也会使旧请求失效。 */
export interface ExtensionHostRestartRequest { expectedRevision: string; expectedTargetFingerprint: string }

/** 202 受理响应，调用方仍须按 operationId 查询最终阶段。 */
export interface ExtensionHostOperationResponse { operation: ExtensionHostOperation }

/** 共享扩展宿主状态；手动重启始终按当前已保存配置重建，自动故障恢复使用最后接受快照。 */
export interface ExtensionHostStatus {
  state: 'idle' | 'starting' | 'running' | 'stopping' | 'recovering' | 'failed' | 'blocked'
  hostId?: string
  settingsRevision: string
  targetFingerprint: string
  pendingChanges: boolean
  recoveryCount: number
  /** 最近一次检查留下的阻塞记录，不代表当前仍被占用；查询状态不会重新执行管理检查。 */
  blockers: ExtensionHostBlocker[]
  operation?: ExtensionHostOperation
}

/** 内部 IPC 只在本次专用父子通道生效，身份不是调用方认证凭据。 */
export const EXTENSION_HOST_PROTOCOL = 7
export const EXTENSION_HOST_LIMITS = Object.freeze({ concurrency: 4, activationMs: 2000, roundMs: 10000,
  disposalMs: 5000, callMs: 30000, agentDeletionMs: 900000, handshakeMs: 5000, frameBytes: 2 * 1024 * 1024,
  queueFrames: 64, queueBytes: 8 * 1024 * 1024, requests: 64, heartbeatMs: 1000, unresponsiveMs: 5000,
  gatewayRequestBytes: 256 * 1024, gatewayResponseBytes: 32 * 1024 * 1024,
  gatewayResponseDepth: 128, responseChunkBytes: 512 * 1024, responseAssemblyBytes: 64 * 1024 * 1024 })

/** 专用通道绑定的一次激活身份，不作为公开 API 的认证凭据。 */
export interface ExtensionActivationIdentity { extensionId: string; activationId: string; generation: number }

/** Host 激活后上报的动态与静态贡献摘要。 */
export interface ExtensionHostActivationInventory {
  commands: ExtensionCommandDeclaration[]
  tools: HostToolDescriptor[]
}

/** 固定私有操作集合；拒绝未知方法和任意 HTTP 路径。 */
export type ExtensionHostMethod = 'hello' | 'extension.activate' | 'extension.dispose' | 'extension.configure' | 'invoke' | 'cancel' | 'host.shutdown' | 'ping' | 'extension.invoke'

/** 分发前核验身份与截止时间；观察上下文不参与业务授权。 */
export interface ExtensionHostRequest {
  protocol: typeof EXTENSION_HOST_PROTOCOL
  hostId: string
  requestId: string
  method: ExtensionHostMethod
  scope?: ExtensionActivationIdentity
  deadline?: number
  params: JsonValue
  observation?: import('../domain/trace.js').TelemetryCarrier
}

/** 保留结果与未知语义，跨进程传递稳定错误事实。 */
export interface ExtensionHostResponse {
  protocol: typeof EXTENSION_HOST_PROTOCOL
  hostId: string
  requestId: string
  event: 'response'
  ok: boolean
  value?: JsonValue
  code?: string
  message?: string
  status?: number
  responseCode?: number
  /** Gateway 脱敏错误附加信息，包含已登记的删除 Job。 */
  data?: JsonValue
  outcome?: import('./common.js').OperationOutcome
  operationId?: string
}

/** 大会话响应按有序字节块传送；单帧与发送队列仍遵守原限额，完整结果核验后才交付。 */
export interface ExtensionHostResponseChunk {
  protocol: typeof EXTENSION_HOST_PROTOCOL
  hostId: string
  requestId: string
  event: 'response.chunk'
  index: number
  count: number
  totalBytes: number
  sha256: string
  content: string
}

/** 私有大二进制请求分片；完整校验后才进入业务分发。 */
export interface ExtensionHostRequestChunk extends Omit<ExtensionHostResponseChunk, 'event'> { event: 'request.chunk' }

/** 有界脱敏诊断；父进程仍核验发送实例归属。 */
export interface ExtensionHostLog {
  protocol: typeof EXTENSION_HOST_PROTOCOL
  hostId: string
  event: 'log'
  scope: ExtensionActivationIdentity
  level: 'info' | 'warn' | 'error'
  message: string
  fields?: Record<string, JsonValue>
}

/** 低优先级结束观察，一帧有界；身份由专用通道与活动作用域复核。 */
export interface ExtensionHostTelemetry {
  protocol: typeof EXTENSION_HOST_PROTOCOL
  hostId: string
  event: 'telemetry'
  diagnostic?: { reasonCode: string; droppedSpans: number; droppedActiveSpans: number }
  spans: readonly import('../domain/trace.js').TelemetrySpan[]
}

/** 单一通道的封闭帧联合，接收端逐类校验并拒绝未知帧。 */
export type ExtensionHostMessage = ExtensionHostRequest | ExtensionHostRequestChunk | ExtensionHostResponse | ExtensionHostResponseChunk | ExtensionHostLog | ExtensionHostTelemetry

/** 卸载清理宿主默认目录；其他位置的自有存储由扩展与管理员处理。 */
export interface ExtensionRemoveRequest { expectedRevision: string }

/** 全局安装控制事实；删除意图收口后才允许同名重装。 */
export interface ExtensionRecord {
  extensionId: string
  /** 按安装顺序记录最后成功安装的版本，单独存列；首次安装提交前为 null。 */
  version: string | null
  approvedDigests: string[]
  /** 按安装先后排列，同版本最后一项为所选产物；旧摘要供仍活动的实例和资源读取。 */
  installed: { version: string; digest: string; packageName: string; package: ExtensionPackage; publicFiles: string[];
    installation: import('./installation.js').ExtensionInstallation }[]
  operation?: 'uninstall'
  /** 已分发且尚未确认的受管业务写入标识，供调用结果核对。 */
  unknownClientWrites?: string[]
}
