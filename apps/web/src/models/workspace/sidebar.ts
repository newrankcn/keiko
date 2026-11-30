import type { Session } from '@keiko/protocol/domain'
import type { AgentSummary } from '@keiko/protocol/gateway'
import type { SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { getSessionChannelLabel } from './session-source.js'
import { sortRailItems } from './rail-order.js'

export interface SidebarAgentGroup {
  agent: AgentSummary
  sessions: Session[]
}

/** 获取会话在侧栏与顶栏中的人类可读标题（渠道来源通过独立标签展示）。 */
export function getSessionDisplayTitle(session: Session): string {
  const custom = session.title?.trim()
  if (custom) return custom
  return '未命名对话'
}

/** 按设备偏好与搜索词投影侧栏（上半区项目树 + 下半区智能体对话树），源数据保持不变。 */
export function groupSidebarSessions({ projects, sessions, agents, searchQuery, preferences }: SidebarProjectSnapshot) {
  const normalizedQuery = searchQuery.trim().toLowerCase()
  const railPreferences = { projects: preferences.projects, sessions: preferences.conversations }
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

  const byProject = new Map<string, Session[]>()
  for (const project of projects) {
    byProject.set(project.id, [])
  }

  const knownAgents = new Map<string, AgentSummary>()
  const byAgent = new Map<string, Session[]>()
  for (const agent of agents) {
    knownAgents.set(agent.id, agent)
    byAgent.set(agent.id, [])
  }

  for (const sess of sortRailItems(sessions, railPreferences.sessions)) {
    if (sess.projectId && byProject.has(sess.projectId)) {
      const project = projects.find((p) => p.id === sess.projectId)
      if (matchesSearch(sess, project?.name)) {
        byProject.get(sess.projectId)!.push(sess)
      }
      continue
    }
    const resolvedOwner: AgentSummary = knownAgents.get(sess.agentId) ?? {
      id: sess.agentId,
      name: sess.agentId,
      modelId: '',
      accessMode: 'auto',
    }
    if (!knownAgents.has(sess.agentId)) {
      knownAgents.set(sess.agentId, resolvedOwner)
      byAgent.set(sess.agentId, [])
    }
    const agentDisplayName = resolvedOwner.name || resolvedOwner.id
    if (matchesSearch(sess, agentDisplayName)) {
      byAgent.get(sess.agentId)!.push(sess)
    }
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

  return { projectGroups, agentGroups, ungroupedSessions }
}
