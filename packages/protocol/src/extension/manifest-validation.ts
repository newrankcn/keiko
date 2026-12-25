import semver from 'semver'
import { assertJsonValue, assertJsonSchema } from './json-validation.js'
import { EXTENSION_API_VERSION, isAcceptedExtensionPermission, KeikoError } from './common.js'
import { EXTENSION_CLIENT_VIEW_EVENTS, type ExtensionManifest, type ExtensionPackage, type ExtensionPackageExport } from './manifest.js'

/** 包身份只使用完整 npm 包名；本地贡献 ID 允许常见的 camelCase 和点号。 */
export function isExtensionName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value) && !['node_modules', 'favicon.ico'].includes(value)
}

export function isExtensionLocalId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(value)
}

/** 服务标识采用小写分段命名（如 document.preview），与宿主内部保留命名空间分离。 */
export function isExtensionServiceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(value) && value.length <= 128
}

/** 宿主与 API 统一按 SemVer 范围匹配，允许预发布版本参与比较；非法或超限输入返回 false。 */
export function satisfiesExtensionVersion(version: string, range: string): boolean {
  return Boolean(typeof version === 'string' && typeof range === 'string' && version.length <= 256 && range.length <= 512 && range.trim() &&
    semver.valid(version) && semver.validRange(range) && semver.satisfies(version, range, { includePrerelease: true }))
}

/** 仅选择明确的 Host（"."）或 Client（"./client"）入口，条件按 npm exports 声明顺序解析。 */
export function resolveExtensionEntry(pkg: ExtensionPackage, runtime: 'host' | 'client'): string | undefined {
  const subpath = runtime === 'host' ? '.' : './client'
  const conditions = new Set(runtime === 'host' ? ['node', 'import', 'default'] : ['browser', 'import', 'default'])
  const exports = pkg.exports
  const target = exports && typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith('.'))
    ? exports[subpath] : subpath === '.' ? exports : undefined
  const choose = (value: ExtensionPackageExport | undefined): string | null | undefined => {
    if (value === undefined || value === null) return value
    if (typeof value === 'string') {
      if (!value.startsWith('./') || /[\\%?#:\u0000-\u001f\u007f]/.test(value) ||
        value.slice(2).split('/').some((part) => !part || ['.', '..', 'node_modules'].includes(part))) invalid('入口必须指向包内规范文件')
      return value
    }
    if (Array.isArray(value)) {
      for (const item of value) { const result = choose(item); if (result) return result }
      return undefined
    }
    if (!plain(value) || Object.keys(value).some((key) => key.startsWith('.'))) invalid('条件导出无效')
    for (const [condition, item] of Object.entries(value)) if (conditions.has(condition)) {
      const result = choose(item)
      if (result !== undefined) return result
    }
    return undefined
  }
  return choose(target) ?? undefined
}

/** 只读校验标准包；传入宿主/API 版本时另核验兼容，存储读取只核对格式。 */
export function validateExtensionPackage(value: unknown, options: { keikoVersion?: string; apiVersion?: string } = {}): asserts value is ExtensionPackage {
  try { assertJsonValue(value, 1024 * 1024, 128) } catch { invalid('package.json 不是有界 JSON') }
  if (!plain(value) || !isExtensionName(value.name) || value.name === 'keiko' || typeof value.version !== 'string' || !semver.valid(value.version) ||
    value.type !== 'module' || !plain(value.engines) || typeof value.engines.keiko !== 'string' || value.exports === undefined) invalid('包身份、版本、引擎或 ESM exports 无效')
  const manifest = value.keiko
  fields(manifest, ['manifestVersion', 'api', 'permissions', 'activationEvents', 'services', 'contributes'])
  if (manifest.manifestVersion !== 1 || typeof manifest.api !== 'string' || !semver.validRange(manifest.api) || !semver.validRange(value.engines.keiko)) invalid('清单格式或 API 版本范围无效')
  const incompatible: string[] = []
  if (options.keikoVersion !== undefined && !satisfiesExtensionVersion(options.keikoVersion, value.engines.keiko)) incompatible.push(`Keiko 当前 ${options.keikoVersion}，要求 ${value.engines.keiko}`)
  const apiVersion = options.apiVersion ?? EXTENSION_API_VERSION
  if ((options.keikoVersion !== undefined || options.apiVersion !== undefined) && !satisfiesExtensionVersion(apiVersion, manifest.api)) incompatible.push(`Extension API 当前 ${apiVersion}，要求 ${manifest.api}`)
  if (incompatible.length) throw new KeikoError({ code: 'API_VERSION_UNSUPPORTED',
    message: `${value.name}@${value.version}：${incompatible.join('；')}（版本不兼容）`, outcome: 'not-dispatched' })
  const permissions = manifest.permissions ?? []
  if (!Array.isArray(permissions) || new Set(permissions).size !== permissions.length ||
    permissions.some((permission) => !isAcceptedExtensionPermission(permission))) invalid('权限名称无效或重复')
  const pkg = value as unknown as ExtensionPackage
  const host = resolveExtensionEntry(pkg, 'host'), client = resolveExtensionEntry(pkg, 'client')
  if (!host && !client) invalid('至少声明一个 Host（"."）或 Client（"./client"）入口')

  if (manifest.services !== undefined) {
    fields(manifest.services, ['host', 'client'])
    for (const domain of ['host', 'client'] as const) {
      const declaration = manifest.services[domain]
      if (declaration === undefined) continue
      if (domain === 'host' && !host || domain === 'client' && !client) invalid(`services.${domain} 需要声明对应的 ${domain} 入口`)
      fields(declaration, ['requires', 'provides'])
      if (declaration.requires !== undefined) {
        if (!plain(declaration.requires)) invalid('services.requires 须为对象')
        for (const [serviceId, requirement] of Object.entries(declaration.requires)) {
          if (!isExtensionServiceId(serviceId)) invalid(`服务 ID 无效：${serviceId}`)
          fields(requirement, ['version', 'optional'])
          if (typeof requirement.version !== 'string' || !semver.validRange(requirement.version)) invalid(`服务依赖版本范围无效：${serviceId}`)
          if (requirement.optional !== undefined && typeof requirement.optional !== 'boolean') invalid(`服务 optional 须为布尔值：${serviceId}`)
        }
      }
      if (declaration.provides !== undefined) {
        if (!plain(declaration.provides)) invalid('services.provides 须为对象')
        for (const [serviceId, provision] of Object.entries(declaration.provides)) {
          if (!isExtensionServiceId(serviceId)) invalid(`服务 ID 无效：${serviceId}`)
          fields(provision, ['version'])
          if (typeof provision.version !== 'string' || !semver.valid(provision.version)) invalid(`提供服务版本须为精确 SemVer：${serviceId}`)
        }
      }
    }
  }

  const contributes = manifest.contributes === undefined ? {} : manifest.contributes
  if (plain(contributes) && Object.hasOwn(contributes, 'views')) {
    invalid('请在 ./client 入口中通过 ui.registerView 注册视图')
  }
  fields(contributes, ['commands', 'tools', 'configuration'])
  const tools = contributes.tools
  if (tools !== undefined) {
    if (!host || !Array.isArray(tools) || tools.length > 256) invalid('工具需要 Host 入口，且每包最多 256 项')
    const ids = new Set<string>()
    for (const tool of tools) {
      fields(tool, ['id', 'description', 'effect', 'parameters'])
      if (!isExtensionLocalId(tool.id) || ids.has(tool.id)) invalid('工具 ID 无效或重复')
      if (!text(tool.description) || tool.description.length > 4096) invalid('工具描述为空或超长')
      if (tool.effect !== 'read' && tool.effect !== 'write' && tool.effect !== 'execute') invalid('工具副作用分类无效')
      schema(tool.parameters, true)
      if (declaresSecretBindings(tool.parameters)) invalid('工具参数 secretBindings 仅供 MCP 使用')
      ids.add(tool.id)
    }
    // 为激活上报的完整工具名、提供者和命令目录预留传输空间。
    try { assertJsonValue(tools, 512 * 1024) } catch { invalid('工具声明合计不能超过 512 KiB') }
  }
  const commands = contributes.commands
  if (commands !== undefined) {
    if (!Array.isArray(commands) || commands.length > 256) invalid('贡献清单必须为有界数组')
    const ids = new Set<string>()
    for (const entry of commands) {
      fields(entry, ['id', 'title'])
      if (!isExtensionLocalId(entry.id) || ids.has(entry.id)) invalid('贡献 ID 无效或重复')
      if (!host) invalid('命令需要 Host 入口')
      if (entry.title !== undefined && !text(entry.title)) invalid('命令标题无效')
      ids.add(entry.id)
    }
  }
  const configuration = contributes.configuration
  if (configuration !== undefined) {
    fields(configuration, ['schemaVersion', 'schema', 'inputSchema'])
    if (!Number.isSafeInteger(configuration.schemaVersion) || Number(configuration.schemaVersion) <= 0) invalid('配置版本必须为正整数')
    schema(configuration.schema, true)
    if (configuration.inputSchema !== undefined) {
      if (!host) invalid('只写配置需要 Host 入口')
      schema(configuration.inputSchema, true)
      const input = configuration.inputSchema as Record<string, unknown>
      if (!plain(input.properties) || !Object.keys(input.properties).length || input.additionalProperties !== false ||
          Object.keys(input).some((key) => !['type', 'properties', 'required', 'additionalProperties', 'title', 'description'].includes(key)) ||
          Object.values(input.properties).some((field) => !plain(field) || field.type !== 'string' ||
            Object.keys(field).some((key) => !['type', 'title', 'description', 'minLength', 'maxLength', 'pattern'].includes(key)))) invalid('只写配置仅支持无默认值的封闭字符串字段')
    }
  }
  if (manifest.activationEvents !== undefined) validateActivationEvents(manifest.activationEvents, pkg.keiko, host, client)
}

/** 核验事件所属域、去重和局部 ID。静态贡献由宿主自动提供同名事件。 */
function validateActivationEvents(value: unknown, manifest: ExtensionManifest, host?: string, client?: string): void {
  fields(value, ['host', 'client'])
  for (const domain of ['host', 'client'] as const) {
    const events = value[domain]
    if (events === undefined) continue
    if (!(domain === 'host' ? host : client) || !Array.isArray(events) || events.length > 769 || new Set(events).size !== events.length) {
      invalid(`activationEvents.${domain} 需要对应入口和无重复的事件数组`)
    }
    for (const event of events) {
      if (event === 'onStartupFinished') continue
      if (domain === 'client') {
        if (!(EXTENSION_CLIENT_VIEW_EVENTS as readonly unknown[]).includes(event)) invalid('Client 激活事件无效')
        continue
      }
      const [trigger, id] = typeof event === 'string' ? event.split(':', 2) : []
      if (trigger !== 'onCommand' || !isExtensionLocalId(id) || event !== `onCommand:${id}` || !manifest.contributes?.commands?.some((item) => item.id === id)) {
        invalid('Host 激活事件需要对应的静态贡献')
      }
    }
    const hasStaticContributions = domain === 'host' && Boolean(manifest.contributes?.commands?.length || manifest.contributes?.tools?.length)
    if (events.length === 0 && !hasStaticContributions && !Object.keys(manifest.services?.[domain]?.provides ?? {}).length) {
      invalid(`activationEvents.${domain} 为空时需要静态贡献或可提供的服务`)
    }
  }
}

/** 省略该域的事件时沿用启动激活。显式事件和静态贡献决定其他触发点。 */
export function activatesAtStartup(manifest: ExtensionManifest, domain: 'host' | 'client'): boolean {
  return manifest.activationEvents?.[domain]?.includes('onStartupFinished') ?? true
}

/** 仅检查参数根及作用于根的组合分支，嵌套业务对象的同名属性并非宿主保留位。 */
function declaresSecretBindings(value: unknown): boolean {
  if (!plain(value)) return false
  return (plain(value.properties) && Object.hasOwn(value.properties, 'secretBindings')) ||
    (Array.isArray(value.required) && value.required.includes('secretBindings')) ||
    ['oneOf', 'anyOf', 'allOf'].some((key) => Array.isArray(value[key]) && value[key].some(declaresSecretBindings)) ||
    declaresSecretBindings(value.not)
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)))
}
function fields(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  if (!plain(value) || Object.keys(value).some((key) => !names.includes(key))) invalid('清单包含未知字段或类型错误')
}
function schema(value: unknown, requireObject = false): void { try { assertJsonSchema(value, requireObject) } catch { invalid('贡献 Schema 无效') } }
function text(value: unknown): value is string { return typeof value === 'string' && Boolean(value.trim()) }
function invalid(message: string): never { throw new KeikoError({ code: 'EXTENSION_MANIFEST_INVALID', message, outcome: 'not-dispatched' }) }

/** 只交付宿主认可的包字段；不透传未知 npm 元数据或依赖来源中的认证信息。 */
export function extensionPackageFields(pkg: ExtensionPackage): ExtensionPackage {
  return { name: pkg.name, version: pkg.version, ...(pkg.description !== undefined ? { description: pkg.description } : {}),
    type: pkg.type, engines: { keiko: pkg.engines.keiko, ...(pkg.engines.node !== undefined ? { node: pkg.engines.node } : {}) },
    exports: pkg.exports, keiko: pkg.keiko }
}
