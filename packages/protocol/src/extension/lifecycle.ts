import type { Project } from '../domain/workspace.js'
import type { RunStatus, Session } from '../domain/session.js'
import type { AgentSummary, SessionCapabilities } from '../gateway/index.js'
import type { Disposable, ExtensionPermission, JsonObject, JsonValue, RequestOptions } from './common.js'
import type { ExtensionBusinessApi } from './business.js'
import type { ExtensionToolDeclaration } from './manifest.js'

/** 软件身份只用于归属和诊断，不能由调用方用作授权凭据。 */
export interface ExtensionDescriptor {
  readonly name: string
  readonly version: string
  readonly api: string
  readonly activationId: string
}

/** 有界诊断信息；不写入密钥、管理 Token 或未经处理的业务正文。 */
export interface ExtensionLogger {
  /** 写入有界诊断信息，禁止包含凭据正文。 */
  info(message: string, fields?: JsonObject): void
  /** 写入有界告警，禁止包含凭据正文。 */
  warn(message: string, fields?: JsonObject): void
  /** 写入有界错误诊断，禁止包含凭据正文。 */
  error(message: string, fields?: JsonObject): void
}

/** 仅访问本扩展的密钥；与普通配置分开保存，不提供枚举或跨扩展寻址。 */
export interface SecretStorage {
  /** 读取本扩展指定键的密钥；缺失时返回 undefined。 */
  get(key: string): Promise<string | undefined>
  /** 原子保存本扩展密钥；失败不会回显正文。 */
  store(key: string, value: string): Promise<void>
  /** 删除本扩展的指定密钥。 */
  delete(key: string): Promise<void>
}

/** 跨插件 Cordis 服务访问门面；不暴露底层 Cordis Context。 */
export interface ExtensionServiceRegistry {
  /** 读取已声明依赖的服务；可选依赖缺失时返回 undefined。 */
  get<T = unknown>(serviceId: string): T | undefined
  /** 读取必需依赖的服务；缺失时抛出受管错误。 */
  require<T = unknown>(serviceId: string): T
  /** 激活时发布清单声明的服务；该服务随本次激活退场。 */
  provide<T = unknown>(serviceId: string, service: T): void
}

/** 实例和调用身份由宿主绑定，作者只能响应取消，不能更换调用归属。 */
export interface ExtensionCallContext {
  readonly callId: string
  readonly signal: AbortSignal
}

/** 宿主注入的单次模型工具调用身份；不从工具参数推断，取消不代表回滚。 */
export interface ExtensionToolCallContext extends ExtensionCallContext {
  readonly agentId: string
  readonly sessionId: string
  readonly runId: string
  readonly toolCallId: string
}

/** 仅 id 和 execute 必填；显式重复的描述必须与包清单一致。 */
export interface ExtensionToolRegistration extends Partial<Omit<ExtensionToolDeclaration, 'id'>> {
  id: string
  /** 接收已校验的对象参数，返回有界纯 JSON；异常表示调用失败。 */
  execute(input: JsonObject, call: ExtensionToolCallContext): JsonValue | Promise<JsonValue>
}

/** 仅 Host 激活期间可绑定本包声明的模型工具，目录随实例退出而撤销。 */
export interface ExtensionToolApi {
  /** 同一工具须且只能绑定一次；返回可交给 subscriptions 的释放句柄。 */
  register(tool: ExtensionToolRegistration): Disposable
}

/** 用户或客户端触发的扩展处理器。 */
export type ExtensionHandler = (input: JsonValue, call: ExtensionCallContext) => JsonValue | Promise<JsonValue>

/** 动态注册命令时的可选元信息；若清单已静态声明同 ID 则沿用清单标题。 */
export interface ExtensionCallableOptions {
  readonly title?: string
}

/** 公共配置是单次激活的固定快照；资源取得后应立即登记清理。 */
export interface BaseExtensionContext {
  readonly extension: ExtensionDescriptor
  readonly configuration: Readonly<JsonObject>
  readonly signal: AbortSignal
  readonly logger: ExtensionLogger
  readonly subscriptions: Disposable[]
  readonly services: ExtensionServiceRegistry
  readonly permissions: {
    /** 查询本次激活已批准能力，不授予权限。 */
    has(permission: ExtensionPermission): boolean
  }
}

/** 平台无关的 UI 组件契约；宿主使用共享 React 运行时渲染，不让 Protocol 反向依赖 React。 */
export type ExtensionUiComponent<TProps> = (props: TProps) => unknown

/** 公开 UI 插槽标识（全单数命名，单值/多值由插槽表定义）。 */
export type ExtensionUiSlotId =
  | 'sidebar.left.project'
  | 'sidebar.left.project.action'
  | 'sidebar.right.tab'
  | 'settings.section'

/** 单栏列表置顶与手动顺序偏好（只读投影）。 */
export interface SidebarOrderPreferences {
  readonly pinnedIds: readonly string[]
  readonly orderedIds: readonly string[]
}

/** 侧栏设备显示偏好快照。 */
export interface SidebarPreferencesSnapshot {
  readonly projects: SidebarOrderPreferences
  readonly conversations: SidebarOrderPreferences
}

/** 左侧项目区 `sidebar.left.project` 的只读业务快照。 */
export interface SidebarProjectSnapshot {
  readonly projects: readonly Project[]
  readonly sessions: readonly Session[]
  readonly agents: readonly AgentSummary[]
  readonly currentSessionId: string | null
  readonly draftProjectId: string | null
  readonly searchQuery: string
  readonly capabilities: Readonly<Record<string, SessionCapabilities>>
  readonly runStatuses: Readonly<Record<string, RunStatus | null>>
  readonly preferences: SidebarPreferencesSnapshot
}

/** 左侧项目区可调用的宿主类型化操作；路由、表单与删除确认由宿主持有。 */
export interface SidebarProjectHostActions {
  selectSession(sessionId: string): void
  startNewSession(projectId?: string | null, agentId?: string): void
  openCreateProject(): void
  openEditProject(projectId: string): void
  openDeleteProject(projectId: string): void
  renameSession(sessionId: string, title: string | null): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  updateProjectPreferences(preferences: SidebarOrderPreferences): void
  updateConversationPreferences(preferences: SidebarOrderPreferences): void
}

/** 项目行菜单动作 `sidebar.left.project.action` 接收的只读上下文。 */
export interface SidebarProjectActionContext {
  readonly project: Project
  readonly sessions: readonly Session[]
}

/** 注册到 `sidebar.left.project.action` 且经宿主装配后的可执行项目动作。 */
export interface ResolvedSidebarProjectAction {
  readonly extensionId: string
  readonly contributionId: string
  readonly title: string
  /** 执行时沿用调用 getProjectActions 时的只读项目快照。 */
  run(): Promise<void>
}

/** 渲染 `sidebar.left.project` 视图组件接收的完整 Props。 */
export interface SidebarProjectViewProps {
  readonly snapshot: SidebarProjectSnapshot
  readonly actions: SidebarProjectHostActions
  /** 返回针对指定项目适用的全部已启用扩展动作，替代项目树可直接复用。 */
  getProjectActions(project: Project): readonly ResolvedSidebarProjectAction[]
}

/** 右侧多标签容器 `sidebar.right.tab` 渲染组件接收的标准 Props。 */
export interface SidebarRightTabProps {
  readonly sessionId: string | null
  readonly agentId: string | null
  readonly onClose: () => void
}

/** 设置页扩展区 `settings.section` 渲染组件接收的标准 Props。 */
export interface SettingsSectionProps {
  readonly extensionId: string
  readonly theme: 'light' | 'dark'
  readonly locale: string
}

/** 插槽 ID 唯一决定组件属性；单值项目区以外的视图按列表装配。 */
export interface ExtensionViewPropsBySlot {
  'sidebar.left.project': SidebarProjectViewProps
  'sidebar.right.tab': SidebarRightTabProps
  'settings.section': SettingsSectionProps
}

/** 贡献 ID 在插件内唯一，身份由宿主与真实包名绑定。 */
export type ExtensionViewRegistration = {
  [Slot in keyof ExtensionViewPropsBySlot]: {
    readonly slot: Slot
    readonly contractVersion: 1
    readonly id: string
    readonly title?: string
    readonly order?: number
    readonly component: ExtensionUiComponent<ExtensionViewPropsBySlot[Slot]>
  }
}[keyof ExtensionViewPropsBySlot]

/** 插件向动作插槽注册条目动作时的声明。 */
export interface ExtensionActionRegistration {
  readonly slot: 'sidebar.left.project.action'
  readonly contractVersion: 1
  /** 插件作者自定义的插件内局部唯一 ID。 */
  readonly id: string
  readonly title: string
  readonly order?: number
  readonly when?: (context: SidebarProjectActionContext) => boolean
  readonly handler: (context: SidebarProjectActionContext) => void | Promise<void>
}

/** Client 侧界面注册子能力（挂在 ClientExtensionContext.ui 上）。 */
export interface ExtensionUiApi {
  /** 注册一个插槽视图组件；返回释放句柄并在插件退场时自动注销。 */
  registerView(registration: ExtensionViewRegistration): Disposable
  /** 注册一个动作贡献；返回释放句柄并在插件退场时自动注销。 */
  registerAction(registration: ExtensionActionRegistration): Disposable
}

/** Host 侧运行上下文（独立 Extension Host 子进程，对应 exports["."]）。 */
export interface HostExtensionContext extends BaseExtensionContext {
  readonly runtime: 'host'
  readonly extensionDirectory: string
  readonly dataDirectory: string
  readonly secrets: SecretStorage
  readonly tools: ExtensionToolApi
  readonly commands: {
    register(localId: string, handler: ExtensionHandler, options?: ExtensionCallableOptions): Disposable
    execute(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>
  }
  readonly api: ExtensionBusinessApi
}

/** Client 侧运行上下文（浏览器及未来桌面客户端，对应 exports["./client"]）。 */
export interface ClientExtensionContext extends BaseExtensionContext {
  readonly runtime: 'client'
  readonly ui: ExtensionUiApi
  readonly commands: {
    /** 调用本扩展已激活的 Host 命令。 */
    execute(localId: string, input: JsonValue, options?: RequestOptions): Promise<JsonValue>
  }
}

export type ExtensionContext = HostExtensionContext | ClientExtensionContext

/** 配置入口独立于业务激活，仅在 Host 侧执行，不得提交 Run 或建立长期业务连接。 */
export interface ExtensionConfigurationContext {
  readonly extension: ExtensionDescriptor
  readonly dataDirectory: string
  readonly secrets: SecretStorage
  readonly signal: AbortSignal
  readonly logger: ExtensionLogger
  readonly subscriptions: Disposable[]
}

/** Host 或 Client 模块从 activate 获得单次激活的运行能力。 */
export interface ExtensionModule<TContext extends ExtensionContext = ExtensionContext> {
  activate(context: TContext): void | Promise<void>
  /** 成功激活的实例退场时调用，此时信号已取消，宿主随后逆序释放 subscriptions。 */
  deactivate?(): void | Promise<void>
  /** 可选的 Host 只写配置入口，使用独立的管理作用域。 */
  configure?(input: Readonly<JsonObject>, context: ExtensionConfigurationContext): void | Promise<void>
}
