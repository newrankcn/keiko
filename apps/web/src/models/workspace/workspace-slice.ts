import { EMPTY_RUN_STATE } from '../conversation/run-slice.js'
import { getNewSessionDraftKey, promptDraftStore } from '../conversation/prompt-draft-store.js'
import { notificationStore } from '../notifications/notification-store.js'
import type { StateCreator } from 'zustand/vanilla'
import type { ThinkingLevel } from '@keiko/protocol/domain'
import type {
  Session,
  AgentSummary,
  Project,
} from '../types.js'
import type { AppStore } from './app-store.js'
import {
  forgetSessionPreferences,
  loadDesktopPreferences,
  rememberLeftSidebarWidth,
  rememberRailListPreferences,
  type DesktopPreferences,
  type RailListPreferences,
  rememberActiveSessionSelection,
  rememberLastModelSelection,
} from '../gateway/desktop-preferences.js'
import { LEFT_SIDEBAR_DEFAULT_WIDTH, normalizeLeftSidebarWidth } from '../layout/sidebar-width.js'

/** Desktop 的 Agent、Session 与可选目录来源状态。 */
export interface WorkspaceSlice {
  isGatewayHealthy: boolean
  /** Gateway 宿主机用户主目录真实路径（`~` 展开结果）。 */
  homeDirectory: string | null
  agents: AgentSummary[]
  defaultAgentId: string
  /** 项目资料；会话归属以服务端 projectId 为准。 */
  projects: Project[]
  sessions: Session[]
  currentSessionId: string | null
  /** 是否处于用户显式新建/未选择会话的空白草稿态，防止轮询自动跳回第一条历史会话。 */
  isDraftSession: boolean
  /** 新会话沿用的最近模型，以及各模型最近使用的思考等级。 */
  lastModelId?: string
  thinkingSelections: Record<string, ThinkingLevel>
  setLastModelSelection: (modelId: string, thinkingLevel?: ThinkingLevel) => void
  /** 当前设备的侧栏置顶和手动顺序，宽屏与抽屉共用。 */
  railPreferences: DesktopPreferences['rail']
  setRailPreferences: (kind: 'projects' | 'sessions', preferences: RailListPreferences) => void
  /** 宽屏模式下左侧边栏的用户偏好宽度（px）。 */
  leftSidebarWidth: number
  setLeftSidebarWidth: (width: number) => void

  setGatewayHealthy: (isHealthy: boolean) => void
  setHomeDirectory: (homeDirectory: string | null) => void
  setAgents: (agents: AgentSummary[], defaultAgentId?: string) => void
  setProjects: (projects: Project[]) => void
  setSessions: (sessions: Session[]) => void
  addSession: (session: Session) => void
  updateSessionInStore: (session: Session) => void
  /** 概览流增量新增或更新单条会话，保持与服务端一致的创建时间倒序。 */
  upsertSessionInStore: (session: Session) => void
  removeSession: (sessionId: string) => void
  selectSession: (sessionId: string | null) => void
}

export const createWorkspaceSlice: StateCreator<AppStore, [], [], WorkspaceSlice> = (set, get) => ({
  isGatewayHealthy: false,
  homeDirectory: null,
  agents: [],
  defaultAgentId: 'main',
  projects: [],
  sessions: [],
  currentSessionId: null,
  isDraftSession: true,
  lastModelId: loadDesktopPreferences().lastModelId,
  thinkingSelections: loadDesktopPreferences().thinkingSelections,
  railPreferences: loadDesktopPreferences().rail,
  leftSidebarWidth: loadDesktopPreferences().leftSidebarWidth ?? LEFT_SIDEBAR_DEFAULT_WIDTH,

  setRailPreferences: (kind, preferences) => {
    set((state) => ({ railPreferences: { ...state.railPreferences, [kind]: preferences } }))
    rememberRailListPreferences(kind, preferences)
  },

  setLeftSidebarWidth: (width) => {
    const normalized = normalizeLeftSidebarWidth(width) ?? LEFT_SIDEBAR_DEFAULT_WIDTH
    set({ leftSidebarWidth: normalized })
    rememberLeftSidebarWidth(normalized)
  },

  setGatewayHealthy: (isGatewayHealthy) => set({ isGatewayHealthy }),

  setHomeDirectory: (homeDirectory) => set({ homeDirectory }),

  setAgents: (agents, defaultAgentId) => {
    set({
      agents,
      defaultAgentId: defaultAgentId ?? agents[0]?.id ?? get().defaultAgentId ?? 'main',
    })
  },

  setProjects: (projects) => {
    const ids = new Set(projects.map((project) => project.id))
    for (const project of get().projects) {
      if (!ids.has(project.id)) promptDraftStore.getState().discardDraft(getNewSessionDraftKey(project.id))
    }
    const preferences = get().railPreferences.projects
    const pinnedIds = preferences.pinnedIds.filter((id) => ids.has(id))
    const orderedIds = preferences.orderedIds.filter((id) => ids.has(id))
    if (pinnedIds.length !== preferences.pinnedIds.length || orderedIds.length !== preferences.orderedIds.length) {
      get().setRailPreferences('projects', { pinnedIds, orderedIds })
    }
    set({ projects })
  },

  // 服务端是已有会话执行偏好的唯一来源，本地只记住新会话草稿的默认模型。
  setSessions: (sessions) => set({ sessions }),

  addSession: (session) => {
    set((state) => ({
      sessions: [session, ...state.sessions.filter((item) => item.id !== session.id)],
      currentSessionId: session.id,
      isDraftSession: false,
      ...EMPTY_RUN_STATE,
      // 新建会话此时尚无历史 Run，直接绑定空快照归属，避免首次进入时误触发加载态闪动。
      conversationSessionId: session.id,
    }))
    rememberActiveSessionSelection(session.id)
  },

  updateSessionInStore: (session) => {
    set((state) => ({
      sessions: state.sessions.map((item) =>
        item.id === session.id ? { ...item, ...session } : item,
      ),
    }))
  },

  upsertSessionInStore: (session) => {
    set((state) => {
      const exists = state.sessions.some((item) => item.id === session.id)
      const sessions = exists
        ? state.sessions.map((item) => (item.id === session.id ? { ...item, ...session } : item))
        : [...state.sessions, session].sort((left, right) =>
            left.createdAt !== right.createdAt
              ? left.createdAt < right.createdAt ? 1 : -1
              : left.id === right.id ? 0 : left.id < right.id ? 1 : -1,
          )
      return { sessions }
    })
  },

  removeSession: (sessionId) => {
    promptDraftStore.getState().discardDraft(`session:${sessionId}`)
    notificationStore.getState().removeSession(sessionId)
    const state = get()
    const deletedIndex = state.sessions.findIndex((session) => session.id === sessionId)
    if (deletedIndex < 0) return

    const sessions = state.sessions.filter((session) => session.id !== sessionId)
    const removedCurrentSession = state.currentSessionId === sessionId
    const currentSessionId = removedCurrentSession
      ? sessions[Math.min(deletedIndex, sessions.length - 1)]?.id ?? null
      : state.currentSessionId
    const preferences = state.railPreferences.sessions
    const railPreferences = {
      ...state.railPreferences,
      sessions: {
        pinnedIds: preferences.pinnedIds.filter((id) => id !== sessionId),
        orderedIds: preferences.orderedIds.filter((id) => id !== sessionId),
      },
    }

    set({
      sessions,
      currentSessionId,
      isDraftSession: currentSessionId === null,
      railPreferences,
      ...(removedCurrentSession
        ? {
            ...EMPTY_RUN_STATE,
          }
        : {}),
    })
    forgetSessionPreferences(sessionId)
    rememberActiveSessionSelection(currentSessionId)
  },

  selectSession: (sessionId) => {
    set({
      currentSessionId: sessionId,
      isDraftSession: sessionId === null,
      ...EMPTY_RUN_STATE,
    })
    rememberActiveSessionSelection(sessionId)
  },

  setLastModelSelection: (modelId, thinkingLevel) => {
    set((state) => ({
      lastModelId: modelId,
      thinkingSelections: thinkingLevel === undefined ? state.thinkingSelections
        : { ...state.thinkingSelections, [modelId]: thinkingLevel },
    }))
    rememberLastModelSelection(modelId, thinkingLevel)
  },
})
