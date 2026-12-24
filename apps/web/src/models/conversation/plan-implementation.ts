import { isSessionPlanId, sessionPlanHref, type Session, type SessionPlanSummary } from '@keiko/protocol/domain'
import type { SessionRouteResponse } from '@keiko/protocol/gateway'

interface PlanImplementationPreparation {
  /** 读取与切换间复核本地会话归属及空闲状态；不满足时抛错，不开始发送。 */
  assertAvailable: () => void
  readPlan: (sessionId: string, planId: string) => Promise<SessionPlanSummary>
  readSession: (sessionId: string) => Promise<SessionRouteResponse>
  exitPlanMode: (sessionId: string, revision: string) => Promise<Session>
  onModeChanged: (session: Session) => void
}

/** 准备一条直接发送的实施消息；未知受理结果的显式重试保留原输入，不悄悄换到另一个计划修订。 */
export async function preparePlanImplementation(
  sessionId: string,
  planId: string,
  retryInput: string | undefined,
  { assertAvailable, readPlan, readSession, exitPlanMode, onModeChanged }: PlanImplementationPreparation,
): Promise<string> {
  assertAvailable()
  if (!isSessionPlanId(planId)) throw new Error('方案标识无效。')
  const [plan, { session, activeRunId, capabilities }] = await Promise.all([
    retryInput === undefined ? readPlan(sessionId, planId) : undefined,
    readSession(sessionId),
  ])
  assertAvailable()
  if (session.id !== sessionId || activeRunId !== null || !capabilities.canStartRun || capabilities.canQueueWebInput) {
    throw new Error('当前会话无法直接发起实施，请刷新后重试。')
  }
  const input = retryInput ?? (plan && plan.id === planId && plan.href === sessionPlanHref(sessionId, planId) &&
    typeof plan.revision === 'string' && /^[a-f0-9]{64}$/.test(plan.revision)
    ? `请实施当前会话的方案 ${planId}。\n先用 plan_get 读取完整正文并核对 revision 为 ${plan.revision}；仅在普通模式、正文可读且修订匹配时实施，否则停止并说明。`
    : undefined)
  if (!input) throw new Error('无法核实当前方案的修订。')
  if (session.mode === 'plan') {
    if (!session.revision) throw new Error('会话缺少修订信息，无法退出计划模式。')
    const updated = await exitPlanMode(sessionId, session.revision)
    if (updated.id !== sessionId || updated.mode !== 'normal') throw new Error('未能切换到普通模式。')
    onModeChanged(updated)
    assertAvailable()
  } else if (session.mode !== 'normal') {
    throw new Error('无法确认会话的工作模式。')
  }
  return input
}
