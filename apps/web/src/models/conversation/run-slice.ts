import type { StateCreator } from 'zustand/vanilla'
import type { Run, Approval, RunEvent, RunQuestion } from '@keiko/protocol/domain'
import { isRunTerminalStatus } from '@keiko/protocol/domain'
import { reduceConversationEvent } from '@keiko/protocol/gateway'
import type { SessionPerformance, ConversationContextUsage, ConversationRunView, ConversationSnapshot } from '@keiko/protocol/gateway'
import type { AppStore } from '../workspace/app-store.js'

/** 会话切换时一并清理展示快照与执行入口，禁止显示上一会话的缓冲事件。 */
export const EMPTY_RUN_STATE = {
  conversationSessionId: null as string | null,
  conversationRuns: [] as readonly ConversationRunView[],
  conversationCursor: null as string | null,
  contextUsage: null as ConversationContextUsage | null,
  performance: null as SessionPerformance | null,
  activeRun: null as Run | null,
  pendingApproval: null as Approval | null,
  pendingQuestion: null as RunQuestion | null,
}

/** 正式快照与 SSE 共用的对话状态；展示过程不能反向驱动执行器。 */
export interface RunSlice {
  conversationSessionId: string | null
  conversationRuns: readonly ConversationRunView[]
  conversationCursor: string | null
  contextUsage: ConversationContextUsage | null
  performance: SessionPerformance | null
  activeRun: Run | null
  pendingApproval: Approval | null
  pendingQuestion: RunQuestion | null
  resetRunState: () => void
  /** 最新页刷新保留已加载历史，并重放快照读取期间到达的新事件。 */
  applyConversationSnapshot: (snapshot: ConversationSnapshot, replay?: readonly RunEvent[], prepend?: boolean) => void
  /** 按顺序批量归并已提交事件，一个动画帧只通知一次订阅方。 */
  applyRunEvents: (events: readonly RunEvent[]) => void
}

/** 从各 Run 的真实状态推导操作入口，不制造占位配置或虚构模型限额。 */
function executionState(views: readonly ConversationRunView[]) {
  const active = views.find((view) => !isRunTerminalStatus(view.run.status))
  return { activeRun: active?.run ?? null, pendingApproval: active?.pendingApproval ?? null, pendingQuestion: active?.pendingQuestion ?? null }
}

export const createRunSlice: StateCreator<AppStore, [], [], RunSlice> = (set) => ({
  ...EMPTY_RUN_STATE,
  resetRunState: () => set({ ...EMPTY_RUN_STATE }),
  applyConversationSnapshot: (snapshot, replay = [], prepend = false) => set((state) => {
    if (state.currentSessionId !== snapshot.sessionId) return state
    const sameSession = state.conversationSessionId === snapshot.sessionId
    const previous = sameSession ? state.conversationRuns : []
    const byId = new Map(previous.map((view) => [view.run.id, view]))
    for (const incoming of snapshot.runs) {
      const prior = byId.get(incoming.run.id)
      if (prepend && prior) continue
      // 未改变的历史保持引用，流式刷新不触发整页 Markdown 重解析。
      byId.set(incoming.run.id, prior?.lastEventSeq === incoming.lastEventSeq &&
        JSON.stringify(prior) === JSON.stringify(incoming) ? prior : incoming)
    }
    for (const event of replay) {
      const view = byId.get(event.runId)
      if (view) byId.set(event.runId, reduceConversationEvent(view, event))
    }
    const views = [...byId.values()].sort((a, b) => a.run.createdAt !== b.run.createdAt
      ? a.run.createdAt < b.run.createdAt ? -1 : 1 : a.run.id === b.run.id ? 0 : a.run.id < b.run.id ? -1 : 1)
    const oldest = snapshot.runs[0]?.run
    const hasOlder = oldest && previous.some((view) => view.run.createdAt < oldest.createdAt ||
      (view.run.createdAt === oldest.createdAt && view.run.id < oldest.id))
    const overlaps = snapshot.runs.some((view) => previous.some((prior) => prior.run.id === view.run.id))
    return { conversationSessionId: snapshot.sessionId, conversationRuns: views,
      ...(snapshot.mode !== undefined && !prepend ? {
        sessions: state.sessions.map((session) => session.id === snapshot.sessionId && session.mode !== snapshot.mode
          ? { ...session, mode: snapshot.mode } : session),
      } : {}),
      contextUsage: prepend && sameSession ? state.contextUsage : snapshot.contextUsage ?? null,
      performance: prepend && sameSession ? state.performance : snapshot.performance ?? null,
      conversationCursor: prepend || !hasOlder || !overlaps ? snapshot.nextCursor : state.conversationCursor,
      ...executionState(views) }
  }),
  applyRunEvents: (events) => set((state) => {
    if (state.conversationSessionId !== state.currentSessionId) return state
    let changed = false
    const views = state.conversationRuns.map((view) => {
      const next = events.reduce(reduceConversationEvent, view)
      changed ||= next !== view
      return next
    })
    return changed ? { conversationRuns: views, ...executionState(views) } : state
  }),
})
