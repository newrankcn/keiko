/**
 * Agent 运行时与限制配置契约
 */

/** 单次工具调用的宿主硬上限（30 分钟）；配置与模型参数均只能缩短此时限。 */
export const MAX_TOOL_TIMEOUT_MS = 30 * 60 * 1_000

export interface AgentLimits {
  /** 单次 Run 的模型轮次上限，须为非负安全整数；0 表示不限轮数（默认 0）。 */
  maxModelTurns: number
  /** 单次模型请求整轮上限（毫秒，默认 900,000）；流式输出不会延长此上限。 */
  modelTimeoutMs: number
  /** 模型连续无正文、推理或工具参数增量的时限（毫秒，默认 300,000）；每次接管按当前配置与默认值装配。 */
  modelIdleTimeoutMs?: number
  /** 单次工具执行时限（毫秒，默认及最大 1,800,000）；不含审批和 question 人工答复等待，Shell 参数可进一步缩短。 */
  toolTimeoutMs: number
  /** 每次审批的独立等待上限（毫秒，默认 600,000） */
  approvalTimeoutMs: number
  /** 单次工具输出截断阈值（字节，默认 65,536） */
  maxToolOutputBytes: number
}

/** Run 默认不限模型轮数、不设置总时限；模型、工具和审批各有独立超时。 */
export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxModelTurns: 0,
  modelTimeoutMs: 900_000,
  modelIdleTimeoutMs: 300_000,
  toolTimeoutMs: MAX_TOOL_TIMEOUT_MS,
  approvalTimeoutMs: 600_000,
  maxToolOutputBytes: 65_536,
}

/** Agent 系统时间使用 UTC，或跟随 Gateway 所在操作系统时区。 */
export type SystemTimeZone = 'UTC' | 'system'

/** Agent 的本地工具访问模式；配置缺省时由宿主解析为 auto。 */
export type AccessMode = 'auto' | 'full'

/** 校验公开权限偏好；null 的继承语义由调用方处理。 */
export function isAccessMode(value: unknown): value is AccessMode {
  return value === 'auto' || value === 'full'
}

export interface AgentConfig {
  /** Agent 稳定唯一标识；运行时必须为规范小写形式。 */
  id: string
  /** 客户端显示名称；未配置时展示 id。 */
  name?: string
  /** 已绑定模型的复合 ID（`providerId/modelId`）；空字符串表示未绑定，执行前必须选择可用模型。 */
  modelId: string
  /** 会话未指定目录时继承的绝对工作目录；Gateway 为缺省项初始化 Agent 专属目录，新建与恢复执行读取当前配置。 */
  workspace?: string
  /** 会话未指定权限偏好时采用的默认工具访问模式。 */
  accessMode?: AccessMode
  /** 新会话默认继承的执行模式；缺省为 host，sandbox 仅支持通过隔离自检的 Linux Gateway。 */
  executionMode?: import('./sandbox.js').AgentExecutionMode
  /** Agent 级可配置工具能力组；省略项按执行模式默认值解析。 */
  toolCapabilities?: import('./sandbox.js').AgentToolCapabilities
  /** 运行限制配置 */
  limits: AgentLimits
}

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/**
 * 校验并返回 Agent 的规范标识。
 * Agent ID 只允许 ASCII 字母、数字、下划线和连字符，且首字符必须为字母或数字；
 * 规范化只影响 Agent 段，不应被复用于模型、渠道或 Session 的其他动态标识。
 * @throws INVALID_ARGUMENTS 当输入不是合法 Agent ID 时抛出。
 */
export function normalizeAgentId(value: string): string {
  if (typeof value !== 'string' || !AGENT_ID_PATTERN.test(value)) {
    throw Object.assign(new Error('Agent id must contain only ASCII letters, digits, underscores or hyphens'), {
      code: 'INVALID_ARGUMENTS',
    })
  }
  return value.toLowerCase()
}

/** 判断字符串是否满足 Agent ID 的结构约束。 */
export function isValidAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value)
}

/** 启动时声明的 Agent；省略项继承宿主默认配置，id 大小写不敏感且不包含 `agent:` 前缀。 */
export interface AgentDefinition {
  id: string
  name?: string
  modelId?: string
  /** 默认目录支持绝对路径或 ~/；省略且无宿主默认值时由 Gateway 创建专属目录，显式路径在创建 Run 时校验。 */
  workspace?: string
  /** 省略时使用 auto；未知值必须在配置加载阶段拒绝。 */
  accessMode?: AccessMode
  /** 省略时使用 host；未知值必须在配置加载阶段拒绝。 */
  executionMode?: import('./sandbox.js').AgentExecutionMode
  /** 可选工具能力组配置；未知键或非布尔值拒绝。 */
  toolCapabilities?: import('./sandbox.js').AgentToolCapabilities
  limits?: Partial<AgentLimits>
}
