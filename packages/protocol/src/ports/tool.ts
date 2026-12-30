import type { RunExecutionConfig } from '../domain/session.js'
import type { McpRunSnapshot } from '../domain/mcp.js'
import type { ToolDefinition, ToolResult } from '../domain/tool.js'
import type { SkillResourceDescription } from '../domain/skill.js'

/**
 * 工具执行时接收的受信上下文
 */
export interface ToolContext {
  /** 仅由宿主注入的本次内存配置；业务工具据此核对当前装配能力，不接受模型参数。 */
  runConfig?: RunExecutionConfig
  /** 受信执行归属；文件记忆工具据此核对正式用户消息与 Run 生命周期。 */
  runId?: string
  sessionId?: string
  /** 当前 Run 绑定的 Agent；MCP 用于排队和连接期间持续应用实时策略收紧。 */
  agentId?: string
  /** 本次 Run 的绝对工作目录；未选择时为 null。 */
  workingDirectory: string | null
  /** 当前 Run 的自动访问目录；目录外目标由统一工具策略决定是否审批。 */
  allowedRoots: readonly string[]
  /** 当前 Run 的访问模式。 */
  accessMode: 'auto' | 'full'
  /** Auto access 的自动授权根。 */
  autoAllowedRoots: readonly string[]
  /** 宿主生成的排除根例外，仅覆盖当前选中工作目录及其子树。 */
  excludedRootExceptions?: readonly string[]
  /** 当前调用已通过人工审批；仅由运行时注入，不能由工具参数伪造。 */
  approvalGranted?: boolean
  /** 当前已批准审批的标识；保险库据此消费一次性安全输入。 */
  approvalId?: string
  /** 必须拒绝访问的宿主敏感目录集合。 */
  excludedRoots?: readonly string[]
  /** 环境配置引用（若有） */
  environmentRef?: string
  /** 仅当当前本地 Run 有可用的受管 read 时，由 Pi 宿主允许 MCP 大结果暂存。 */
  mcpResultFileDelivery?: true
  /** 当前 Run 的 MCP 依赖快照；仅供本地目录检索工具使用。 */
  mcpSnapshot?: McpRunSnapshot
  /** 当前 Run 可读取的已校验 Skill Bundle，不扩大通用 allowedRoots。 */
  skillResources?: readonly SkillResourceDescription[]
  /** 宿主对全部已发布 Bundle 的写保护判定，不授予读取例外。 */
  isPublishedSkillPath?: (target: string) => boolean
  /** 本次调用标识 */
  toolCallId: string
  /** 本次工具调用的截止时间（ISO 8601），与审批及其他调用独立。 */
  deadline: string
  /** 最大输出字节限制 */
  maxOutputBytes: number
  /** 当前调用的临时秘密脱敏器；原始输出须先脱敏再截断或格式化，不得持久化此回调。 */
  redactSecrets?: (value: string) => string
  /** 中断/超时取消信号 */
  signal: AbortSignal
}

/**
 * 工具扩展契约接口
 */
export interface Tool {
  /** 工具规格定义 */
  readonly definition: ToolDefinition
  /** 扩展语义化版本 */
  readonly version: string
  /** 未配置策略时的宿主默认值；仍服从显式策略及统一 Auto/Full 语义，不授予资源访问。 */
  readonly defaultPolicy?: 'allow' | 'ask' | 'deny'

  /**
   * 执行已校验的输入参数
   * @param input 已经过 Schema 校验的结构化输入对象
   * @param context 受信执行环境与控制信号
   */
  execute(input: unknown, context: ToolContext): Promise<ToolResult>
}
