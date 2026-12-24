import { isRunTerminalStatus, isSessionPlanId, sessionPlanHref, type SessionPlanMutationResult } from '@keiko/protocol/domain'
import type { ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'

/** 本轮已提交的计划变更；无变化的保存不产生卡片。 */
export type RunPlanChange = SessionPlanMutationResult & { result: 'created' | 'updated' }

/** 按完成顺序保留每份计划在当前回复中的最后一次真实变更，兼容实时事件、历史页和 Code Mode 子调用。 */
export function collectRunPlanChanges({ run, tools }: Pick<ConversationRunView, 'run' | 'tools'>): RunPlanChange[] {
  if (!isRunTerminalStatus(run.status)) return []
  const ordered = tools.filter((tool) => tool.name === 'plan_write' && tool.status === 'succeeded')
    .sort((a, b) => (a.finishedEventSeq ?? -1) - (b.finishedEventSeq ?? -1) || a.updatedAt.localeCompare(b.updatedAt))
  const changes = new Map<string, RunPlanChange>()
  for (const tool of ordered) {
    const change = readPlanChange(tool, run.sessionId)
    if (!change) continue
    changes.delete(change.plan.id)
    changes.set(change.plan.id, change)
  }
  return [...changes.values()]
}

/** 仅使用已完成调用的完整宿主结果；不信任参数、正文链接或脚本包装输出。 */
function readPlanChange(tool: ConversationToolView, sessionId: string): RunPlanChange | null {
  const output = tool.result
  if (!output || output.status !== 'succeeded' || output.isTruncated || output.toolCallId !== tool.toolCallId) return null
  let payload: Partial<SessionPlanMutationResult> | null
  try { payload = JSON.parse(output.output) as Partial<SessionPlanMutationResult> | null } catch { return null }
  const result = payload?.result
  const plan = payload?.plan
  if ((result !== 'created' && result !== 'updated') || !plan || !isSessionPlanId(plan.id) ||
    typeof plan.title !== 'string' || !plan.title.trim() ||
    typeof plan.fileName !== 'string' || !/^[^/\\]+\.md$/u.test(plan.fileName) ||
    typeof plan.revision !== 'string' || !/^[a-f0-9]{64}$/.test(plan.revision) ||
    typeof plan.createdAt !== 'string' || !Number.isFinite(Date.parse(plan.createdAt)) ||
    typeof plan.updatedAt !== 'string' || !Number.isFinite(Date.parse(plan.updatedAt)) ||
    plan.href !== sessionPlanHref(sessionId, plan.id)) return null
  return { plan, result }
}
