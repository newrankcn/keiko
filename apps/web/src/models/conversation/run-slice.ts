import type { StateCreator } from 'zustand/vanilla'
import type { Run, Approval, RunEvent, RunQuestion, SessionMode, SessionTaskGroup, TaskGroupUpdatedEventData } from '@keiko/protocol/domain'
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
  currentTaskGroup: null as SessionTaskGroup | null,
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
  currentTaskGroup: SessionTaskGroup | null
  activeRun: Run | null
  pendingApproval: Approval | null
  pendingQuestion: RunQuestion | null
  resetRunState: () => void
  /** 最新页刷新保留已加载历史，并重放快照读取期间到达的新事件。 */
  applyConversationSnapshot: (snapshot: ConversationSnapshot, replay?: readonly RunEvent[], prepend?: boolean) => void
  /** 按顺序批量归并已提交事件，一个动画帧只通知一次订阅方。 */
  applyRunEvents: (events: readonly RunEvent[]) => void
  /** 应用控制面 WS 下发的会话级非 Run 元数据变更（工作模式与当前任务组）。 */
  applySessionState: (sessionId: string, patch: { mode: SessionMode; currentTaskGroup: SessionTaskGroup | null }) => void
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
    let currentTaskGroup = prepend && sameSession ? state.currentTaskGroup : (snapshot.currentTaskGroup ?? null)
    for (const event of replay) {
      const view = byId.get(event.runId)
      if (!view) continue
      const next = reduceConversationEvent(view, event)
      if (next !== view) {
        byId.set(event.runId, next)
        if (event.type === 'task_group.updated') {
          currentTaskGroup = (event.data as TaskGroupUpdatedEventData).currentTaskGroup
        }
      }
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
      currentTaskGroup,
      conversationCursor: prepend || !hasOlder || !overlaps ? snapshot.nextCursor : state.conversationCursor,
      ...executionState(views) }
  }),
  applyRunEvents: (events) => set((state) => {
    if (state.conversationSessionId !== state.currentSessionId) return state
    let changed = false
    let currentTaskGroup = state.currentTaskGroup
    const views = state.conversationRuns.map((view) => {
      let current = view
      for (const event of events) {
        const next = reduceConversationEvent(current, event)
        if (next !== current) {
          changed = true
          current = next
          if (event.type === 'task_group.updated') {
            currentTaskGroup = (event.data as TaskGroupUpdatedEventData).currentTaskGroup
          }
        }
      }
      return current
    })
    return changed ? { conversationRuns: views, currentTaskGroup, ...executionState(views) } : state
  }),
  applySessionState: (sessionId, patch) => set((state) => {
    const modeChanged = state.sessions.some((session) => session.id === sessionId && session.mode !== patch.mode)
    const isActiveConversation = state.conversationSessionId === sessionId && state.currentSessionId === sessionId
    const taskGroupChanged = isActiveConversation && JSON.stringify(state.currentTaskGroup) !== JSON.stringify(patch.currentTaskGroup)
    if (!modeChanged && !taskGroupChanged) return state
    return {
      ...(modeChanged ? {
        sessions: state.sessions.map((session) =>
          session.id === sessionId && session.mode !== patch.mode ? { ...session, mode: patch.mode } : session,
        ),
      } : {}),
      ...(taskGroupChanged ? { currentTaskGroup: patch.currentTaskGroup } : {}),
    }
  }),
})
