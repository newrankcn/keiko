import { createElement as h, useState } from 'react'

/** 共享宿主的项目快照与导航，按 Agent 分组渲染。 */
function AgentProjectTree({ snapshot, actions, getProjectActions }) {
  const [error, setError] = useState('')
  const query = snapshot.searchQuery.trim().toLowerCase()
  const groups = new Map()
  const agentNames = new Map(snapshot.agents.map(({ id, name }) => [id, name || id]))
  for (const project of snapshot.projects) {
    const sessions = snapshot.sessions.filter((session) => session.projectId === project.id)
    const matchesProject = [project.name, project.directory].some((value) => value.toLowerCase().includes(query))
    const visibleSessions = matchesProject ? sessions : sessions.filter((session) => (session.title || session.id).toLowerCase().includes(query))
    if (!matchesProject && visibleSessions.length === 0) continue
    const agentId = project.agentId ?? null
    const items = groups.get(agentId) ?? []
    items.push({ project, sessions: visibleSessions })
    groups.set(agentId, items)
  }
  const pinned = new Set(snapshot.preferences.projects.pinnedIds)
  const order = new Map(snapshot.preferences.projects.orderedIds.map((id, index) => [id, index]))
  const buttonStyle = { padding: '0.25rem 0.5rem', textAlign: 'left' }
  const renderProject = ({ project, sessions }) => {
    const menuItems = getProjectActions(project).map((action) => h('button', {
      key: JSON.stringify([action.extensionId, action.contributionId]), type: 'button', style: buttonStyle,
      onClick: () => {
        setError('')
        void action.run().catch(() => setError('项目操作失败'))
      },
    }, action.title))
    const sessionRows = sessions.map((session) => h('li', { key: session.id }, h('button', {
      type: 'button', 'aria-current': session.id === snapshot.currentSessionId ? 'true' : undefined,
      style: buttonStyle, onClick: () => actions.selectSession(session.id),
    }, session.title || session.id)))
    return h('div', { key: project.id, style: { paddingLeft: '0.5rem' } },
      h('button', { type: 'button', style: buttonStyle, onClick: () => actions.startNewSession(project.id) }, project.name),
      h('details', null, h('summary', null, '项目操作'),
        h('button', { type: 'button', style: buttonStyle, onClick: () => actions.openEditProject(project.id) }, '编辑'),
        h('button', { type: 'button', style: buttonStyle, onClick: () => actions.openDeleteProject(project.id) }, '删除'), ...menuItems),
      h('ul', null, ...sessionRows))
  }
  return h('section', { 'aria-label': '按 Agent 分组的项目', style: { fontSize: '0.85rem' } },
    h('button', { type: 'button', style: buttonStyle, onClick: actions.openCreateProject }, '新建项目'),
    error && h('p', { role: 'status' }, error),
    ...Array.from(groups, ([agentId, rows]) => h('section', { key: agentId ?? 'unassigned' },
      h('h3', { style: { fontWeight: 600, padding: '0.25rem 0.5rem' } }, agentId ? agentNames.get(agentId) ?? agentId : '未指定 Agent'),
      ...rows.sort((a, b) => Number(pinned.has(b.project.id)) - Number(pinned.has(a.project.id)) ||
        (order.get(a.project.id) ?? Infinity) - (order.get(b.project.id) ?? Infinity)).map(renderProject))))
}

/** 同一 Client 入口提供替代树、动作和详情标签。 */
export function activate({ ui }) {
  ui.registerView({ slot: 'sidebar.left.project', contractVersion: 1, id: 'agent-tree', title: '按 Agent 分组', component: AgentProjectTree })
  ui.registerAction({ slot: 'sidebar.left.project.action', contractVersion: 1, id: 'copy-project-name', title: '复制项目名称',
    handler: ({ project }) => navigator.clipboard.writeText(project.name) })
  ui.registerView({ slot: 'sidebar.right.tab', contractVersion: 1, id: 'project-info', title: '项目扩展',
    component: ({ sessionId }) => h('p', { style: { padding: '1rem' } }, sessionId ? '当前会话 ' + sessionId : '请选择一个会话') })
}
