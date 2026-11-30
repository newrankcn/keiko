import { createStore } from 'zustand/vanilla'
import { getSessionWorkingDirectory } from '@keiko/protocol/domain'
import { createWorkspaceSlice, type WorkspaceSlice } from './workspace-slice.js'
import { createRunSlice, type RunSlice } from '../conversation/run-slice.js'

export type AppStore = WorkspaceSlice & RunSlice

/** 工作区和 Run 快照共享一个外部 Store，视图通过选择器独立订阅。 */
export const appStore = createStore<AppStore>()((...args) => ({
  ...createWorkspaceSlice(...args),
  ...createRunSlice(...args),
}))

/** 从当前会话的归属解析 Agent。 */
export function selectCurrentAgent(state: AppStore) {
  const session = state.sessions.find((item) => item.id === state.currentSessionId)
  return state.agents.find((item) => item.id === session?.agentId) ?? null
}

/** 预览使用当前配置解析目录，不读取历史 Run 的目录。 */
export function selectSessionWorkingDirectory(state: AppStore, sessionId?: string | null): string | null {
  const session = state.sessions.find((item) => item.id === sessionId)
  if (!session) return null
  return getSessionWorkingDirectory(session, state.agents.find((agent) => agent.id === session.agentId), state.projects)
}
