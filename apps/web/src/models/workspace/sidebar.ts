import type { Session } from '@keiko/protocol/domain'
import type { AgentSummary } from '@keiko/protocol/gateway'
import type { SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { getSessionChannelLabel } from './session-source.js'
import { sortRailItems } from './rail-order.js'

export interface SidebarAgentGroup {
  agent: AgentSummary
  sessions: Session[]
}

/** 独立置顶区域展示的会话项及其来源归属信息。 */
export interface SidebarPinnedSession {
  session: Session
  ownerKind: 'project' | 'agent'
  ownerLabel: string
}

/** 获取会话在侧栏与顶栏中的人类可读标题（渠道来源通过独立标签展示）。 */
export function getSessionDisplayTitle(session: Session): string {
  const custom = session.title?.trim()
  if (custom) return custom
  return '未命名对话'
}

/**
 * 按设备偏好与搜索词投影侧栏（顶部置顶会话区 + 项目树 + 智能体对话树），源数据保持不变。
 * 已置顶会话移出原项目/智能体列表，避免重复展示与排序组冲突。
 */
export function groupSidebarSessions({ projects, sessions, agents, searchQuery, preferences }: SidebarProjectSnapshot) {
  const normalizedQuery = searchQuery.trim().toLowerCase()
  const railPreferences = { projects: preferences.projects, sessions: preferences.conversations }
  const pinnedSessionIds = new Set(railPreferences.sessions.pinnedIds)
  const matchesSearch = (sess: Session, groupName?: string) => {
    if (!normalizedQuery) return true
    const title = getSessionDisplayTitle(sess).toLowerCase()
    const channelLabel = getSessionChannelLabel(sess)?.toLowerCase() ?? ''
    return (
      title.includes(normalizedQuery) ||
      sess.id.toLowerCase().includes(normalizedQuery) ||
      channelLabel.includes(normalizedQuery) ||
      Boolean(groupName && groupName.toLowerCase().includes(normalizedQuery))
    )
  }

  const projectMap = new Map<string, (typeof projects)[number]>()
  const byProject = new Map<string, Session[]>()
  for (const project of projects) {
    projectMap.set(project.id, project)
    byProject.set(project.id, [])
  }

  const knownAgents = new Map<string, AgentSummary>()
  const byAgent = new Map<string, Session[]>()
  for (const agent of agents) {
    knownAgents.set(agent.id, agent)
    byAgent.set(agent.id, [])
  }

  const pinnedSessions: SidebarPinnedSession[] = []

  for (const sess of sortRailItems(sessions, railPreferences.sessions)) {
    const project = sess.projectId ? projectMap.get(sess.projectId) : undefined
    if (project) {
      if (!matchesSearch(sess, project.name)) continue
      if (pinnedSessionIds.has(sess.id)) {
        pinnedSessions.push({ session: sess, ownerKind: 'project', ownerLabel: project.name })
      } else {
        byProject.get(project.id)!.push(sess)
      }
      continue
    }

    const existingAgent = knownAgents.get(sess.agentId)
    const agentDisplayName = existingAgent ? (existingAgent.name || existingAgent.id) : sess.agentId
    if (!matchesSearch(sess, agentDisplayName)) continue

    if (pinnedSessionIds.has(sess.id)) {
      pinnedSessions.push({ session: sess, ownerKind: 'agent', ownerLabel: agentDisplayName })
      continue
    }

    if (!existingAgent) {
      const resolvedOwner: AgentSummary = {
        id: sess.agentId,
        name: sess.agentId,
        modelId: '',
        accessMode: 'auto',
      }
      knownAgents.set(sess.agentId, resolvedOwner)
      byAgent.set(sess.agentId, [])
    }
    byAgent.get(sess.agentId)!.push(sess)
  }

  const projectGroups = sortRailItems(projects, railPreferences.projects)
    .map((project) => ({
      project,
      sessions: byProject.get(project.id) ?? [],
    }))
    .filter(
      (group) =>
        !normalizedQuery ||
        group.project.name.toLowerCase().includes(normalizedQuery) ||
        group.sessions.length > 0,
    )

  const agentGroups: SidebarAgentGroup[] = [...knownAgents.values()]
    .map((agent) => ({
      agent,
      sessions: byAgent.get(agent.id) ?? [],
    }))
    .filter((group) => {
      if (!normalizedQuery) return true
      const label = (group.agent.name || group.agent.id).toLowerCase()
      return label.includes(normalizedQuery) || group.agent.id.toLowerCase().includes(normalizedQuery) || group.sessions.length > 0
    })

  const ungroupedSessions = agentGroups.flatMap((group) => group.sessions)

  return { pinnedSessions, projectGroups, agentGroups, ungroupedSessions }
}
