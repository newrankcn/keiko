import type { StateCreator } from 'zustand/vanilla'
import type { Run, Approval, ContentReference, RunEvent, RunQuestion, SessionMode, SessionTaskGroup, TaskGroupUpdatedEventData, WebReplyStatus } from '@keiko/protocol/domain'
import { isRunTerminalStatus } from '@keiko/protocol/domain'
import { reduceConversationEvent } from '@keiko/protocol/gateway'
import type { SessionPerformance, ConversationContextUsage, ConversationRunView, ConversationSnapshotResponse, SessionModelStatisticsResponse } from '@keiko/protocol/gateway'
import type { AppStore } from '../workspace/app-store.js'

/** 终态权威快照可跳过工具输出、过程块和问题的深比较。 */
const serverProjectedViews = new WeakSet<ConversationRunView>()

/** 相同位置的显示顺序取决于数组顺序；避免将可能很长的摘录序列化成临时字符串。 */
function sameReferences(a?: readonly ContentReference[], b?: readonly ContentReference[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every(({ id, content, comment, offset }, index) => {
    const other = b[index]
    return id === other.id && content === other.content && comment === other.comment && offset === other.offset
  })
}

function isSameReply(a: WebReplyStatus | undefined, b: WebReplyStatus | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.runId === b.runId &&
    a.inboxId === b.inboxId &&
    a.channelType === b.channelType &&
    a.accountId === b.accountId &&
    a.peer.kind === b.peer.kind &&
    a.peer.id === b.peer.id &&
    a.status === b.status
  )
}

/** 结构化比对两个 Run 展示视图是否等价，避免对大型工具输出和 diff patch 执行 JSON.stringify。 */
export function isSameConversationRunView(
  prior: ConversationRunView | undefined,
  incoming: ConversationRunView,
): boolean {
  if (!prior) return false
  if (prior === incoming) return true
  if (prior.lastEventSeq !== incoming.lastEventSeq) return false
  if (
    prior.run.status !== incoming.run.status ||
    prior.run.updatedAt !== incoming.run.updatedAt ||
    prior.executionStartedAt !== incoming.executionStartedAt ||
    prior.run.errorReason !== incoming.run.errorReason ||
    prior.run.result !== incoming.run.result ||
    prior.run.input !== incoming.run.input ||
    !sameReferences(prior.run.references, incoming.run.references) ||
    JSON.stringify(prior.run.commandSpans) !== JSON.stringify(incoming.run.commandSpans) ||
    prior.messages.length !== incoming.messages.length ||
    !isSameReply(prior.reply, incoming.reply)
  ) {
    return false
  }
  // 引导消息不一定出现在 Run 的首条输入中；复用终态前也要核对各条消息的引用。
  if (prior.messages !== incoming.messages && prior.messages.some((message, index) =>
    !sameReferences(message.references, incoming.messages[index].references))) return false
  if (
    serverProjectedViews.has(prior) &&
    isRunTerminalStatus(prior.run.status) &&
    isRunTerminalStatus(incoming.run.status)
  ) {
    return true
  }
  if (
    prior.run.modelTurns !== incoming.run.modelTurns ||
    prior.run.errorDetails !== incoming.run.errorDetails ||
    prior.run.effectiveAccessPolicy?.mode !== incoming.run.effectiveAccessPolicy?.mode ||
    prior.interruptedText !== incoming.interruptedText ||
    prior.compactionAttemptId !== incoming.compactionAttemptId ||
    prior.pendingApproval?.id !== incoming.pendingApproval?.id ||
    prior.pendingApproval?.status !== incoming.pendingApproval?.status ||
    prior.pendingApproval?.decision !== incoming.pendingApproval?.decision ||
    prior.pendingQuestion?.id !== incoming.pendingQuestion?.id ||
    prior.pendingQuestion?.status !== incoming.pendingQuestion?.status ||
    prior.pendingQuestion?.resolvedAt !== incoming.pendingQuestion?.resolvedAt ||
    prior.retry?.phase !== incoming.retry?.phase ||
    prior.retry?.attempt !== incoming.retry?.attempt ||
    prior.retry?.maxAttempts !== incoming.retry?.maxAttempts ||
    prior.retry?.delayMs !== incoming.retry?.delayMs ||
    prior.blocks.length !== incoming.blocks.length ||
    prior.tools.length !== incoming.tools.length ||
    prior.questions.length !== incoming.questions.length
  ) {
    return false
  }
  for (let i = 0; i < prior.messages.length; i += 1) {
    const a = prior.messages[i]!
    const b = incoming.messages[i]!
    if (a.id !== b.id || a.role !== b.role || a.content !== b.content || a.createdAt !== b.createdAt ||
        JSON.stringify(a.commandSpans) !== JSON.stringify(b.commandSpans)) {
      return false
    }
  }
  for (let i = 0; i < prior.blocks.length; i += 1) {
    const a = prior.blocks[i]!
    const b = incoming.blocks[i]!
    if (a.id !== b.id || a.type !== b.type) return false
    if (a.type === 'text' || a.type === 'reasoning') {
      if (b.type !== a.type || a.provisional !== b.provisional || a.text !== b.text || a.messageId !== b.messageId) {
        return false
      }
    } else if (a.type === 'tool') {
      if (b.type !== 'tool' || a.toolCallId !== b.toolCallId) return false
    } else if (a.type === 'skill') {
      if (b.type !== 'skill' || a.bundleId !== b.bundleId || a.name !== b.name || a.toolCallId !== b.toolCallId) return false
    } else if (b.type !== 'user' || a.messageId !== b.messageId) {
      return false
    }
  }
  for (let i = 0; i < prior.tools.length; i += 1) {
    const a = prior.tools[i]!
    const b = incoming.tools[i]!
    if (
      a.toolCallId !== b.toolCallId ||
      a.status !== b.status ||
      a.updatedAt !== b.updatedAt ||
      a.finishedEventSeq !== b.finishedEventSeq ||
      a.errorCode !== b.errorCode ||
      a.result?.status !== b.result?.status ||
      a.result?.durationMs !== b.result?.durationMs
    ) {
      return false
    }
  }
  for (let i = 0; i < prior.questions.length; i += 1) {
    const a = prior.questions[i]!
    const b = incoming.questions[i]!
    if (a.id !== b.id || a.status !== b.status || a.resolvedAt !== b.resolvedAt) return false
  }
  return true
}

/** 会话切换时一并清理展示快照与执行入口，禁止显示上一会话的缓冲事件。 */
export const EMPTY_RUN_STATE = {
  conversationSessionId: null as string | null,
  conversationRuns: [] as readonly ConversationRunView[],
  conversationCursor: null as string | null,
  conversationPrevCursor: null as string | null,
  conversationIsLatestPage: true,
  contextUsage: null as ConversationContextUsage | null,
  performance: null as SessionPerformance | null,
  currentTaskGroup: null as SessionTaskGroup | null,
  activeRun: null as Run | null,
  pendingApproval: null as Approval | null,
  pendingQuestion: null as RunQuestion | null,
}

export type ConversationSnapshotMergeMode = boolean | 'replace' | 'prepend' | 'append'

/** 正式快照与 SSE 共用的对话状态；展示过程不能反向驱动执行器。 */
export interface RunSlice {
  conversationSessionId: string | null
  conversationRuns: readonly ConversationRunView[]
  conversationCursor: string | null
  /** 向更新方向翻页游标；仅在定位历史轮次窗口且尚未抵达最新页时非空。 */
  conversationPrevCursor: string | null
  /** 当前展示窗口是否已包含会话最新一页；历史定位窗口为 false，此时屏蔽尾部实时追加。 */
  conversationIsLatestPage: boolean
  contextUsage: ConversationContextUsage | null
  performance: SessionPerformance | null
  currentTaskGroup: SessionTaskGroup | null
  activeRun: Run | null
  pendingApproval: Approval | null
  pendingQuestion: RunQuestion | null
  resetRunState: () => void
  /** 最新页刷新保留已加载历史，并重放快照读取期间到达的新事件；支持向更早/更新双向分页与锚点替换。 */
  applyConversationSnapshot: (snapshot: ConversationSnapshotResponse, replay?: readonly RunEvent[], mode?: ConversationSnapshotMergeMode) => void
  /** 只更新当前会话的统计数字，配置窗口仍以最新对话快照为准。 */
  applySessionModelStatistics: (statistics: SessionModelStatisticsResponse) => void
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
  applyConversationSnapshot: (snapshot, replay = [], mode: ConversationSnapshotMergeMode = false) => set((state) => {
    if (state.currentSessionId !== snapshot.sessionId) return state
    const mergeKind: 'default' | 'replace' | 'prepend' | 'append' =
      mode === true ? 'prepend' : mode === false ? 'default' : mode
    const prepend = mergeKind === 'prepend'
    const append = mergeKind === 'append'
    const replaceWindow = mergeKind === 'replace' || snapshot.isLatestPage === false && mergeKind === 'default'
    const sameSession = state.conversationSessionId === snapshot.sessionId
    const previous = sameSession && !replaceWindow ? state.conversationRuns : []
    const byId = new Map(previous.map((view) => [view.run.id, view]))
    for (const incoming of snapshot.runs) {
      serverProjectedViews.add(incoming)
      const prior = byId.get(incoming.run.id)
      if ((prepend || append) && prior) continue
      // 未改变的历史保持引用，流式刷新不触发整页 Markdown 重解析。
      if (prior && isSameConversationRunView(prior, incoming)) {
        if (isRunTerminalStatus(prior.run.status)) serverProjectedViews.add(prior)
        byId.set(incoming.run.id, prior)
      } else {
        byId.set(incoming.run.id, incoming)
      }
    }
    let currentTaskGroup = (prepend || append) && sameSession ? state.currentTaskGroup : (snapshot.currentTaskGroup ?? null)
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
    const sameSessionHistory = sameSession && (prepend || append)
    const keepStatistics = sameSession && (prepend || append || snapshot.statisticsIncluded === false)
    let contextUsage: ConversationContextUsage | null = snapshot.contextUsage ?? null
    if (sameSessionHistory) contextUsage = state.contextUsage
    else if (keepStatistics && state.contextUsage) {
      contextUsage = !contextUsage || state.contextUsage.contextWindow === contextUsage.contextWindow
        ? state.contextUsage : { ...state.contextUsage, contextWindow: contextUsage.contextWindow }
    }
    const nextIsLatestPage = prepend
      ? (sameSession ? state.conversationIsLatestPage : (snapshot.isLatestPage ?? true))
      : (snapshot.isLatestPage ?? (snapshot.prevCursor == null))
    const nextPrevCursor = prepend
      ? (sameSession ? state.conversationPrevCursor : (snapshot.prevCursor ?? null))
      : (snapshot.prevCursor ?? null)
    const nextOlderCursor = append
      ? (sameSession ? state.conversationCursor : snapshot.nextCursor)
      : (replaceWindow || prepend || !hasOlder || !overlaps ? snapshot.nextCursor : state.conversationCursor)
    return { conversationSessionId: snapshot.sessionId, conversationRuns: views,
      ...(snapshot.mode !== undefined && !prepend && !append ? {
        sessions: state.sessions.map((session) => session.id === snapshot.sessionId && session.mode !== snapshot.mode
          ? { ...session, mode: snapshot.mode } : session),
      } : {}),
      contextUsage,
      performance: keepStatistics ? state.performance : snapshot.performance ?? null,
      currentTaskGroup,
      conversationCursor: nextOlderCursor,
      conversationPrevCursor: nextPrevCursor,
      conversationIsLatestPage: nextIsLatestPage,
      ...executionState(views) }
  }),
  applySessionModelStatistics: (statistics) => set((state) => {
    if (statistics.sessionId !== state.currentSessionId || statistics.sessionId !== state.conversationSessionId) return state
    return {
      contextUsage: { ...statistics.contextUsage, contextWindow: state.contextUsage?.contextWindow ?? null },
      performance: statistics.performance,
    }
  }),
  applyRunEvents: (events) => set((state) => {
    if (state.conversationSessionId !== state.currentSessionId || !events.length) return state
    const firstRunId = events[0]!.runId
    let multiRunIds: Set<string> | null = null
    for (let i = 1; i < events.length; i += 1) {
      const id = events[i]!.runId
      if (id !== firstRunId) {
        multiRunIds ??= new Set([firstRunId])
        multiRunIds.add(id)
      }
    }
    let changed = false
    let currentTaskGroup = state.currentTaskGroup
    const views = state.conversationRuns.map((view) => {
      if (multiRunIds ? !multiRunIds.has(view.run.id) : view.run.id !== firstRunId) return view
      let current = view
      for (const event of events) {
        if (event.runId !== current.run.id) continue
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
