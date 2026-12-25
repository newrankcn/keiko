import {
  isPlanImplementationTarget, isSessionPlanId, sessionPlanHref, type PlanImplementationTarget, type SessionPlanSummary,
} from '@keiko/protocol/domain'
import type { ImplementSessionPlanResponse, SessionRouteResponse } from '@keiko/protocol/gateway'

/** 仅保存未确认的卡片请求，不经过草稿、引导队列或本地消息时间线。 */
export interface PlanImplementationRequest extends PlanImplementationTarget {
  sessionId: string
  key: string
}

interface ImplementationActions {
  assertAvailable: () => void
  readPlan: () => Promise<SessionPlanSummary>
  readSession: () => Promise<SessionRouteResponse>
  newKey: () => string
  dispatch: (request: PlanImplementationRequest) => Promise<ImplementSessionPlanResponse>
}

/** 首次点击取当前修订；结果未知时只允许显式重试原目标，不能自动换版或回退到聊天。 */
export async function submitPlanImplementation(
  sessionId: string,
  planId: string,
  retries: Map<string, PlanImplementationRequest>,
  { assertAvailable, readPlan, readSession, newKey, dispatch }: ImplementationActions,
): Promise<ImplementSessionPlanResponse> {
  assertAvailable()
  if (!isSessionPlanId(planId)) throw new Error('方案标识无效。')
  const operation = JSON.stringify([sessionId, planId])
  const previous = retries.get(operation)
  const [plan, { session, activeRunId, capabilities }] = await Promise.all([
    previous ? undefined : readPlan(), readSession(),
  ])
  assertAvailable()
  if (session.id !== sessionId || session.status !== 'active' || activeRunId !== null || !capabilities.canStartRun || capabilities.canQueueWebInput) {
    throw new Error('当前会话无法直接发起实施，请刷新后重试。')
  }
  const revision = previous?.revision ?? plan?.revision
  if (!revision || !isPlanImplementationTarget({ planId, revision }) ||
      !previous && (plan?.id !== planId || plan.href !== sessionPlanHref(sessionId, planId))) {
    throw new Error('无法核实当前方案的修订。')
  }
  const request = previous ?? { sessionId, planId, revision, key: newKey() }
  retries.set(operation, request)
  try {
    const response = await dispatch(request)
    if (response.session.id !== sessionId || response.run.sessionId !== sessionId || !response.run.runId) {
      throw new Error('实施受理回执与当前会话不符。')
    }
    retries.delete(operation)
    return response
  } catch (cause) {
    const { status } = cause as { status?: number }
    if (status && status >= 400 && status < 500 && status !== 408) {
      retries.delete(operation)
      throw cause
    }
    throw new Error('未收到实施确认，请先刷新核对。再次点击「实施」将重试原修订。', { cause })
  }
}
