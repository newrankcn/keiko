/**
 * 本地沙盒执行模式、Agent 工具能力组、资源限额自动推导与运行时契约。
 */

/** Agent 与 Session 的执行模式；默认 host，sandbox 仅支持通过隔离自检的 Linux Gateway。 */
export type AgentExecutionMode = 'host' | 'sandbox'

/** 校验执行模式枚举值。 */
export function isAgentExecutionMode(value: unknown): value is AgentExecutionMode {
  return value === 'host' || value === 'sandbox'
}

/** 沙盒内置通用工具名；仅在 sandbox 执行模式下装配。 */
export const SANDBOX_TOOL_NAMES = ['sandbox_python', 'sandbox_files'] as const
export type SandboxToolName = (typeof SANDBOX_TOOL_NAMES)[number]

/**
 * Agent 级可配置工具能力组。
 * 省略项按执行模式默认值解析；宿主高危工具在 sandbox 模式下由架构硬禁，不可通过本配置开启。
 */
export interface AgentToolCapabilities {
  /** 是否允许使用原生 MCP 工具（mcp_search 与已启用 MCP 工具）。 */
  mcp?: boolean
  /** 是否允许只读记忆检索（memory_search / memory_get / memory_explain）；沙盒内历史检索仅限本会话。 */
  memoryRead?: boolean
  /** 是否允许写入或删除 Agent 共享记忆文件（memory_write / memory_delete）。 */
  memoryWrite?: boolean
  /** 是否允许使用会话任务进度清单（todo_write / todo_read）。 */
  todo?: boolean
  /** 是否允许向用户发起交互式提问（question）。 */
  question?: boolean
}

/** 解析后的完整 Agent 工具能力组（布尔值均已落地）。 */
export interface ResolvedAgentToolCapabilities {
  mcp: boolean
  memoryRead: boolean
  memoryWrite: boolean
  todo: boolean
  question: boolean
}

/** 本机执行模式的默认工具能力组（保持与既有行为 100% 兼容）。 */
export const DEFAULT_HOST_TOOL_CAPABILITIES: Readonly<ResolvedAgentToolCapabilities> = {
  mcp: true,
  memoryRead: true,
  memoryWrite: true,
  todo: true,
  question: true,
}

/** 沙盒执行模式的默认工具能力组（面向无交互数据分析与报告生成）。 */
export const DEFAULT_SANDBOX_TOOL_CAPABILITIES: Readonly<ResolvedAgentToolCapabilities> = {
  mcp: true,
  memoryRead: true,
  memoryWrite: false,
  todo: true,
  question: false,
}

export const KNOWN_AGENT_TOOL_CAPABILITY_KEYS = [
  'mcp',
  'memoryRead',
  'memoryWrite',
  'todo',
  'question',
] as const satisfies readonly (keyof AgentToolCapabilities)[]

/** 按执行模式解析生效的 Agent 工具能力组。 */
export function resolveAgentToolCapabilities(
  executionMode: AgentExecutionMode = 'host',
  configured?: AgentToolCapabilities,
): ResolvedAgentToolCapabilities {
  const defaults = executionMode === 'sandbox'
    ? DEFAULT_SANDBOX_TOOL_CAPABILITIES
    : DEFAULT_HOST_TOOL_CAPABILITIES
  return {
    mcp: configured?.mcp ?? defaults.mcp,
    memoryRead: configured?.memoryRead ?? defaults.memoryRead,
    memoryWrite: configured?.memoryWrite ?? defaults.memoryWrite,
    todo: configured?.todo ?? defaults.todo,
    question: configured?.question ?? defaults.question,
  }
}

/**
 * 校验 AgentToolCapabilities 输入结构；拒绝未知字段和非布尔值。
 * @throws INVALID_ARGUMENTS 结构非法时抛出
 */
export function validateAgentToolCapabilities(value: unknown): AgentToolCapabilities {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Agent toolCapabilities must be an object'), { code: 'INVALID_ARGUMENTS' })
  }
  const allowed = new Set<string>(KNOWN_AGENT_TOOL_CAPABILITY_KEYS)
  const record = value as Record<string, unknown>
  const normalized: AgentToolCapabilities = {}
  for (const [key, item] of Object.entries(record)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`Unknown Agent toolCapabilities field: ${key}`), { code: 'INVALID_ARGUMENTS' })
    }
    if (item === undefined) continue
    if (typeof item !== 'boolean') {
      throw Object.assign(new Error(`Agent toolCapabilities.${key} must be a boolean`), { code: 'INVALID_ARGUMENTS' })
    }
    normalized[key as keyof AgentToolCapabilities] = item
  }
  return normalized
}

/** Gateway 运行平台标识。 */
export type SandboxPlatform = 'linux' | 'darwin' | 'win32' | 'other'

/** 规范化 Node.js process.platform 为稳定平台枚举。 */
export function normalizeSandboxPlatform(platform: string): SandboxPlatform {
  if (platform === 'linux' || platform === 'darwin' || platform === 'win32') return platform
  return 'other'
}

/** 实例级沙盒能力状态。 */
export type SandboxAvailabilityStatus =
  | 'available'
  | 'disabled'
  | 'platform_unsupported'
  | 'arch_unsupported'
  | 'probe_failed'

/** 实例级沙盒不可用稳定原因码。 */
export type SandboxCapabilityReasonCode =
  | 'SANDBOX_PLATFORM_UNSUPPORTED'
  | 'SANDBOX_ARCH_UNSUPPORTED'
  | 'SANDBOX_DISABLED'
  | 'SANDBOX_BWRAP_MISSING'
  | 'SANDBOX_BWRAP_UNSUPPORTED'
  | 'SANDBOX_PYTHON_MISSING'
  | 'SANDBOX_USERNS_RESTRICTED'
  | 'SANDBOX_SECCOMP_UNSUPPORTED'
  | 'SANDBOX_PROBE_FAILED'

/** 沙盒运行时生效限额（非敏感，不含任何宿主机路径）。 */
export interface SandboxEffectiveLimits {
  /** 同时执行 Python 脚本的并发上限。 */
  maxConcurrentExecutions: number
  /** 解释器池最大常驻保活数（含空闲暂停进程）。 */
  maxResidentInterpreters: number
  /** 单次脚本墙钟执行时限（毫秒，默认 120,000）。 */
  scriptTimeoutMs: number
  /** 解释器空闲回收时限（毫秒，默认 1,200,000 = 20 分钟）。 */
  idleTtlMs: number
  /** 单个解释器最长驻留时长（毫秒，默认 7,200,000 = 2 小时）。 */
  maxLifetimeMs: number
  /** 单进程虚拟地址空间上限 RLIMIT_AS（字节，默认 4 GiB）。 */
  addressSpaceBytes: number
  /** 容器内 /work tmpfs 大小上限（字节）。 */
  workTmpfsBytes: number
  /** 容器内 /outputs tmpfs 大小上限（字节）。 */
  outputsTmpfsBytes: number
  /** 容器内 /tmp tmpfs 大小上限（字节）。 */
  tmpTmpfsBytes: number
  /** @deprecated 仅为旧客户端保留数值，不参与文件交付判定。 */
  mcpFileDeliveryThresholdBytes: number
}

/** 自检通过后上报的沙盒 Python 运行时非敏感摘要（不含宿主机路径）。 */
export interface SandboxRuntimeInfo {
  /** 预装 Python 版本号（例如 3.12.3）。 */
  pythonVersion: string
  /** 已探测到的常用预装数据分析库名称列表。 */
  packages: readonly string[]
}

/** 宿主 keiko.json 顶层 sandbox 配置；所有数值字段均可选，缺省按当前运行环境自动推导。 */
export interface SandboxSettings {
  /** 是否启用 Linux 本地沙盒；在 Linux x86_64 上默认 true（启动自动隔离自检），仅显式设为 false 时关闭。 */
  enabled?: boolean
  /** 显式指定 bwrap 可执行文件绝对路径；省略时自动在 PATH 及 /usr/bin、/usr/local/bin 查找。 */
  bwrapPath?: string
  /** 显式指定只读 Python 解释器绝对路径；省略时自动在 PATH 及 /usr/bin、/usr/local/bin 查找。 */
  pythonPath?: string
  maxConcurrentExecutions?: number
  maxResidentInterpreters?: number
  scriptTimeoutMs?: number
  idleTtlMs?: number
  maxLifetimeMs?: number
  addressSpaceBytes?: number
  workTmpfsBytes?: number
  outputsTmpfsBytes?: number
  tmpTmpfsBytes?: number
  /** @deprecated 保留旧配置读取和校验；MCP 转存使用本次 Run 的 maxToolOutputBytes。 */
  mcpFileDeliveryThresholdBytes?: number
}

/** 向前端与客户端公开的实例级沙盒能力摘要；不得暴露宿主机路径或敏感诊断。 */
export interface SandboxCapabilitySummary {
  available: boolean
  status: SandboxAvailabilityStatus
  platform: SandboxPlatform
  arch: string
  reasonCode?: SandboxCapabilityReasonCode
  message?: string
  effectiveLimits?: SandboxEffectiveLimits
  runtime?: SandboxRuntimeInfo
  checkedAt: string
}

/** 用于自动推导并发与 tmpfs 限额的只读宿主机/容器资源事实。 */
export interface SandboxHostResources {
  /** 经容器 CPU 配额裁剪后的有效 CPU 核数（>= 1）。 */
  effectiveCpus: number
  /** 经容器内存上限裁剪后的有效内存（字节，>= 256 MiB）。 */
  effectiveMemoryBytes: number
}

const MIB = 1024 * 1024
const GIB = 1024 * MIB

export const DEFAULT_SANDBOX_SCRIPT_TIMEOUT_MS = 120_000
export const DEFAULT_SANDBOX_IDLE_TTL_MS = 20 * 60_000
export const DEFAULT_SANDBOX_MAX_LIFETIME_MS = 2 * 60 * 60_000
export const DEFAULT_SANDBOX_ADDRESS_SPACE_BYTES = 4 * GIB
/** @deprecated 仅供旧沙盒状态响应字段兼容。 */
export const DEFAULT_SANDBOX_MCP_FILE_DELIVERY_THRESHOLD_BYTES = 16 * 1024

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/**
 * 依据当前运行环境有效 CPU/内存（含容器只读配额感知）自动推导沙盒并发与 tmpfs 限额，
 * 并应用 keiko.json 中的显式配置覆盖。
 */
export function resolveSandboxRuntimeLimits(
  resources: SandboxHostResources,
  configured?: SandboxSettings,
): SandboxEffectiveLimits {
  const effectiveCpus = Math.max(1, Math.floor(resources.effectiveCpus || 1))
  const effectiveMemMiB = Math.max(256, Math.floor((resources.effectiveMemoryBytes || 0) / MIB))
  const reservedMiB = Math.max(1024, Math.floor(effectiveMemMiB * 0.25))
  const sandboxBudgetMiB = Math.max(512, effectiveMemMiB - reservedMiB)

  const autoConcurrent = clampInteger(
    Math.min(effectiveCpus, Math.floor(sandboxBudgetMiB / 640)),
    1,
    8,
  )
  const maxConcurrentExecutions = configured?.maxConcurrentExecutions ?? autoConcurrent
  const autoResident = clampInteger(
    Math.min(maxConcurrentExecutions * 2, Math.floor(sandboxBudgetMiB / 384)),
    maxConcurrentExecutions,
    16,
  )
  const maxResidentInterpreters = Math.max(
    maxConcurrentExecutions,
    configured?.maxResidentInterpreters ?? autoResident,
  )

  const defaultTmpfs = effectiveMemMiB < 4096
    ? { work: 128 * MIB, outputs: 128 * MIB, tmp: 32 * MIB }
    : effectiveMemMiB < 12288
      ? { work: 256 * MIB, outputs: 256 * MIB, tmp: 64 * MIB }
      : { work: 512 * MIB, outputs: 512 * MIB, tmp: 128 * MIB }

  return {
    maxConcurrentExecutions,
    maxResidentInterpreters,
    scriptTimeoutMs: configured?.scriptTimeoutMs ?? DEFAULT_SANDBOX_SCRIPT_TIMEOUT_MS,
    idleTtlMs: configured?.idleTtlMs ?? DEFAULT_SANDBOX_IDLE_TTL_MS,
    maxLifetimeMs: configured?.maxLifetimeMs ?? DEFAULT_SANDBOX_MAX_LIFETIME_MS,
    addressSpaceBytes: configured?.addressSpaceBytes ?? DEFAULT_SANDBOX_ADDRESS_SPACE_BYTES,
    workTmpfsBytes: configured?.workTmpfsBytes ?? defaultTmpfs.work,
    outputsTmpfsBytes: configured?.outputsTmpfsBytes ?? defaultTmpfs.outputs,
    tmpTmpfsBytes: configured?.tmpTmpfsBytes ?? defaultTmpfs.tmp,
    mcpFileDeliveryThresholdBytes:
      configured?.mcpFileDeliveryThresholdBytes ?? DEFAULT_SANDBOX_MCP_FILE_DELIVERY_THRESHOLD_BYTES,
  }
}

/** 解释器销毁后在下一轮执行中明确告知界面与模型的重置提示。 */
export type SandboxResetReason =
  | 'idle_reclaimed'
  | 'lifetime_expired'
  | 'timed_out'
  | 'cancelled'
  | 'oom_or_crashed'
  | 'gateway_restarted'
  | 'mode_switched'
  | 'inputs_revoked'
  | 'capacity_evicted'

export interface SandboxResetNotice {
  reset: true
  reason: SandboxResetReason
  message: string
}

/** 待在工具结果 SQLite 事务中原子发布的暂存文件句柄。 */
export interface StagedSandboxFileRef {
  fileId: string
  category: import('./attachment.js').FileAttachmentCategory
  virtualPath: string
  fileName: string
  mimeType: string
  byteSize: number
  sha256: string
  summary?: Record<string, unknown>
}
