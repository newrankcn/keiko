import {
  isAgentExecutionMode,
  isPromptCacheKeyMode,
  isReasoningSummary,
  isThinkingLevel,
  isValidMaxOutputTokens,
  getModelThinkingLevels,
  validateAgentToolCapabilities,
  type AgentExecutionMode,
  type AgentToolCapabilities,
  type SandboxSettings,
  type ThinkingLevel,
} from '@keiko/protocol'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type {
  AgentDefinition,
  AgentLimits,
  ChannelBinding,
  DmScope,
  McpCatalogLimits,
  ModelCapability,
  ModelProviderApi,
  SystemTimeZone,
  SessionRoutingSettings,
  ResolvedSessionRoutingSettings,
} from '@keiko/protocol'
import {
  DEFAULT_SESSION_ROUTING_SETTINGS,
  isValidAgentId,
  normalizeAgentId,
  STORAGE_ERROR_CODES,
  KeikoStorageError,
} from '@keiko/protocol'
import { expandTilde } from './storage-path.js'
import { canonicalJsonValue, isExtensionId, validateExtensionSetting, type ExtensionSetting } from '@keiko/protocol/extension/host'
import type {
  BrowserSettings,
  ChannelBindingSetting,
  ChannelSettings,
  GatewayAccessSettings,
} from '@keiko/protocol/gateway'
import { parseGatewayAccessSettings } from '@keiko/protocol/gateway'

export type {
  ChannelBindingSetting,
  ChannelSettings,
  WecomChannelAccountSetting,
  WecomChannelSetting,
  WecomDmPolicy,
  WecomGroupPolicy,
  WecomGroupSetting,
  WecomReasoningDisplay,
} from '@keiko/protocol/gateway'

/** Gateway 诊断日志配置偏好。 */
export interface LoggingSettings {
  /** 日志最低记录级别；省略时为 info，修改后重启 Gateway 生效。 */
  level?: 'debug' | 'info' | 'warn' | 'error'
  maxHistoryDays?: number
  maxTotalSizeMb?: number
}

/** 模型供应商的非敏感宿主配置。 */
export interface ModelProviderSetting {
  id: string
  name: string
  api: ModelProviderApi
  baseUrl: string
  enabled: boolean
  models: ModelSetting[]
}

/** 可被 Agent `modelId` 引用的非敏感模型配置。 */
export interface ModelSetting {
  id: string
  name: string
  enabled: boolean
  capabilities: ModelCapability[]
  contextWindow?: number
  /** 单次响应最大输出 Token 上限；存量配置文件可省略，由服务按兼容默认值补齐。 */
  maxOutputTokens?: number
  /** 允许用户选择的思考等级；缺省或空列表关闭应用控制的思考。 */
  thinkingLevels?: ThinkingLevel[]
  /** Claude 原生 API 的自适应或预算模式。 */
  thinkingMode?: import('@keiko/protocol').ThinkingMode
  defaultThinkingLevel?: ThinkingLevel
  /** 仅 openai-responses 协议支持；省略时按关闭处理，请求不携带 reasoning.summary。 */
  reasoningSummary?: import('@keiko/protocol').ReasoningSummary
  /** 工具严格 Schema 校验开关；仅 google-generative-ai / openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  strictTools?: boolean
  /** 提示词缓存键发送策略；仅 openai-responses / openai-chat-completions 支持，省略时沿用 Pi 默认。 */
  promptCacheKeyMode?: import('@keiko/protocol').PromptCacheKeyMode
}

/**
 * Gateway 版本化非敏感设置。
 * 该配置属于宿主应用，不作为 Agent SDK 的领域契约。
 */
export interface KeikoSettings {
  version: 1
  /** Gateway 监听、规范对外地址、挂载路径和 Web 来源；重启生效。 */
  gateway?: GatewayAccessSettings
  /** 实例级托管浏览器；手工修改后重启生效。 */
  browser?: BrowserSettings
  /** 实例级本地沙盒配置；仅在 Linux 生效，手工修改后重启生效。 */
  sandbox?: SandboxSettings
  /** 全局扩展期望状态；安装事实由全局 SQLite 管理，正式扩展通过显式生命周期操作在线应用。 */
  extensions?: Record<string, ExtensionSetting>
  /** Agent 时间上下文和 Gateway 生成内容使用的时区；省略时跟随系统。 */
  timeZone?: SystemTimeZone
  defaultAgentId?: string
  /** 多 Agent 声明；缺失时装配默认 Agent，手工修改须重启，管理 API 可在线增删及更新。 */
  agents?: AgentDefinition[]
  defaultModelId?: string
  limits?: Partial<AgentLimits>
  modelProviders?: ModelProviderSetting[]
  /** MCP 发现与运行期 Catalog 校验的宿主硬上限。 */
  mcpCatalogLimits?: Partial<McpCatalogLimits>
  /** 系统观察配置；省略时本地采集开启、按首次落盘时间保留 7 天。 */
  telemetry?: import('@keiko/protocol').TelemetrySettings
  logging?: LoggingSettings
  /** 会话归并默认值；省略时仅在内存中使用内置 main。 */
  session?: SessionRoutingSettings
  channels?: ChannelSettings
  bindings?: ChannelBindingSetting[]
}

/**
 * Gateway 默认空应用设置
 */
export const DEFAULT_SETTINGS: KeikoSettings = {
  version: 1,
}
const KNOWN_SETTINGS_KEYS = new Set([
  'gateway',
  'browser',
  'sandbox',
  'extensions',
  'version',
  'timeZone',
  'defaultAgentId',
  'agents',
  'defaultModelId',
  'limits',
  'modelProviders',
  'mcpCatalogLimits',
  'logging',
  'telemetry',
  'session',
  'channels',
  'bindings',
])

const KNOWN_AGENT_KEYS = new Set<string>(
  ['id', 'name', 'modelId', 'workspace', 'limits', 'accessMode', 'executionMode', 'toolCapabilities'] satisfies (keyof AgentDefinition)[],
)

/** 仅启动读取使用。投影发生在默认值合并前；无效的容器不能变成空配置。 */
export function selectAgentFields<T extends Partial<AgentDefinition>>(agent: T): Pick<T, keyof T & keyof AgentDefinition> {
  if (!isPlainObject(agent)) throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Each agent must be an object')
  const keys = Object.keys(agent).filter((key): key is keyof AgentDefinition => KNOWN_AGENT_KEYS.has(key))
  return Object.fromEntries(keys.map((key) => [key, agent[key]])) as Pick<T, keyof T & keyof AgentDefinition>
}

/** 文件和嵌入式名单共用字段选择，嵌套的服务配置仍由原校验器严格检查。 */
export function selectAgentDefinitions(agents: AgentDefinition[]): AgentDefinition[] {
  if (!Array.isArray(agents)) throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'agents must be a non-empty array')
  return agents.map((agent) => selectAgentFields(agent))
}

/** 原始文档只供冲突检测及写回使用，不能交付给运行时或管理 API。 */
interface SettingsDocument {
  effective: KeikoSettings
  source?: { parsed: KeikoSettings & Record<string, unknown>; content: string }
}

/** 对普通 JSON 按内容比较；附加数据超出规范化预算时仍可用原文检测冲突。 */
function settingsDocumentRevision(source: SettingsDocument['source']): string {
  if (!source) return 'absent'
  try { return hashCanonicalRevision(source.parsed) }
  catch (cause) {
    const code = (cause as { code?: string } | null)?.code
    if (code !== 'EXTENSION_PAYLOAD_TOO_LARGE' && code !== 'EXTENSION_JSON_INVALID') throw cause
    return `sha256:${crypto.createHash('sha256').update(source.content).digest('hex')}`
  }
}

/** 仅合回原文件的扩展字段，名单按新值重建，不能通过位置继承或复活已删除项。 */
function preserveAdditionalFields(next: KeikoSettings, source?: KeikoSettings): KeikoSettings {
  validateSettingsSchema(next)
  if (!source) return next
  const extras = (value: object, known: ReadonlySet<string>) => Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)))
  const root = extras(source, KNOWN_SETTINGS_KEYS)
  delete root.uiComposition // 专门废弃的旧字段仍沿用原写回规则。
  const previous = new Map(source.agents?.map((agent) => [normalizeAgentId(agent.id), extras(agent, KNOWN_AGENT_KEYS)]))
  const result = { ...root, ...next }
  if (next.agents) result.agents = next.agents.map((agent) => ({ ...previous.get(normalizeAgentId(agent.id)), ...agent }))
  return result
}

const KNOWN_LIMIT_KEYS = new Set([
  'toolTimeoutMs',
  'modelTimeoutMs',
  'modelIdleTimeoutMs',
  'maxModelTurns',
  'maxTotalTokens',
  'maxToolExecutions',
  'approvalTimeoutMs',
  'maxToolOutputBytes',
])

const KNOWN_MCP_CATALOG_LIMIT_KEYS = new Set([
  'maxMessageBytes',
  'maxPages',
  'maxTools',
  'maxCatalogBytes',
  'maxToolSchemaBytes',
  'maxToolDescriptionBytes',
  'maxSchemaDepth',
])

const KNOWN_NON_CREDENTIAL_KEYS = new Set([
  'mainKey',
  'maxOutputTokens',
  'maxTotalTokens',
])

const SENSITIVE_PATTERNS = [
  'key',
  'token',
  'secret',
  'password',
  'passwd',
  'auth',
  'bearer',
  'credential',
  'cert',
  'private',
]

/**
 * 递归拒绝凭据字段，仅允许已知配置路径中的非敏感引用。
 */
export function assertNoCredentials(obj: any, pathPrefix = ''): void {
  if (!obj || typeof obj !== 'object') return

  for (const key of Object.keys(obj)) {
    const fullPath = `${pathPrefix}${key}`
    // extensions 的动态键是已单独校验的完整包名，不是凭据字段；config 内仍递归拒绝敏感键。
    if (pathPrefix === 'extensions.') {
      assertNoCredentials(obj[key], `${fullPath}.`)
      continue
    }
    // gateway.auth 为认证策略配置对象（非凭据），仅放行 undefined 或普通对象并递归校验其子键。
    if (fullPath === 'gateway.auth' && (obj[key] === undefined || isPlainObject(obj[key]))) {
      if (obj[key] !== undefined) {
        assertNoCredentials(obj[key], `${fullPath}.`)
      }
      continue
    }
    // gateway.auth.allowGatewayTokenWebLogin 为布尔开关（非凭据），非布尔值仍走敏感词校验拦截。
    if (fullPath === 'gateway.auth.allowGatewayTokenWebLogin' && (obj[key] === undefined || typeof obj[key] === 'boolean')) {
      continue
    }
    // modelProviders[].models[].promptCacheKeyMode 为协议兼容枚举开关（非凭据），非法值或置于他处仍走敏感词校验拦截。
    if (
      /^modelProviders\.\d+\.models\.\d+\.promptCacheKeyMode$/.test(fullPath) &&
      (obj[key] === undefined || isPromptCacheKeyMode(obj[key]))
    ) {
      continue
    }
    // 已知非敏感字段（会话名称、Token 数量限额）不是凭据；若误传对象仍递归校验其子键。
    if (KNOWN_NON_CREDENTIAL_KEYS.has(key)) {
      if (typeof obj[key] === 'object' && obj[key] !== null) {
        assertNoCredentials(obj[key], `${fullPath}.`)
      }
      continue
    }
    // 扩展的路径或名称引用可入配置；正文、对象和相对路径不能绕过敏感键检查。
    if (/^extensions\..+\.config\.$/.test(pathPrefix) && typeof obj[key] === 'string' &&
        ((/(?:File|Path)$/.test(key) && path.isAbsolute(obj[key]) && !/[\u0000-\u001f\u007f]/.test(obj[key])) ||
         (/Name$/.test(key) && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(obj[key])))) {
      continue
    }
    const normalized = key.toLowerCase().replace(/[-_]/g, '')
    for (const pattern of SENSITIVE_PATTERNS) {
      if (normalized.includes(pattern)) {
        throw new KeikoStorageError(
          STORAGE_ERROR_CODES.SETTINGS_INVALID,
          `Forbidden credential key "${fullPath}" detected. Credentials must NOT be stored in keiko.json.`,
        )
      }
    }
    if (typeof obj[key] === 'object' && obj[key] !== null) {
      assertNoCredentials(obj[key], `${fullPath}.`)
    }
  }
}

/** 仅校验宿主配置形状；可执行文件及图形会话的可用性不阻塞 Gateway 启动。 */
function validateBrowserSettings(value: unknown): void {
  if (value === undefined) return
  const invalid = (message: string) => { throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, message) }
  if (!isPlainObject(value)) return invalid('browser must be an object')
  for (const key of Object.keys(value)) {
    if (!['enabled', 'executablePath', 'product', 'downloadSource', 'downloadBaseUrl', 'videoBackend', 'selkies'].includes(key)) {
      return invalid('Unknown field in browser settings')
    }
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return invalid('browser.enabled must be a boolean')
  if (value.videoBackend !== undefined && value.videoBackend !== 'selkies') {
    return invalid('browser.videoBackend must be "selkies"')
  }
  const media = value.selkies
  if (media !== undefined) {
    if (!isPlainObject(media) || Object.keys(media).some(key => key !== 'executablePath')) {
      return invalid('browser.selkies must contain only executablePath')
    }
    const binary = media.executablePath
    if (binary !== undefined && (typeof binary !== 'string' || !path.posix.isAbsolute(binary) || /[\u0000-\u001f\u007f]/.test(binary))) {
      return invalid('browser.selkies.executablePath must be an absolute Linux path without control characters')
    }
  }
  const executable = value.executablePath
  if (executable !== undefined && (typeof executable !== 'string' || !path.isAbsolute(executable) ||
      /[\u0000-\u001f\u007f]/.test(executable) || (process.platform === 'win32' && path.parse(executable).root.length === 1))) {
    return invalid('browser.executablePath must be an absolute host path without control characters')
  }
  if (value.product !== undefined && !['chrome', 'edge', 'chromium'].includes(value.product as string)) {
    return invalid('browser.product must be "chrome", "edge" or "chromium"')
  }
  if (value.downloadSource !== undefined && value.downloadSource !== 'china' && value.downloadSource !== 'global') {
    return invalid('browser.downloadSource must be "china" or "global"')
  }
  const baseUrl = value.downloadBaseUrl
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string' || !baseUrl || /[\u0000-\u001f\u007f\s]/.test(baseUrl)) {
      return invalid('browser.downloadBaseUrl must be an HTTPS URL without whitespace or control characters')
    }
    let parsed: URL
    try {
      parsed = new URL(baseUrl)
    } catch {
      return invalid('browser.downloadBaseUrl must be a valid HTTPS URL')
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return invalid('browser.downloadBaseUrl must be an HTTPS URL without credentials, query or fragment')
    }
    const authorityAndPath = baseUrl.slice('https://'.length)
    const slashIndex = authorityAndPath.indexOf('/')
    const rawPathname = slashIndex >= 0 ? authorityAndPath.slice(slashIndex) : ''
    const rawSegments = rawPathname.split('/')
    if (rawSegments.some(segment => segment === '.' || segment === '..') || /%2e/i.test(rawPathname) || baseUrl.includes('\\')) {
      return invalid('browser.downloadBaseUrl must not contain path traversal segments')
    }
  }
}

/**
 * 严格校验设置对象的数据类型与未知字段（规格 8.1 节、8.2 节）
 * maxModelTurns 必须为非负安全整数，0 表示不限轮数；其他限额沿用非负数约束。
 */
export function validateSettingsSchema(obj: any): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.SETTINGS_INVALID,
      'Settings root must be a JSON object',
    )
  }

  // 1. 优先校验严禁凭据（规格 8.1 节、9.1 节）
  assertNoCredentials(obj)

  // 2. 根级别未知字段校验
  for (const key of Object.keys(obj)) {
    if (!KNOWN_SETTINGS_KEYS.has(key)) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.SETTINGS_INVALID,
        `Unknown field in keiko.json: "${key}"`,
      )
    }
  }

  // 3. 版本字段必须为 1
  if (obj.version !== 1) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.SETTINGS_INVALID,
      `Unsupported settings version: ${obj.version}. Only version 1 is supported.`,
    )
  }

  try {
    parseGatewayAccessSettings(obj.gateway)
  } catch (error) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, (error as Error).message)
  }

  validateBrowserSettings(obj.browser)
  validateSandboxSettings(obj.sandbox)

  // 3. 基础字段类型校验
  if (obj.timeZone !== undefined && obj.timeZone !== 'UTC' && obj.timeZone !== 'system') {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.SETTINGS_INVALID,
      'timeZone must be either "UTC" or "system"',
    )
  }
  if (obj.defaultAgentId !== undefined && typeof obj.defaultAgentId !== 'string') {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'defaultAgentId must be a string')
  }
  if (obj.defaultAgentId !== undefined) {
    try {
      normalizeAgentId(obj.defaultAgentId)
    } catch {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'defaultAgentId is invalid')
    }
  }
  if (obj.defaultModelId !== undefined && typeof obj.defaultModelId !== 'string') {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'defaultModelId must be a string')
  }

  // Agent 声明只保存非敏感配置；稳定 id 不带路由前缀，重复声明和无效默认项拒绝加载。
  if (obj.agents !== undefined) {
    if (!Array.isArray(obj.agents) || obj.agents.length === 0) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'agents must be a non-empty array')
    }
    const ids = new Set<string>()
    for (const agent of obj.agents) {
      if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Each agent must be an object')
      }
      for (const key of Object.keys(agent)) {
        if (!KNOWN_AGENT_KEYS.has(key)) {
          throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Unknown agent field: "${key}"`)
        }
      }
      let normalizedId: string
      try {
        normalizedId = normalizeAgentId(agent.id)
      } catch {
        normalizedId = ''
      }
      if (!normalizedId || ids.has(normalizedId)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent id must be unique and contain only letters, digits, underscores or hyphens')
      }
      ids.add(normalizedId)
      if (agent.name !== undefined && (typeof agent.name !== 'string' || !agent.name.trim())) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent name must be a non-empty string')
      }
      if (agent.modelId !== undefined && (typeof agent.modelId !== 'string' || !agent.modelId.trim())) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent modelId must be a non-empty string')
      }
      if (
        agent.workspace !== undefined &&
        (typeof agent.workspace !== 'string' ||
          !path.isAbsolute(expandTilde(agent.workspace)) ||
          agent.workspace.includes('\0'))
      ) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent workspace must be an absolute path or start with ~/')
      }
      if (agent.accessMode !== undefined && agent.accessMode !== 'auto' && agent.accessMode !== 'full') {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent accessMode must be either "auto" or "full"')
      }
      if (agent.executionMode !== undefined && !isAgentExecutionMode(agent.executionMode)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Agent executionMode must be either "host" or "sandbox"')
      }
      if (agent.toolCapabilities !== undefined) {
        try {
          validateAgentToolCapabilities(agent.toolCapabilities)
        } catch (error) {
          throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, (error as Error).message)
        }
      }
      validateSettingsSchema({ version: 1, limits: agent.limits })
    }
    if (obj.defaultAgentId !== undefined && !ids.has(normalizeAgentId(obj.defaultAgentId))) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'defaultAgentId must identify a configured agent')
    }
  }

  // 4. limits 校验
  if (obj.limits !== undefined) {
    if (typeof obj.limits !== 'object' || obj.limits === null || Array.isArray(obj.limits)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'limits must be an object')
    }
    for (const key of Object.keys(obj.limits)) {
      if (!KNOWN_LIMIT_KEYS.has(key)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Unknown limit key: "${key}"`)
      }
      const val = obj.limits[key]
      if (key === 'modelIdleTimeoutMs' && (!Number.isSafeInteger(val) || val < 0 || val > 2_147_483_647)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Limit "modelIdleTimeoutMs" must be an integer between 0 and 2147483647')
      }
      if (key === 'maxModelTurns' && (!Number.isSafeInteger(val) || val < 0)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Limit "maxModelTurns" must be a non-negative safe integer')
      }
      if (key === 'toolTimeoutMs' && !Number.isFinite(val)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Limit "toolTimeoutMs" must be a finite non-negative number')
      }
      if (typeof val !== 'number' || isNaN(val) || val < 0) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Limit "${key}" must be a non-negative number`)
      }
    }
  }

  if (obj.mcpCatalogLimits !== undefined) {
    if (typeof obj.mcpCatalogLimits !== 'object' || obj.mcpCatalogLimits === null || Array.isArray(obj.mcpCatalogLimits)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'mcpCatalogLimits must be an object')
    }
    for (const [key, value] of Object.entries(obj.mcpCatalogLimits)) {
      if (!KNOWN_MCP_CATALOG_LIMIT_KEYS.has(key)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Unknown MCP Catalog limit: "${key}"`)
      }
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `MCP Catalog limit "${key}" must be a positive integer`)
      }
    }
  }

  // 5. 模型提供商只保存非敏感调用信息；模型 ID 在同一 Provider 内唯一。
  if (obj.modelProviders !== undefined) {
    validateModelProviders(obj.modelProviders)
  }

  if (obj.extensions !== undefined) {
    if (!isPlainObject(obj.extensions)) throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'extensions must be an object')
    for (const [id, setting] of Object.entries(obj.extensions)) {
      if (!isExtensionId(id)) throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Invalid extension id')
      validateExtensionSetting(setting)
    }
  }
  validateSessionRoutingSettings(obj.session)
  validateChannelConfiguration(obj.channels, obj.bindings)

  // 6. logging 校验
  if (obj.logging !== undefined) {
    if (typeof obj.logging !== 'object' || obj.logging === null || Array.isArray(obj.logging)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'logging must be an object')
    }
    if (obj.logging.level !== undefined && !['debug', 'info', 'warn', 'error'].includes(obj.logging.level)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Invalid logging level: "${obj.logging.level}"`)
    }
    if (obj.logging.maxHistoryDays !== undefined && (typeof obj.logging.maxHistoryDays !== 'number' || obj.logging.maxHistoryDays <= 0)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'logging.maxHistoryDays must be a positive number')
    }
    if (obj.logging.maxTotalSizeMb !== undefined && (typeof obj.logging.maxTotalSizeMb !== 'number' || obj.logging.maxTotalSizeMb <= 0)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'logging.maxTotalSizeMb must be a positive number')
    }
  }

  // 观察只接受已实现的本地开关与时间保留字段。
  if (obj.telemetry !== undefined) {
    const telemetry = obj.telemetry
    const invalid = () => { throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'telemetry.traces only supports enabled and positive safe-integer maxHistoryDays') }
    if (!isPlainObject(telemetry) || Object.keys(telemetry).some((key) => key !== 'traces')) invalid()
    if (telemetry.traces !== undefined) {
      const traces = telemetry.traces
      if (!isPlainObject(traces) || Object.keys(traces).some((key) => !['enabled', 'maxHistoryDays'].includes(key))) invalid()
      if (traces.enabled !== undefined && typeof traces.enabled !== 'boolean') invalid()
      if (traces.maxHistoryDays !== undefined && (!Number.isSafeInteger(traces.maxHistoryDays) || traces.maxHistoryDays <= 0)) invalid()
    }
  }

  // 7. 凭据敏感词校验
  assertNoCredentials(obj)
}

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
const WECOM_DEFAULT_ENDPOINT = 'wss://openws.work.weixin.qq.com/'

/** 规范企业微信传输地址；账号身份只使用渠道类型和 Bot ID。 */
export function normalizeWecomEndpoint(value?: string): string {
  if (value === undefined) return WECOM_DEFAULT_ENDPOINT
  if (typeof value !== 'string' || !value || value.trim() !== value) {
    throw channelConfigInvalid('WeCom endpoint must be a non-empty canonical string')
  }
  let endpoint: URL
  try {
    endpoint = new URL(value)
  } catch {
    throw channelConfigInvalid('WeCom endpoint must be a valid URL')
  }
  if (
    endpoint.protocol !== 'wss:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw channelConfigInvalid('WeCom endpoint must be a credential-free wss URL without query or fragment')
  }
  endpoint.pathname ||= '/'
  return endpoint.toString()
}

/** 严格校验 channels/accounts/bindings 的结构与全局无歧义约束。 */
function validateChannelConfiguration(channels: unknown, bindings: unknown): void {
  if (channels === undefined && bindings === undefined) return
  if (!isPlainObject(channels)) {
    throw channelConfigInvalid('channels must be an object')
  }
  for (const channelType of Object.keys(channels)) {
    if (channelType !== 'wecom') {
      throw channelConfigInvalid(`Unsupported channel type: ${channelType}`)
    }
  }

  const configuredAccounts = new Set<string>()
  const enabledAccounts = new Set<string>()
  const providerIdentities = new Set<string>()
  const wecom = channels.wecom
  if (wecom !== undefined) {
    if (!isPlainObject(wecom)) throw channelConfigInvalid('channels.wecom must be an object')
    assertKnownFields(wecom, ['enabled', 'accounts'], 'channels.wecom')
    assertOptionalBoolean(wecom.enabled, 'channels.wecom.enabled')
    if (!isPlainObject(wecom.accounts)) {
      throw channelConfigInvalid('channels.wecom.accounts must be an object')
    }
    for (const [accountId, account] of Object.entries(wecom.accounts)) {
      if (!ACCOUNT_ID_PATTERN.test(accountId)) {
        throw channelConfigInvalid(`Invalid channel accountId: ${accountId}`)
      }
      if (!isPlainObject(account)) {
        throw channelConfigInvalid(`Channel account ${accountId} must be an object`)
      }
      configuredAccounts.add(`wecom\u0000${accountId}`)
      if (account.enabled === true) enabledAccounts.add(`wecom\u0000${accountId}`)
      validateWecomAccount(accountId, account)
      if (typeof account.botId === 'string') {
        const identity = account.botId
        if (providerIdentities.has(identity)) {
          throw channelConfigInvalid('The same WeCom provider identity cannot belong to multiple accounts')
        }
        providerIdentities.add(identity)
      }
    }
  }

  const entries = bindings ?? []
  if (!Array.isArray(entries)) throw channelConfigInvalid('bindings must be an array')
  const bindingKeys = new Set<string>()
  for (const binding of entries) {
    if (!isPlainObject(binding)) throw channelConfigInvalid('Each channel binding must be an object')
    assertKnownFields(binding, ['agentId', 'match', 'session'], 'binding')
    if (!isValidAgentId(binding.agentId)) {
      throw channelConfigInvalid('Channel binding agentId is invalid')
    }
    if (!isPlainObject(binding.match)) throw channelConfigInvalid('Channel binding match must be an object')
    assertKnownFields(binding.match, ['channel', 'accountId', 'userIds', 'groupIds'], 'binding.match')
    if (binding.match.channel !== 'wecom') {
      throw channelConfigInvalid('Channel binding references an unsupported channel')
    }
    if (typeof binding.match.accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(binding.match.accountId)) {
      throw channelConfigInvalid('Channel binding accountId is invalid')
    }
    const accountKey = `${binding.match.channel}\u0000${binding.match.accountId}`
    if (!configuredAccounts.has(accountKey)) {
      throw channelConfigInvalid('Channel binding references an undeclared account')
    }

    const hasUserIds = Object.prototype.hasOwnProperty.call(binding.match, 'userIds')
    const hasGroupIds = Object.prototype.hasOwnProperty.call(binding.match, 'groupIds')
    if (hasUserIds && hasGroupIds) {
      throw channelConfigInvalid('Channel binding match cannot contain both userIds and groupIds')
    }
    validateBindingSession(binding.session, hasGroupIds)
    const kind = hasUserIds ? 'direct' : hasGroupIds ? 'group' : undefined
    if (kind) {
      const ids = validateChannelIdList(
        binding.match[kind === 'direct' ? 'userIds' : 'groupIds'],
        `binding.match.${kind === 'direct' ? 'userIds' : 'groupIds'}`,
      )
      for (const id of ids) {
        const peerBindingKey = `${accountKey}\u0000${kind}\u0000${id}`
        if (bindingKeys.has(peerBindingKey)) {
          throw channelConfigInvalid('Channel bindings contain a duplicate match condition')
        }
        bindingKeys.add(peerBindingKey)
      }
      continue
    }
    if (bindingKeys.has(accountKey)) {
      throw channelConfigInvalid('Channel bindings contain a duplicate match condition')
    }
    bindingKeys.add(accountKey)
  }
  for (const key of enabledAccounts) {
    if (!bindingKeys.has(key)) throw channelConfigInvalid('Enabled channel account requires a default Agent route')
  }
}

function validateChannelIdList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw channelConfigInvalid(`${label} must be a non-empty array`)
  }
  const ids = new Set<string>()
  for (const id of value) {
    assertStableChannelId(id, label)
    if (ids.has(id)) throw channelConfigInvalid(`${label} must contain unique identifiers`)
    ids.add(id)
  }
  return [...ids]
}

/**
 * 将配置层用户/群列表展开为运行时单 Peer Binding。
 * @param bindings 已通过结构与冲突校验的配置层绑定。
 * @returns 可直接交给 ChannelRouter 的单 Peer 绑定；未配置时返回 undefined。
 */
export function expandChannelBindings(bindings: unknown): ChannelBinding[] | undefined {
  if (bindings === undefined) return undefined
  const expanded: ChannelBinding[] = []
  const configured = bindings as ChannelBindingSetting[]
  for (const binding of configured) {
    const { userIds, groupIds } = binding.match
    const ids = userIds ?? groupIds
    if (!ids) {
      expanded.push({
        agentId: binding.agentId,
        match: { channel: binding.match.channel, accountId: binding.match.accountId },
        ...(binding.session?.dmScope
          ? { session: { dmScope: binding.session.dmScope } }
          : {}),
      })
      continue
    }
    for (const id of ids) {
      expanded.push({
        agentId: binding.agentId,
        match: {
          channel: binding.match.channel,
          accountId: binding.match.accountId,
          peer: { kind: userIds ? 'direct' : 'group', id },
        },
        ...(binding.session?.dmScope
          ? { session: { dmScope: binding.session.dmScope } }
          : {}),
      })
    }
  }
  return expanded
}

/** 将可选根配置解析为完整启动快照，不向配置文件补写默认字段；兼容忽略已废弃的 mainKey 与 per-peer。 */
export function resolveSessionRoutingSettings(
  settings?: SessionRoutingSettings,
): ResolvedSessionRoutingSettings {
  validateSessionRoutingSettings(settings)
  const rawScope = (settings as { dmScope?: string } | undefined)?.dmScope
  const dmScope: DmScope = rawScope === 'per-peer'
    ? 'per-channel-peer'
    : (rawScope as DmScope | undefined) ?? DEFAULT_SESSION_ROUTING_SETTINGS.dmScope
  return {
    dmScope,
    historyCleanup: {
      ...DEFAULT_SESSION_ROUTING_SETTINGS.historyCleanup,
      ...settings?.historyCleanup,
    },
  }
}

function validateSessionRoutingSettings(settings: unknown): void {
  if (settings === undefined) return
  if (!isPlainObject(settings)) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'session must be an object')
  }
  for (const key of Object.keys(settings)) {
    if (key !== 'mainKey' && key !== 'dmScope' && key !== 'historyCleanup') {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.SETTINGS_INVALID,
        `Unknown session field: "${key}"`,
      )
    }
  }
  if (
    settings.dmScope !== undefined &&
    settings.dmScope !== 'per-peer' &&
    !isDmScope(settings.dmScope)
  ) {
    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.SETTINGS_INVALID,
      'session.dmScope is invalid',
    )
  }
  if (settings.historyCleanup !== undefined) {
    const cleanup = settings.historyCleanup
    if (!isPlainObject(cleanup) ||
        Object.keys(cleanup).some((key) => key !== 'enabled' && key !== 'retentionDays') ||
        (cleanup.enabled !== undefined && typeof cleanup.enabled !== 'boolean') ||
        (cleanup.retentionDays !== undefined &&
          (!Number.isSafeInteger(cleanup.retentionDays) || (cleanup.retentionDays as number) <= 0))) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID,
        'session.historyCleanup requires boolean enabled and positive safe integer retentionDays')
    }
  }
}

function validateBindingSession(session: unknown, pureGroup: boolean): void {
  if (session === undefined) return
  if (!isPlainObject(session)) throw channelConfigInvalid('binding.session must be an object')
  assertKnownFields(session, ['dmScope'], 'binding.session')
  if (session.dmScope !== undefined && !isDmScope(session.dmScope)) {
    throw channelConfigInvalid('binding.session.dmScope is invalid')
  }
  if (pureGroup && session.dmScope !== undefined) {
    throw channelConfigInvalid('A group-only binding cannot configure session.dmScope')
  }
}

function isDmScope(value: unknown): value is DmScope {
  return value === 'main' ||
    value === 'per-channel-peer' || value === 'per-account-channel-peer'
}

function validateWecomAccount(accountId: string, account: Record<string, unknown>): void {
  if (accountId === 'shared') {
    throw channelConfigInvalid('WeCom accountId "shared" is reserved')
  }
  assertKnownFields(
    account,
    [
      'enabled', 'botId', 'endpoint', 'welcomeMessage', 'reasoningDisplay',
      'dmPolicy', 'allowFrom', 'groupPolicy', 'groupAllowFrom', 'groups',
    ],
    `channels.wecom.accounts.${accountId}`,
  )
  assertOptionalBoolean(account.enabled, `channels.wecom.accounts.${accountId}.enabled`)
  assertReasoningDisplay(
    account.reasoningDisplay,
    `channels.wecom.accounts.${accountId}.reasoningDisplay`,
  )
  if (account.botId !== undefined && !isValidWecomBotId(account.botId)) {
    throw channelConfigInvalid('WeCom botId must be a canonical identifier of at most 512 UTF-8 bytes, excluding * and ...')
  }
  if (account.endpoint !== undefined) normalizeWecomEndpoint(account.endpoint as string)
  if (account.welcomeMessage !== undefined) {
    if (
      typeof account.welcomeMessage !== 'string' ||
      !account.welcomeMessage ||
      account.welcomeMessage.trim() !== account.welcomeMessage ||
      Buffer.byteLength(account.welcomeMessage, 'utf8') > 1_000
    ) {
      throw channelConfigInvalid('WeCom welcomeMessage must be non-empty and at most 1000 UTF-8 bytes')
    }
  }
  assertAccessPolicy(account.dmPolicy, ['open', 'allowlist', 'disabled'], 'WeCom dmPolicy')
  assertAccessPolicy(
    account.groupPolicy,
    ['open', 'allowlist', 'disabled'],
    'WeCom groupPolicy',
  )
  validatePolicyAllowlist(account.dmPolicy, account.allowFrom, 'allowFrom')
  const allowedGroups = validatePolicyAllowlist(
    account.groupPolicy,
    account.groupAllowFrom,
    'groupAllowFrom',
  )
  if (account.groups === undefined) return
  if (!isPlainObject(account.groups)) {
    throw channelConfigInvalid('WeCom groups must be an object')
  }
  if ((account.groupPolicy ?? 'disabled') === 'disabled' && Object.keys(account.groups).length > 0) {
    throw channelConfigInvalid('WeCom groups require groupPolicy to be open or allowlist')
  }
  for (const [groupId, group] of Object.entries(account.groups)) {
    assertStableChannelId(groupId, 'WeCom groups group ID')
    if (!isPlainObject(group)) {
      throw channelConfigInvalid(`WeCom group ${groupId} must be an object`)
    }
    assertKnownFields(group, ['allowFrom', 'reasoningDisplay'], `groups.${groupId}`)
    assertReasoningDisplay(group.reasoningDisplay, `groups.${groupId}.reasoningDisplay`)
    if (group.allowFrom !== undefined) {
      validateChannelIdList(group.allowFrom, `groups.${groupId}.allowFrom`)
    }
    if (account.groupPolicy === 'allowlist' && !allowedGroups.has(groupId)) {
      throw channelConfigInvalid(`WeCom group ${groupId} is not listed in groupAllowFrom`)
    }
  }
}

function assertAccessPolicy(
  value: unknown,
  options: readonly string[],
  label: string,
): void {
  if (value !== undefined && !options.includes(value as string)) {
    throw channelConfigInvalid(`${label} must be one of ${options.join(', ')}`)
  }
}

function validatePolicyAllowlist(
  policy: unknown,
  value: unknown,
  label: string,
): Set<string> {
  if (policy !== 'allowlist') {
    if (value !== undefined) {
      throw channelConfigInvalid(`${label} is only valid when its policy is allowlist`)
    }
    return new Set()
  }
  return new Set(validateChannelIdList(value, label))
}

function assertReasoningDisplay(value: unknown, label: string): void {
  if (value !== undefined && value !== 'off' && value !== 'summary') {
    throw channelConfigInvalid(`${label} must be "off" or "summary"`)
  }
}

/** 配置与凭据文件共用企微身份规则，禁止将占位值固化为机器人身份。 */
export function isValidWecomBotId(value: unknown): value is string {
  return isStableChannelId(value) && value !== '...'
}

function isStableChannelId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value !== '*' && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value) && Buffer.byteLength(value, 'utf8') <= 512
}

function assertStableChannelId(value: unknown, label: string): asserts value is string {
  if (!isStableChannelId(value)) {
    throw channelConfigInvalid(`${label} must be a canonical identifier of at most 512 UTF-8 bytes`)
  }
}

function assertOptionalBoolean(value: unknown, label: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw channelConfigInvalid(`${label} must be a boolean`)
  }
}

function assertKnownFields(
  value: Record<string, unknown>,
  knownFields: readonly string[],
  label: string,
): void {
  const known = new Set(knownFields)
  for (const key of Object.keys(value)) {
    if (!known.has(key)) throw channelConfigInvalid(`Unknown ${label} field: "${key}"`)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function channelConfigInvalid(message: string): Error & { code: 'CHANNEL_CONFIG_INVALID' } {
  return Object.assign(new Error(message), { code: 'CHANNEL_CONFIG_INVALID' as const })
}

function validateModelProviders(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'modelProviders must be an array')
  }
  const providerIds = new Set<string>()
  for (const provider of value) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Each model provider must be an object')
    }
    for (const key of Object.keys(provider)) {
      if (!['id', 'name', 'api', 'baseUrl', 'enabled', 'models'].includes(key)) {
        throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Unknown model provider field: "${key}"`)
      }
    }
    if (
      typeof provider.id !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(provider.id) ||
      providerIds.has(provider.id)
    ) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model provider id must be unique and contain only letters, digits, underscores or hyphens')
    }
    providerIds.add(provider.id)
    if (typeof provider.name !== 'string' || !provider.name.trim()) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model provider name must be non-empty')
    }
    if (!['openai-responses', 'openai-chat-completions', 'anthropic-messages', 'google-generative-ai'].includes(provider.api)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model provider api is unsupported')
    }
    if (typeof provider.baseUrl !== 'string' || !isHttpUrl(provider.baseUrl)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model provider baseUrl must be an HTTP(S) URL')
    }
    if (typeof provider.enabled !== 'boolean' || !Array.isArray(provider.models)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model provider enabled/models is invalid')
    }

    const modelIds = new Set<string>()
    for (const model of provider.models) {
      validateModelSetting(model, modelIds, provider.api)
    }
  }
}

function validateModelSetting(model: any, modelIds: Set<string>, api: ModelProviderApi): void {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Each model must be an object')
  }
  for (const key of Object.keys(model)) {
    if (!['id', 'name', 'enabled', 'capabilities', 'contextWindow', 'maxOutputTokens', 'thinkingLevels', 'defaultThinkingLevel', 'thinkingMode', 'reasoningSummary', 'strictTools', 'promptCacheKeyMode'].includes(key)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, `Unknown model field: "${key}"`)
    }
  }
  if (
    typeof model.id !== 'string' ||
    !/^\S{1,200}$/.test(model.id) ||
    modelIds.has(model.id)
  ) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model id must be unique within its provider')
  }
  modelIds.add(model.id)
  if (typeof model.name !== 'string' || !model.name.trim()) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model name must be non-empty')
  }
  if (typeof model.enabled !== 'boolean') {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model enabled must be boolean')
  }
  if (
    !Array.isArray(model.capabilities) ||
    new Set(model.capabilities).size !== model.capabilities.length ||
    model.capabilities.some((item: unknown) => !['vision', 'reasoning', 'tools'].includes(String(item)))
  ) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model capabilities are invalid')
  }
  if (model.thinkingLevels !== undefined && (
    !Array.isArray(model.thinkingLevels) || model.thinkingLevels.length > 7 ||
    new Set(model.thinkingLevels).size !== model.thinkingLevels.length ||
    !model.thinkingLevels.every(isThinkingLevel)
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model thinkingLevels are invalid')
  }
  if (model.thinkingMode !== undefined && (
    api !== 'anthropic-messages' || !['adaptive', 'budget'].includes(model.thinkingMode)
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Thinking mode requires Anthropic API and must be adaptive or budget')
  }
  if (model.reasoningSummary !== undefined && (
    api !== 'openai-responses' || !isReasoningSummary(model.reasoningSummary)
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Reasoning summary requires OpenAI Responses API and must be off or auto')
  }
  if (model.strictTools !== undefined && (
    !['google-generative-ai', 'openai-responses', 'openai-chat-completions'].includes(api) || typeof model.strictTools !== 'boolean'
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'strictTools requires google-generative-ai, openai-responses or openai-chat-completions API and must be boolean')
  }
  if (model.promptCacheKeyMode !== undefined && (
    !['openai-responses', 'openai-chat-completions'].includes(api) || !isPromptCacheKeyMode(model.promptCacheKeyMode)
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'promptCacheKeyMode requires openai-responses or openai-chat-completions API and must be auto, enabled or disabled')
  }
  if (model.defaultThinkingLevel !== undefined && (
    !isThinkingLevel(model.defaultThinkingLevel) || !getModelThinkingLevels(model).includes(model.defaultThinkingLevel)
  )) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model defaultThinkingLevel must be a supported thinking level')
  }
  if (
    model.contextWindow !== undefined &&
    (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)
  ) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model contextWindow must be a positive integer')
  }
  if (
    model.maxOutputTokens !== undefined &&
    !isValidMaxOutputTokens(model.maxOutputTokens)
  ) {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Model maxOutputTokens must be a positive integer')
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

/** 非敏感应用设置管理器：读取有效字段，附加数据仅保留给修订核验和原子写回。 */
export class SettingsManager {
  private readonly settingsFilePath: string

  constructor(settingsFilePath: string) {
    this.settingsFilePath = settingsFilePath
  }

  /**
   * 只加载并严格校验服务字段，忽略根及 Agent 的非服务字段，不自动回写已有文件。
   * createIfMissing 默认为 true；只读预检传 false，文件缺失时仅返回默认值。
   * @throws KeikoStorageError(SETTINGS_INVALID) 当文件格式、服务字段或凭据检查未通过时
   */
  loadSettings(options: { createIfMissing?: boolean } = {}): KeikoSettings {
    return this.readDocument(options.createIfMissing !== false).effective
  }

  private readDocument(createIfMissing = false): SettingsDocument {
    if (!fs.existsSync(this.settingsFilePath)) {
      const defaults = { ...DEFAULT_SETTINGS }
      if (createIfMissing) this.writeSettingsFile(defaults)
      return { effective: defaults }
    }

    let content: string
    try {
      content = fs.readFileSync(this.settingsFilePath, 'utf8')
    } catch (error) {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.SETTINGS_INVALID,
        `Cannot read settings file at ${this.settingsFilePath}: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch (error) {
      throw settingsJsonSyntaxError(this.settingsFilePath, content, error)
    }

    try {
      if (!isPlainObject(parsed)) throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, 'Settings root must be a JSON object')
      // uiComposition 已整体废弃；除此以外，文件凭据检查先于字段筛选。
      const raw = { ...parsed }
      delete raw.uiComposition
      assertNoCredentials(raw)
      const normalized = Object.fromEntries(Object.entries(raw).filter(([key]) => KNOWN_SETTINGS_KEYS.has(key)))
      if (raw.agents !== undefined) normalized.agents = selectAgentDefinitions(raw.agents as AgentDefinition[])
      // 只读兼容旧版合法码率，不在原文档上删键。
      const browser = normalized.browser
      if (isPlainObject(browser) && isPlainObject(browser.selkies)) {
        const media = { ...browser.selkies }
        const legacy = media.maxBitrateKbps
        if (typeof legacy === 'number' && Number.isInteger(legacy) && legacy >= 500 && legacy <= 20_000) {
          delete media.maxBitrateKbps
          normalized.browser = { ...browser, selkies: media }
        }
      }
      validateSettingsSchema(normalized)
      return { effective: normalized as unknown as KeikoSettings,
        source: { parsed: parsed as KeikoSettings & Record<string, unknown>, content } }
    } catch (error) {
      if (error instanceof KeikoStorageError) {
        throw new KeikoStorageError(error.code, `Invalid settings file at ${this.settingsFilePath}: ${error.message}`)
      }
      throw error
    }
  }

  /** 供按项恢复在自己的文件回滚边界内写入；不创建文件、不接受新的非服务字段。 */
  prepareSettingsFile(next: KeikoSettings): KeikoSettings {
    return preserveAdditionalFields(next, this.readDocument().source?.parsed)
  }

  /**
   * 原子保存设置到磁盘（临时文件 + renameSync）
   * @throws KeikoStorageError(SETTINGS_INVALID) 当尝试写入未知字段或敏感凭据时
   */
  saveSettings(patch: Partial<KeikoSettings>): KeikoSettings {
    const { effective, source } = this.readDocument()
    const merged: KeikoSettings = { ...effective, ...patch, version: 1 }
    this.writeSettingsFile(preserveAdditionalFields(merged, source?.parsed))
    return merged
  }

  /** 整份文件的修订，包含忽略的附加数据；常规情况下不受空白和键顺序影响。 */
  revision(): string { return settingsDocumentRevision(this.readDocument().source) }

  /** 从同一文件快照读取网络访问设置与修订，保留显式和派生挂载路径的区别。 */
  readGatewayAccessSettings(): { settings: GatewayAccessSettings | undefined; revision: string } {
    const { effective, source } = this.readDocument()
    return { settings: effective.gateway, revision: settingsDocumentRevision(source) }
  }

  /** 按文件修订原子替换对外地址，保留其他字段；派生路径和生效状态不落盘。 */
  saveGatewayPublicUrl(publicUrl: string | null, expectedRevision: string): ReturnType<SettingsManager['readGatewayAccessSettings']> {
    const { effective, source } = this.readDocument()
    const revision = settingsDocumentRevision(source)
    if (revision !== expectedRevision) throw Object.assign(new Error('配置已变更，请重新读取并合并'), { code: 'CONFIG_REVISION_CONFLICT', settingsRevision: revision })

    const gateway = { ...effective.gateway }
    if (publicUrl === null) delete gateway.publicUrl
    else {
      try { gateway.publicUrl = parseGatewayAccessSettings({ ...gateway, publicUrl }).publicUrl }
      catch (cause) { throw Object.assign(new Error((cause as Error).message), { code: 'INVALID_ARGUMENTS' }) }
    }
    if (gateway.publicUrl === effective.gateway?.publicUrl) return { settings: effective.gateway, revision }
    this.writeSettingsFile(preserveAdditionalFields({ ...effective, gateway }, source?.parsed))
    return this.readGatewayAccessSettings()
  }

  /** 同步读-核验-合并-写与其他保存入口共享事件循环门禁，不覆盖可检测的外部修改。 */
  replaceExtension(id: string, setting: ExtensionSetting | undefined, expectedRevision: string): string {
    const { effective, source } = this.readDocument()
    const revision = settingsDocumentRevision(source)
    if (revision !== expectedRevision) throw Object.assign(new Error('配置已变更，请重新读取并合并'), { code: 'CONFIG_REVISION_CONFLICT', settingsRevision: revision })
    const extensions = { ...effective.extensions }
    if (setting) extensions[id] = setting
    else delete extensions[id]
    this.writeSettingsFile(preserveAdditionalFields({ ...effective, extensions }, source?.parsed))
    return this.revision()
  }

  /** 将已校验的 Gateway 配置原子写入 keiko.json，并限制为当前用户可读写。 */
  private writeSettingsFile(settings: KeikoSettings): void {
    const dir = path.dirname(this.settingsFilePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }

    const tmpFileName = `.${path.basename(this.settingsFilePath)}.tmp.${Date.now()}.${crypto.randomUUID().slice(0, 8)}`
    const tmpFilePath = path.join(dir, tmpFileName)

    try {
      fs.writeFileSync(tmpFilePath, JSON.stringify(settings, null, 2), {
        mode: 0o600,
        encoding: 'utf8',
      })
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(tmpFilePath, 0o600)
        } catch {
          // 忽略
        }
      }
      // Windows 刷盘需要可写句柄；r+ 保留临时文件内容且不截断。
      const descriptor = fs.openSync(tmpFilePath, 'r+')
      try { fs.fsyncSync(descriptor) } finally { fs.closeSync(descriptor) }
      // 原子替换目标文件
      fs.renameSync(tmpFilePath, this.settingsFilePath)
      if (process.platform !== 'win32') {
        const directory = fs.openSync(dir, 'r')
        try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
      }
    } catch (err: any) {
      if (fs.existsSync(tmpFilePath)) {
        try {
          fs.rmSync(tmpFilePath, { force: true })
        } catch {
          // 忽略
        }
      }
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.SETTINGS_INVALID,
        `Failed to atomically save settings file: ${err.message}`,
      )
    }
  }
}

/** 提取解析器可提供的行列或偏移；不回显配置片段，避免语法错误携带文件中的敏感内容。 */
function settingsJsonSyntaxError(filePath: string, content: string, error: unknown): KeikoStorageError {
  const message = error instanceof Error ? error.message : ''
  const coordinates = /\(line (\d+) column (\d+)\)/.exec(message)
  const offset = /at position (\d+)/.exec(message)
  const position = offset ? Number(offset[1])
    : message === 'Unexpected end of JSON input' ? content.length : undefined
  let location = ''
  if (coordinates) {
    location = `:${coordinates[1]}:${coordinates[2]}`
  } else if (position !== undefined) {
    const before = content.slice(0, position)
    const line = before.split('\n').length
    const column = position - before.lastIndexOf('\n')
    location = `:${line}:${column}`
  }
  // V8 的 Unexpected token / is not valid JSON 诊断可能嵌入原文，其余诊断保留语法说明。
  const reason = message.startsWith('Unexpected token') || message.includes('is not valid JSON')
    ? 'Unexpected token in JSON'
    : message.replace(/ at position \d+[\s\S]*$/, '') || 'Invalid JSON syntax'
  return new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID,
    `Invalid JSON in settings file ${filePath}${location}: ${reason}. Check commas, double quotes and matching brackets.`)
}

/** 基于规范化 JSON 计算稳定的分域内容修订令牌（sha256:<hex>），空白或键顺序差异不引发伪冲突。 */
export function hashCanonicalRevision(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(canonicalJsonValue(value)).digest('hex')}`
}

/** 计算单个 Agent 有效配置的规范化分域修订号，供列表、详情、资料更新及模型/权限/执行模式切换共用。 */
export function computeAgentRevision(agent: {
  id: string
  name?: string
  modelId: string
  workspace?: string
  accessMode?: 'auto' | 'full'
  executionMode?: AgentExecutionMode
  toolCapabilities?: AgentToolCapabilities
}): string {
  const mode = agent.executionMode ?? 'host'
  const payload: Record<string, unknown> = {
    id: agent.id,
    name: agent.name ?? null,
    modelId: agent.modelId,
    workspace: agent.workspace ?? null,
    accessMode: agent.accessMode ?? 'auto',
  }
  if (mode !== 'host') payload.executionMode = mode
  if (agent.toolCapabilities && Object.keys(agent.toolCapabilities).length > 0) {
    payload.toolCapabilities = agent.toolCapabilities
  }
  return hashCanonicalRevision(payload)
}

const KNOWN_SANDBOX_SETTINGS_KEYS = new Set<string>([
  'enabled',
  'bwrapPath',
  'pythonPath',
  'maxConcurrentExecutions',
  'maxResidentInterpreters',
  'scriptTimeoutMs',
  'idleTtlMs',
  'maxLifetimeMs',
  'addressSpaceBytes',
  'workTmpfsBytes',
  'outputsTmpfsBytes',
  'tmpTmpfsBytes',
  'mcpFileDeliveryThresholdBytes',
] satisfies (keyof SandboxSettings)[])

/** 校验顶层 sandbox 配置字段类型、绝对路径与正整数边界。 */
function validateSandboxSettings(value: unknown): void {
  if (value === undefined) return
  const invalid = (message: string): never => {
    throw new KeikoStorageError(STORAGE_ERROR_CODES.SETTINGS_INVALID, message)
  }
  if (!isPlainObject(value)) invalid('sandbox must be an object')
  const record = value as Record<string, unknown>
  for (const [key, item] of Object.entries(record)) {
    if (!KNOWN_SANDBOX_SETTINGS_KEYS.has(key)) {
      invalid(`Unknown sandbox setting: "${key}"`)
    }
    if (item === undefined) continue
    if (key === 'enabled') {
      if (typeof item !== 'boolean') invalid('sandbox.enabled must be a boolean')
      continue
    }
    if (key === 'bwrapPath' || key === 'pythonPath') {
      if (typeof item !== 'string' || !item.trim() || item.includes('\0') || !path.isAbsolute(item)) {
        invalid(`sandbox.${key} must be an absolute path`)
      }
      continue
    }
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
      invalid(`sandbox.${key} must be a positive safe integer`)
    }
  }
}
