import { classifyInput, type CommandSpan } from './command.js'
export { parsePlanCommand } from './command.js'

/** 会话工作流程与工具访问权限独立；计划模式调查、讨论并保存会话计划，普通模式可实施。 */
export type SessionMode = 'normal' | 'plan'

/** 校验 API 和存储边界的工作模式，不将未知值静默降级。 */
export function isSessionMode(value: unknown): value is SessionMode {
  return value === 'normal' || value === 'plan'
}

/** 会话计划工具不依赖工作目录，恢复时仍须匹配原 Run 的工具版本。 */
export const PLAN_TOOL_NAMES = ['plan_list', 'plan_get', 'plan_write'] as const
export const PLAN_TOOL_VERSION = 'session-plan-v1'

/** 计划正文、标题和会话内文件数量的宿主硬上限；不增加配置开关。 */
export const PLAN_LIMITS = { contentBytes: 64 * 1024, titleLength: 120, topicLength: 32, documents: 50 } as const

/** 会话内计划的稳定身份；文件名不随标题编辑或工作目录切换变化。 */
export interface SessionPlanSummary {
  id: string
  title: string
  fileName: string
  revision: string
  createdAt: string
  updatedAt: string
  /** 会话内只读入口；Web 拦截后通过带鉴权的客户端加载。 */
  href: string
}

/** 完整 Markdown 正文与最新修订；读取不得返回可误用于覆盖的截断内容。 */
export interface SessionPlanDocument extends SessionPlanSummary {
  content: string
}

/** 执行入口固定当前会话的方案身份和修订；不是用户聊天正文。 */
export interface PlanImplementationTarget {
  planId: string
  revision: string
}

/** 校验实施请求和持久化目标；不从文字或链接推断执行来源。 */
export function isPlanImplementationTarget(value: unknown): value is PlanImplementationTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const target = value as Partial<PlanImplementationTarget>
  return Object.keys(value).length === 2 && Object.hasOwn(value, 'planId') && Object.hasOwn(value, 'revision') &&
    isSessionPlanId(target.planId) && typeof target.revision === 'string' && /^[a-f0-9]{64}$/.test(target.revision)
}

/** 新建时两个字段均为 null；更新时必须使用最新完整读取的 ID 和 revision。 */
export interface WriteSessionPlanInput {
  planId: string | null
  title: string
  content: string
  expectedRevision: string | null
}

/** 保存只返回摘要，避免把刚提交的全文再次塞入模型上下文。 */
export interface SessionPlanMutationResult {
  plan: SessionPlanSummary
  result: 'created' | 'updated' | 'unchanged'
}

/** 计划 ID 不能包含路径片段或编码后的目录分隔符。 */
export function isSessionPlanId(value: unknown): value is string {
  return typeof value === 'string' && /^plan_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)
}

/** 输出相对 Gateway 的链接，不把宿主文件路径或凭据交给客户端。 */
export function sessionPlanHref(sessionId: string, planId: string): string {
  return `/v1/sessions/${encodeURIComponent(sessionId)}/plans/${encodeURIComponent(planId)}`
}

/** 独立 /plan 仅对本地和渠道输入生效；从持久化输入推导，不另存布尔状态。 */
export function isPlanModeOnlyRun(run: { input: string; attachments?: readonly unknown[]; commandSpans?: readonly CommandSpan[]; execution: { origin: { kind: string } } }): boolean {
  return ['local', 'channel', 'web'].includes(run.execution.origin.kind) && classifyInput(run.input, run.commandSpans, run.execution.origin.kind === 'local' ? run.attachments?.length : 0).control === '/plan'
}
