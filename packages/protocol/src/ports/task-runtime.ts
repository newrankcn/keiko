import type { RunAccessPolicy, RunCancelReason, RunExecutionConfig, RunExecutionSnapshot, RunHandle } from '../domain/session.js'
import type { SkillResourceDescription } from '../domain/skill.js'
import type { ModelRequestFinishedEventData } from '../domain/event.js'
import type { RunAccessControl } from './access-policy.js'
import type { PlanImplementationTarget } from '../domain/planning.js'

/** 可信聊天宿主的准入约束；为 false 时禁止会话显式覆盖为 Full，不限制智能体默认值。 */
export interface RunAdmissionOptions {
  allowExplicitFullAccess?: boolean
}

/** 创建并启动一次 Run 所需的稳定输入。 */
export interface StartRunInput extends RunAdmissionOptions {
  sessionId: string
  /** 仅可信宿主预分配的稳定 Run ID（如自动化跨库崩溃防重）；HTTP 客户端不接受此字段。 */
  runId?: string
  /** 仅可信宿主传入的已预留并发槽标识；Run 创建提交后无缝交接给正式租约。 */
  reservationId?: string
  /** 仅可信宿主传入的已认领队列记录；HTTP 创建 Run 不接受此字段。 */
  inputRef?: string
  /** 随 inputRef 传入的已认领版本；创建事务据此拒绝旧认领。 */
  inputRevision?: number
  /** 持久队列在执行容量已满时要求立即拒绝，不能创建空悬 pending Run。 */
  requireImmediateCapacity?: boolean
  input: string
  /** 仅可信宿主通过方案实施入口提供；有目标时原文为空且不能携带聊天载荷。 */
  planImplementation?: PlanImplementationTarget
  /** 自动化入口校验有效模式；显式为 false 时，只允许以 Auto 准入。 */
  allowFullAccess?: boolean
  /** 仅真实登录的独立输出直发入口提供；写入时复核当前权限，不持久化为 Run 来源。 */
  automationFollowupOperatorId?: string
  /** 已上传到同一会话的有序附件 ID；与文本共同参与幂等判断。 */
  attachmentIds?: readonly string[]
  /** 用户提交的有序引用快照，与正文共同参与幂等判断。 */
  references?: readonly import('../domain/content-reference.js').ContentReference[]
  /** 用户确认的命令在原文中的位置。 */
  commandSpans?: readonly import('../domain/command.js').CommandSpan[]
  /** 会话维度的创建幂等键。本地直发聊天由持久回执防重，其他来源沿用各自的受理机制。 */
  idempotencyKey: string
  /** 由可信宿主提供；HTTP 客户端不得直接传入。 */
  execution: RunExecutionSnapshot
}

/** 用户显式重开最后一个本地 Run；编辑替换输入，继续保留原始输入。 */
export type ReopenRunInput =
  | { kind: 'edit'; input: string; attachmentIds?: readonly string[]; references?: readonly import('../domain/content-reference.js').ContentReference[]; commandSpans?: readonly import('../domain/command.js').CommandSpan[]; idempotencyKey: string }
  | { kind: 'continue'; idempotencyKey: string }

/** 工具策略与执行器共享的单次 Run 上下文。 */
export interface RunContext {
  runId: string
  sessionId: string
  config: RunExecutionConfig
  /** 单次授权捕获的权限；进入执行边界后固定，不能由模型或客户端指定。 */
  accessPolicy?: RunAccessPolicy
  /** 同会话工具和 Code Mode 子调用共享；实际执行只读取内存权限，不逐次查询会话偏好。 */
  accessControl?: RunAccessControl
  /** 与 accessPolicy 同时捕获，分发前用于拒绝过时授权。 */
  accessPolicyRevision?: number
  signal: AbortSignal
  /** 自动化首次启动的墙钟截止时间（毫秒）；真实分发前复核，不能由工具参数延长。 */
  automationDeadline?: number
  /** 宿主为本次工具调用计算的绝对截止时间；重判权限时沿用，审批结束重新分发时重新计算。 */
  toolDeadline?: string
  /** 宿主在物理调用前同步标记；进程内区分确定未分发与结果未知，不代替持久意图。 */
  onToolDispatched?: () => void
  /** 只报告 MCP 已收到结果并选择文件交付，不携带原始结果或凭据。 */
  onMcpFileDelivery?: () => void
  /** 仅宿主从 Pi 可信事件注入，用于子调用审计；不能由工具参数指定。 */
  parentToolCallId?: string
  /** 本次执行配置解析出的受信 Skill 资源，仅用于运行期授权与读取。 */
  skillResources?: readonly SkillResourceDescription[]
  /** 判断任意已发布 Skill Bundle 路径，用于不依赖当前 Run 的写保护。 */
  skillBundlePathGuard?: (target: string) => boolean
}

/** 宿主失败诊断；run.failed 仅在终态提交后报告，run.error 表示失败收口本身异常，不是 SSE 事件。 */
export interface RunFailureDiagnostic {
  type: 'run.failed' | 'run.error'
  runId: string
  sessionId: string
  /** 存储不可读时可能无法取得配置；不得为诊断补造模型或 Agent。 */
  agentId?: string
  modelId?: string
  modelTurns?: number
  errorReason: string
  /** 已脱敏的错误详情；不得包含模型凭据或完整请求上下文。 */
  errorDetails?: string
}

/** 模型请求结束后的脱敏耗时诊断；仅含标识、耗时、用量和结束原因，不记录生成内容。 */
export interface ModelRequestDiagnostic extends ModelRequestFinishedEventData {
  type: 'model.request_finished'
  runId: string
  sessionId: string
  agentId: string
  modelId: string
}

/** 运行期并发槽已满；持久队列应保持输入 queued，不视为终态失败。 */
export const EXECUTION_CAPACITY_FULL_CODE = 'EXECUTION_CAPACITY_FULL'

/** 正在运行中执行器的只读瞬时快照，供宿主调度与进度提示使用。 */
export interface ActiveRunActivitySnapshot {
  readonly runId: string
  readonly sessionId: string
  readonly startedAt: number
  readonly hasActiveTools: boolean
  readonly activeTools: readonly { readonly name: string; readonly startedAt: number }[]
}

/** 运行时内存中活跃工作摘要，供停机排空与在线更新预检展示使用。 */
export interface RuntimeActiveWorkSummary {
  /** 进程内正在驱动的活跃执行器数量。 */
  readonly activeExecutions: number
  /** 尚在配置准备阶段的操作数量。 */
  readonly preparingOperations: number
  /** 正在物理执行中的有副作用工具或 Code Mode 脚本数量。 */
  readonly sideEffectingTools: number
}

/** Gateway 控制 Task 生命周期的端口；具体推理和工具循环由 Pi SDK 实现。 */
export interface TaskRuntime {
  /** 原子创建 Run 并在后台启动 Pi AgentSession；同键并发合并，本地直发回执跨进程防重。 */
  start(input: StartRunInput): Promise<RunHandle>
  /** 仅用户显式操作可重开最后一个 Run；旧执行器未退出时拒绝，重试按操作键幂等。 */
  reopen(runId: string, input: ReopenRunInput, admission?: RunAdmissionOptions): Promise<RunHandle>
  /** 从安全检查点接管 Run，并按当前会话与 Agent 的权限重判尚未执行的操作。 */
  resume(runId: string, admission?: RunAdmissionOptions): Promise<RunHandle>
  /** 等待当前执行段及在途工具物理收口；无活跃执行器时立即返回，不改变 Run 状态。 */
  waitForExecution(runId: string): Promise<void>
  /** 持久化取消原因并中止 Pi AgentSession；不保证物理执行已退出。 */
  cancel(runId: string, reason?: RunCancelReason): Promise<RunHandle>
  /** 认领并投递到当前执行段的安全边界，不中止模型或工具。 */
  steer(runId: string, inputRef: string, revision: number): Promise<void>
  /**
   * 进入安全检查点软排空：禁止开启新模型流与新工具分发，立即释放等待态与无副作用流，
   * 允许在途副作用工具或脚本自然完成后在安全检查点退出。
   */
  enterSafePointDrain?(): void
  /** 在线更新未进入停机即失败回退时退出软排空状态，恢复执行准入。 */
  exitSafePointDrain?(): void
  /** 等待全部活跃执行器在宽限期内收敛至安全检查点；全部退出返回 true，超时返回 false。 */
  waitForSafePointDrain?(timeoutMs: number): Promise<boolean>
  /** 返回当前进程内活跃执行与在途副作用工具摘要。 */
  getActiveWorkSummary?(): RuntimeActiveWorkSummary
  /** 停止接收执行并等待所有活跃会话退出。 */
  stop(): Promise<void>
  /** 只作调度预检；实际执行仍由 Runtime 原子预留槽位，可选复核 Session 独占权。 */
  hasExecutionCapacity?(agentId: string, sessionId?: string): boolean
  /** 返回仍在进程内的活动快照；尚未接管或已收口时返回 null。 */
  getActiveRunActivity?(runId: string): ActiveRunActivitySnapshot | null
}
