import type { TerminalOpenInput } from '@keiko/protocol/gateway'

/** 标签以创建时的主目录和授权上下文启动，不因切换会话而改变已运行进程的目录。 */
export type TerminalTarget = Omit<TerminalOpenInput, 'cols' | 'rows'>
export interface TerminalTab {
  id: number
  target: TerminalTarget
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
