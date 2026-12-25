import type { TerminalOpenInput } from '@keiko/protocol/gateway'

/** 标签以创建时的主目录和授权上下文启动，不因切换会话而改变已运行进程的目录。 */
export type TerminalTarget = Omit<TerminalOpenInput, 'cols' | 'rows'>
export interface TerminalTab {
  id: number
  target: TerminalTarget
}

/** 标签的展示状态与 Shell 存活分开；只有 ended 才提示下一次连接将打开新会话。 */
export interface TerminalStatus {
  phase: 'connecting' | 'ready' | 'reconnecting' | 'waiting' | 'ended' | 'unavailable'
  message?: string
  canReconnect?: boolean
  outputGap?: boolean
}

const terminalDisposers = new Set<() => void>()

/** 注册同一页面的终端清理，用于主动退出时在清除登录凭据前结束 Shell。 */
export function trackWorkspaceTerminal(dispose: () => void): () => void {
  terminalDisposers.add(dispose)
  return () => { terminalDisposers.delete(dispose) }
}

/** 仅结束本页面的工作区终端，不会关闭其他页面使用共享 Gateway Token 的 Shell。 */
export function disposeWorkspaceTerminals(): void {
  for (const dispose of [...terminalDisposers]) {
    try { dispose() } catch { /* 单个终端清理失败不能阻断退出登录。 */ }
  }
}

/** 同一智能体、同一目录共享标签；收起与关闭分开，便于恢复原活动终端。 */
export interface TerminalGroup {
  tabs: TerminalTab[]
  active: number
  open: boolean
}

export function workspaceKey(target: TerminalTarget): string {
  return JSON.stringify([target.agentId, target.path])
}

/** 关闭后台标签不改变焦点；关闭当前标签优先选择右邻，关闭最后一个后移除该组。 */
export function closeTerminal(group: TerminalGroup, id: number): TerminalGroup | undefined {
  const index = group.tabs.findIndex(tab => tab.id === id)
  if (index < 0) return group
  const tabs = group.tabs.filter(tab => tab.id !== id)
  if (!tabs.length) return undefined
  const active = group.active === id ? tabs[Math.min(index, tabs.length - 1)]!.id : group.active
  return { ...group, tabs, active }
}
