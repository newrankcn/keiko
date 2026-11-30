import { EXTENSION_PERMISSIONS } from './common.js'
import { formatExtensionToolName, parseExtensionToolName } from './runtime.js'
import type { ExtensionToolSelection } from '../domain/agent.js'
import type { JsonValue, JsonSchema } from './common.js'
import type { ExtensionManifest, ExtensionPackage } from './manifest.js'
import type { ExtensionSource } from './installation.js'
import type { ExtensionRecord, ExtensionSetting } from './runtime.js'
import { isExtensionLocalId, isExtensionName, validateExtensionPackage } from './manifest-validation.js'
import { assertJsonValue, getExtensionValueError } from './json-validation.js'

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?$/

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }) }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}
function fields(value: unknown, allowed: string[], code: string): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key))) fail(code, '对象包含未知字段或类型错误')
}
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }

/** 请求与安装记录共用来源校验；直链仅接受无内嵌账号密码的 HTTP(S) URL，失败以指定 code 抛错。 */
export function validateExtensionSource(value: unknown, code = 'EXTENSION_SOURCE_UNSUPPORTED'): asserts value is ExtensionSource {
  if (!object(value) || typeof value.kind !== 'string' || !['registry', 'local', 'url'].includes(value.kind)) fail(code, '安装来源须为 registry 包、本地目录、.tgz 归档或 HTTP(S) 直链')
  const field = value.kind === 'registry' ? 'spec' : value.kind === 'local' ? 'path' : 'url'
  fields(value, ['kind', field], code)
  const source = value[field]
  if (!text(source)) fail(code, '安装来源不能为空')
  if (value.kind === 'url') {
    let url: URL
    try { url = new URL(source) } catch { fail(code, '归档下载地址必须是有效的 HTTP(S) URL') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail(code, '归档下载地址仅支持 HTTP(S)，且不能内嵌账号密码')
  }
}

/** 扩展及局部贡献只使用有限 ASCII 标识，宿主保留 keiko。 */
export function isExtensionId(value: unknown): value is string { return isExtensionName(value) && value !== 'keiko' }

/** 包版本必须是精确 SemVer，拒绝前导零、不完整版本和范围。 */
export function isExtensionVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false
  const match = VERSION.exec(value)
  return Boolean(match && !match[4]?.split('.').some((part) => /^0\d+$/.test(part)))
}

/** 仅填 properties/items 显式默认值，不创建祖先或选择组合分支；不兼容时抛出版本或字段规则原因。 */
export function normalizeExtensionConfig(manifest: ExtensionManifest, config: Record<string, JsonValue> = {}, configVersion?: number): Readonly<Record<string, JsonValue>> {
  assertJsonValue(config)
  if (!object(config)) fail('EXTENSION_CONFIG_INCOMPATIBLE', 'config 必须是对象')
  const declaration = manifest.contributes?.configuration
  if (declaration && configVersion !== declaration.schemaVersion) {
    fail('EXTENSION_CONFIG_INCOMPATIBLE', `configVersion ${configVersion === undefined ? '未设置' : configVersion} 与目标 Schema 版本 ${declaration.schemaVersion} 不匹配`)
  }
  if (!declaration && (configVersion !== undefined || Object.keys(config).length > 0)) {
    fail('EXTENSION_CONFIG_INCOMPATIBLE', '目标扩展未声明 configuration，须移除 configVersion 并将 config 置为空对象')
  }
  const result = JSON.parse(JSON.stringify(config)) as Record<string, JsonValue>
  const defaults = (schema: JsonSchema, value: JsonValue): void => {
    if (object(value)) {
      for (const [key, child] of Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>)) {
        if (!Object.hasOwn(value, key) && Object.hasOwn(child, 'default')) Object.defineProperty(value, key, { value: JSON.parse(JSON.stringify(child.default)), writable: true, enumerable: true, configurable: true })
        if (Object.hasOwn(value, key)) defaults(child, value[key] as JsonValue)
      }
    } else if (Array.isArray(value) && schema.items) value.forEach((item) => defaults(schema.items as JsonSchema, item))
  }
  if (declaration) {
    defaults(declaration.schema, result)
    assertJsonValue(result)
    const reason = getExtensionValueError(declaration.schema, result)
    if (reason !== undefined) fail('EXTENSION_CONFIG_INCOMPATIBLE', `配置不满足 Schema：${reason}`)
  }
  const freeze = (v: JsonValue): void => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v) } }
  freeze(result)
  return result
}

function validPath(value: unknown): value is string {
  return typeof value === 'string' && /^(?:\.\/)?[a-zA-Z0-9_@.-]+(?:\/[a-zA-Z0-9_@.-]+)*$/.test(value) && !value.replace(/^\.\//, '').split('/').some((part) => part === '.' || part === '..')
}

/** 只接受当前安装控制事实；未知字段或操作值必须拒绝，不能解释为卸载意图。 */
export function validateExtensionRecord(value: unknown): asserts value is ExtensionRecord {
  const code = 'STORAGE_CONSISTENCY_ERROR'
  fields(value, ['extensionId', 'version', 'approvedDigests', 'installed', 'operation', 'unknownClientWrites'], code)
  const digest = (item: unknown): item is string => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)
  if (!isExtensionId(value.extensionId) || value.version !== null && !isExtensionVersion(value.version) ||
      value.operation !== undefined && value.operation !== 'uninstall' ||
      !Array.isArray(value.approvedDigests) || !value.approvedDigests.every(digest) ||
      !Array.isArray(value.installed) || value.unknownClientWrites !== undefined &&
        (!Array.isArray(value.unknownClientWrites) || !value.unknownClientWrites.every(text))) {
    fail(code, '扩展安装控制记录无效')
  }
  for (const item of value.installed as unknown[]) {
    fields(item, ['version', 'digest', 'packageName', 'package', 'publicFiles', 'installation'], code)
    if (!isExtensionVersion(item.version) || !digest(item.digest) || !text(item.packageName) ||
        !Array.isArray(item.publicFiles) || !item.publicFiles.every(validPath)) fail(code, '扩展安装产物记录无效')
    try { validateStoredPackage(item.package) }
    catch { fail(code, '扩展安装包不符合当前契约') }
    fields(item.installation, ['source', 'packageIntegrity', 'dependencies', 'approvedPermissions'], code)
    const installation = item.installation
    if (!text(installation.packageIntegrity) || !Array.isArray(installation.dependencies) || !Array.isArray(installation.approvedPermissions)) fail(code, '缺少依赖完整性或授权记录')
    validateExtensionSource(installation.source, code)
    for (const dependency of installation.dependencies) {
      fields(dependency, ['path', 'name', 'version', 'integrity', 'resolved'], code)
      if (!validPath(dependency.path) || !isExtensionName(dependency.name) || !isExtensionVersion(dependency.version) || !text(dependency.integrity) || !text(dependency.resolved)) fail(code, '依赖记录无效')
    }
    if (installation.approvedPermissions.some((permission) => !(EXTENSION_PERMISSIONS as readonly unknown[]).includes(permission))) fail(code, '授权记录无效')
    const pkg = item.package as ExtensionPackage
    if (pkg.name !== value.extensionId || pkg.name !== item.packageName || pkg.version !== item.version) fail(code, '扩展安装记录与包身份不一致')
  }
}

/** 历史安装清单可保留旧版 ./web 入口或静态 views 声明，避免已落盘记录无法读取；新安装与激活仍须通过现行契约。 */
function validateStoredPackage(value: unknown): asserts value is ExtensionPackage {
  if (!object(value)) { validateExtensionPackage(value); return }
  let normalized: Record<string, unknown> = value
  if (object(value.exports) && Object.hasOwn(value.exports, './web') && !Object.hasOwn(value.exports, './client')) {
    const { ['./web']: legacyWeb, ...restExports } = value.exports
    normalized = { ...normalized, exports: { ...restExports, './client': legacyWeb } }
  }
  if (object(normalized.keiko) && object(normalized.keiko.contributes) && Object.hasOwn(normalized.keiko.contributes, 'views')) {
    const { views: _legacyViews, ...contributes } = normalized.keiko.contributes
    normalized = { ...normalized, keiko: { ...normalized.keiko, contributes } }
  }
  validateExtensionPackage(normalized)
}

/** 仅接受已安装版本配置；支持整包启停与 host/client 分域启停。 */
export function validateExtensionSetting(value: unknown): asserts value is ExtensionSetting {
  const code = 'SETTINGS_INVALID'
  fields(value, ['enabled', 'host', 'client', 'configVersion', 'config', 'version', 'configurationRevision'], code)
  if (value.configurationRevision !== undefined && (typeof value.configurationRevision !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value.configurationRevision))) fail(code, '配置输入修订必须为 UUID')
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean' || value.configVersion !== undefined && (!Number.isSafeInteger(value.configVersion) || (value.configVersion as number) < 1)) fail(code, '扩展配置字段类型无效')
  for (const domain of ['host', 'client'] as const) {
    if (value[domain] !== undefined) {
      const setting = value[domain]
      fields(setting, domain === 'client' ? ['enabled', 'artifactDigest'] : ['enabled'], code)
      if (setting.artifactDigest !== undefined && (typeof setting.artifactDigest !== 'string' || !/^[a-f0-9]{64}$/.test(setting.artifactDigest))) fail(code, 'client.artifactDigest 必须为 SHA-256 摘要')
      if (setting.enabled !== undefined && typeof setting.enabled !== 'boolean') {
        fail(code, `extensions.<id>.${domain}.enabled 必须为布尔值`)
      }
    }
  }
  if (!isExtensionVersion(value.version)) fail(code, '必须选择已安装的精确 SemVer')
  if (value.config !== undefined) {
    if (!object(value.config)) fail(code, '扩展 config 须为对象')
    try { assertJsonValue(value.config) } catch { fail(code, '扩展 config 超出 JSON 边界') }
  }
}

/** 允许保留暂未激活的配置，拒绝含糊的别名、通配与非规范编码。 */
export function validateExtensionToolSelection(value: unknown, code = 'SETTINGS_INVALID'): asserts value is ExtensionToolSelection {
  if (!object(value) || Object.keys(value).length > 256) fail(code, 'extensionTools 必须为有界策略对象')
  for (const [name, policy] of Object.entries(value)) {
    const tool = parseExtensionToolName(name)
    if (!tool || !isExtensionId(tool.extensionId) || !isExtensionLocalId(tool.toolId) ||
      formatExtensionToolName(tool.extensionId, tool.toolId) !== name || !['allow', 'ask', 'deny'].includes(String(policy))) fail(code, 'extensionTools 包含无效的工具名或策略')
  }
}
