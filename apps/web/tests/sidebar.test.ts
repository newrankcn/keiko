import { describe, expect, it } from 'vitest'
import type { Project, Session } from '@keiko/protocol/domain'
import type { AgentSummary } from '@keiko/protocol/gateway'
import type { SidebarOrderPreferences, SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { groupSidebarSessions } from '../src/models/workspace/sidebar.js'
import { moveRailItem, toggleRailPin } from '../src/models/workspace/rail-order.js'

function makeProject(id: string, name: string): Project {
  return {
    id,
    name,
    directory: `/workspace/${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    modelId: 'openai/gpt-5',
    accessMode: 'auto',
  }
}

function makeSession(
  id: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    id,
    sessionKey: `agent:main:local:${id}` as Session['sessionKey'],
    agentId: 'main',
    projectId: null,
    mode: 'build',
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<SidebarProjectSnapshot> = {}): SidebarProjectSnapshot {
  return {
    projects: [],
    sessions: [],
    agents: [],
    currentSessionId: null,
    draftProjectId: null,
    searchQuery: '',
    capabilities: {},
    runStatuses: {},
    preferences: {
      projects: { pinnedIds: [], orderedIds: [] },
      conversations: { pinnedIds: [], orderedIds: [] },
    },
    ...overrides,
  }
}

describe('groupSidebarSessions', () => {
  const projects = [makeProject('p1', 'meerkat'), makeProject('p2', 'keiko')]
  const agents = [makeAgent('main', '主智能体'), makeAgent('writer', '文案助手')]
  const sessions = [
    makeSession('s1', { projectId: 'p1', title: '设计 Agnes 视频模型接口' }),
    makeSession('s2', { projectId: 'p1', title: '优化停止按钮配色' }),
    makeSession('s3', { projectId: 'p2', title: '撰写更新日志' }),
    makeSession('s4', { projectId: null, agentId: 'main', title: '每日总结' }),
    makeSession('s5', { projectId: null, agentId: 'writer', title: '企微日报', channel: 'wecom' }),
  ]

  it('无置顶会话时返回空 pinnedSessions，全部会话留在各自项目与智能体列表', () => {
    const result = groupSidebarSessions(makeSnapshot({ projects, agents, sessions }))

    expect(result.pinnedSessions).toEqual([])
    expect(result.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)])).toEqual([
      ['p1', ['s1', 's2']],
      ['p2', ['s3']],
    ])
    expect(result.agentGroups.map((group) => [group.agent.id, group.sessions.map((item) => item.id)])).toEqual([
      ['main', ['s4']],
      ['writer', ['s5']],
    ])
  })

  it('置顶项目与智能体会话后移入 pinnedSessions 并标明来源，同时从原列表中移出', () => {
    const conversations: SidebarOrderPreferences = {
      pinnedIds: ['s4', 's1'],
      orderedIds: ['s4', 's1', 's2', 's3', 's5'],
    }
    const result = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      preferences: {
        projects: { pinnedIds: [], orderedIds: [] },
        conversations,
      },
    }))

    expect(result.pinnedSessions.map((item) => ({
      id: item.session.id,
      ownerKind: item.ownerKind,
      ownerLabel: item.ownerLabel,
    }))).toEqual([
      { id: 's4', ownerKind: 'agent', ownerLabel: '主智能体' },
      { id: 's1', ownerKind: 'project', ownerLabel: 'meerkat' },
    ])
    expect(result.projectGroups.find((group) => group.project.id === 'p1')?.sessions.map((item) => item.id)).toEqual(['s2'])
    expect(result.agentGroups.find((group) => group.agent.id === 'main')?.sessions.map((item) => item.id)).toEqual([])
  })

  it('未知智能体的会话置顶后保留兜底归属名称，且不在智能体列表产生空分组', () => {
    const orphanSession = makeSession('s-orphan', { projectId: null, agentId: 'legacy-bot', title: '历史会话' })
    const result = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions: [...sessions, orphanSession],
      preferences: {
        projects: { pinnedIds: [], orderedIds: [] },
        conversations: { pinnedIds: ['s-orphan'], orderedIds: ['s-orphan'] },
      },
    }))

    expect(result.pinnedSessions).toEqual([
      { session: orphanSession, ownerKind: 'agent', ownerLabel: 'legacy-bot' },
    ])
    expect(result.agentGroups.some((group) => group.agent.id === 'legacy-bot')).toBe(false)
  })

  it('搜索过滤同时作用于置顶会话与原列表，支持按标题、来源与渠道匹配', () => {
    const conversations: SidebarOrderPreferences = {
      pinnedIds: ['s1', 's5'],
      orderedIds: ['s1', 's5', 's2', 's3', 's4'],
    }

    const byProjectName = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      searchQuery: 'meerkat',
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(byProjectName.pinnedSessions.map((item) => item.session.id)).toEqual(['s1'])
    expect(byProjectName.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)])).toEqual([
      ['p1', ['s2']],
    ])

    const byChannel = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      searchQuery: '企微',
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(byChannel.pinnedSessions.map((item) => item.session.id)).toEqual(['s5'])

    const noPinnedMatch = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      searchQuery: '撰写更新日志',
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(noPinnedMatch.pinnedSessions).toEqual([])
    expect(noPinnedMatch.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)])).toEqual([
      ['p2', ['s3']],
    ])
  })

  it('支持在置顶区内跨项目/智能体调整顺序，取消置顶后自动回到原列表', () => {
    let conversations: SidebarOrderPreferences = { pinnedIds: [], orderedIds: [] }
    conversations = toggleRailPin(sessions, conversations, 's1')
    conversations = toggleRailPin(sessions, conversations, 's4')
    conversations = toggleRailPin(sessions, conversations, 's3')

    const initialPinned = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(initialPinned.pinnedSessions.map((item) => item.session.id)).toEqual(['s3', 's4', 's1'])

    // 在统一置顶组内将 s1 移到 s3 之前
    const pinnedOnly = sessions.filter((item) => conversations.pinnedIds.includes(item.id))
    conversations = moveRailItem(pinnedOnly, conversations, 's1', 's3', 'before')

    const reordered = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(reordered.pinnedSessions.map((item) => item.session.id)).toEqual(['s1', 's3', 's4'])

    // 取消置顶 s4 后自动回到主智能体列表
    conversations = toggleRailPin(sessions, conversations, 's4')
    const afterUnpin = groupSidebarSessions(makeSnapshot({
      projects,
      agents,
      sessions,
      preferences: { projects: { pinnedIds: [], orderedIds: [] }, conversations },
    }))
    expect(afterUnpin.pinnedSessions.map((item) => item.session.id)).toEqual(['s1', 's3'])
    expect(afterUnpin.agentGroups.find((group) => group.agent.id === 'main')?.sessions.map((item) => item.id)).toEqual(['s4'])
  })
})
