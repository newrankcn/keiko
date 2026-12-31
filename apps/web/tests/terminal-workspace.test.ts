import { expect, it } from 'vitest'
import { closeTerminal, workspaceKey, type TerminalGroup } from '../src/features/terminal/workspace.js'

const target = { agentId: 'main', path: '/project', sessionId: 'first' }

it('同一工作区跨会话延续，切换工作树或智能体时隔离', () => {
  expect(workspaceKey(target)).toBe(workspaceKey({ ...target, sessionId: 'second' }))
  expect(workspaceKey(target)).not.toBe(workspaceKey({ ...target, path: '/tree' }))
  expect(workspaceKey(target)).not.toBe(workspaceKey({ ...target, agentId: 'second' }))
})

it('关闭后台标签保留当前标签，关闭活动标签选择相邻项，最后一个关闭后回收组', () => {
  const group: TerminalGroup = { tabs: [1, 2, 3].map(id => ({ id, target })), active: 2 }
  expect(closeTerminal(group, 1)?.active).toBe(2)
  const next = closeTerminal(group, 2)!
  expect(next.active).toBe(3)
  const last = closeTerminal(next, 3)!
  expect(last.active).toBe(1)
  expect(closeTerminal(last, 1)).toBeUndefined()
})
