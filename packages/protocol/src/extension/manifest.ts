import type { ToolEffect } from '../domain/tool.js'
import type { ExtensionPermission, JsonSchema } from './common.js'

/** Host 工具的静态声明；副作用分类用于审计和恢复，不是免审批授权。 */
export interface ExtensionToolDeclaration {
  id: string
  description: string
  effect: ToolEffect
  parameters: JsonSchema
}

/** 扩展可在清单声明命令的局部标识与可选展示标题，并在 Host 激活时注册处理器。 */
export interface ExtensionCommandDeclaration {
  id: string
  title?: string
}

/** 普通配置和只写输入分离，只写输入仅交付 Host 侧 configure。 */
export interface ExtensionConfigurationDeclaration { schemaVersion: number; schema: JsonSchema; inputSchema?: JsonSchema }

/** 跨插件服务依赖声明，按稳定服务 ID 与 SemVer 范围匹配。 */
export interface ExtensionServiceRequirement {
  version: string
  optional?: boolean
}

/** 插件对外提供的跨插件服务版本声明。 */
export interface ExtensionServiceProvision {
  version: string
}

/** 单一运行域（host 或 client）内的 Cordis 服务依赖与提供声明。 */
export interface ExtensionDomainServicesDeclaration {
  requires?: Record<string, ExtensionServiceRequirement>
  provides?: Record<string, ExtensionServiceProvision>
}

/** 按运行域分离的跨插件服务声明，两端各自在独立 Cordis Context 内装配。 */
export interface ExtensionServicesDeclaration {
  host?: ExtensionDomainServicesDeclaration
  client?: ExtensionDomainServicesDeclaration
}

/** Client 由宿主首次挂载对应插槽时触发加载。 */
export const EXTENSION_CLIENT_VIEW_EVENTS = ['onView:settings.section', 'onView:sidebar.right.tab'] as const
export type ExtensionClientViewEvent = typeof EXTENSION_CLIENT_VIEW_EVENTS[number]

/** Host 的静态贡献可以触发同域按需激活。 */
export type ExtensionHostActivationEvent = 'onStartupFinished' | `onCommand:${string}`

/** 某域省略时使用启动激活，必需服务依赖可优先激活提供方。 */
export interface ExtensionActivationEvents {
  host?: ExtensionHostActivationEvent[]
  client?: Array<'onStartupFinished' | ExtensionClientViewEvent>
}

/** package.json.keiko 的完整开发契约。包身份与入口沿用标准 npm 字段（"." 为 Host，"./client" 为 Client）。 */
export interface ExtensionManifest {
  manifestVersion: 1
  api: string
  permissions?: ExtensionPermission[]
  activationEvents?: ExtensionActivationEvents
  services?: ExtensionServicesDeclaration
  contributes?: {
    commands?: ExtensionCommandDeclaration[]
    tools?: ExtensionToolDeclaration[]
    configuration?: ExtensionConfigurationDeclaration
  }
}

/** 条件导出按运行环境解析；exports 只选择执行入口，资源公开范围另按 Client 可达图核验。 */
export type ExtensionPackageExport = string | null | { [condition: string]: ExtensionPackageExport } | ExtensionPackageExport[]

/** 只描述宿主读取的 npm 字段，不禁止 package.json 中其他标准元数据。 */
export interface ExtensionPackage {
  name: string
  version: string
  description?: string
  type: 'module'
  engines: { keiko: string; node?: string }
  exports: ExtensionPackageExport
  keiko: ExtensionManifest
  dependencies?: Record<string, string>
}
