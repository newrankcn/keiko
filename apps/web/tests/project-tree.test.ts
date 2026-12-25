import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Project, Session } from '@keiko/protocol/domain'
import type { SidebarProjectHostActions, SidebarProjectSnapshot } from '@keiko/protocol/extension'
import { ProjectTree } from '../src/features/project/ProjectTree.js'
import { useSidebarRows } from '../src/features/sidebar-left/useSidebarRows.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

// 项目菜单依赖浏览器 document；其交互不属于项目会话列表的折叠逻辑。
vi.mock('../src/features/project/ProjectActionsMenu.js', () => ({ ProjectActionsMenu: () => null }))

const timestamp = '2026-01-01T00:00:00.000Z'
const project: Project = {
  id: 'p1', name: 'Keiko', directory: '/workspace/keiko', createdAt: timestamp, updatedAt: timestamp,
}
const actions: SidebarProjectHostActions = {
  selectSession: vi.fn(),
  startNewSession: vi.fn(),
  openCreateProject: vi.fn(),
  openEditProject: vi.fn(),
  openDeleteProject: vi.fn(),
  renameSession: vi.fn(async () => {}),
  deleteSession: vi.fn(async () => {}),
  updateProjectPreferences: vi.fn(),
  updateConversationPreferences: vi.fn(),
}

function makeSnapshot(count: number): SidebarProjectSnapshot {
  const sessions = Array.from({ length: count }, (_, index): Session => {
    const id = `session-${index + 1}`
    return {
      id,
      sessionKey: `agent:main:local:${id}` as Session['sessionKey'],
      agentId: 'main', projectId: project.id, mode: 'build', title: `会话 ${index + 1}`,
      createdAt: timestamp, status: 'active',
    }
  })
  return {
    projects: [project], sessions, agents: [],
    currentSessionId: null, draftProjectId: null, searchQuery: '', capabilities: {}, runStatuses: {},
    preferences: {
      projects: { pinnedIds: [], orderedIds: [] },
      conversations: { pinnedIds: [], orderedIds: [] },
    },
  }
}

function ProjectTreeFixture({ snapshot }: { snapshot: SidebarProjectSnapshot }) {
  const rows = useSidebarRows(snapshot, actions)
  return createElement(ProjectTree, { snapshot, actions, getProjectActions: () => [], ...rows })
}

function renderProjectTree(snapshot: SidebarProjectSnapshot): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ProjectTreeFixture, { snapshot })))
}

function getRenderedSessionIds(html: string): string[] {
  return Array.from(html.matchAll(/data-rail-sort-id="(session-[^"]+)"/g), (match) => match[1])
}

function getFolderButton(html: string): string | undefined {
  return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
    ?.find((button) => button.includes(`aria-label="收起 ${project.name} 的会话列表"`))
}

function getToggleButton(html: string): string | undefined {
  return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
    ?.find((button) => button.includes('展开显示') || button.includes('收起显示'))
}

function getButtonText(button: string | undefined): string {
  return button ? button.replace(/<[^>]+>/g, '') : ''
}

describe('ProjectTree 项目会话列表', () => {
  it.each([0, 5])('项目有 %i 条会话时默认展开，且不显示展开全部入口', (count) => {
    const snapshot = makeSnapshot(count)
    const html = renderProjectTree(snapshot)
    const folder = getFolderButton(html)

    expect(getRenderedSessionIds(html)).toEqual(snapshot.sessions.map((session) => session.id))
    expect(folder).toContain('aria-expanded="true"')
    expect(folder).toContain('aria-disabled="false"')
    expect(folder).toContain('lucide-folder-open')
    expect(html).not.toContain('展开显示')
    expect(html).not.toContain('收起显示')
  })

  it('默认只显示前 5 条会话，展开入口标注列表总数而非隐藏条数', () => {
    const snapshot = makeSnapshot(12)
    const html = renderProjectTree(snapshot)
    const toggle = getToggleButton(html)

    expect(getRenderedSessionIds(html)).toEqual(snapshot.sessions.slice(0, 5).map((session) => session.id))
    expect(getButtonText(toggle)).toBe('展开显示(12条)')
    expect(toggle).toContain('aria-expanded="false"')
    expect(toggle).toContain('lucide-chevron-down')
    expect(html).not.toContain('收起显示')
    expect(html).toContain(`aria-label="在 ${project.name} 中新建会话"`)
  })

  it('项目会话列表的条数不包含已移至独立置顶区的会话', () => {
    const snapshot = makeSnapshot(8)
    const html = renderProjectTree({
      ...snapshot,
      preferences: {
        ...snapshot.preferences,
        conversations: { pinnedIds: ['session-1'], orderedIds: [] },
      },
    })

    expect(getRenderedSessionIds(html)).toEqual(snapshot.sessions.slice(1, 6).map((session) => session.id))
    expect(getButtonText(getToggleButton(html))).toBe('展开显示(7条)')
  })

  it('搜索时自动展示所有匹配会话、打开文件夹且禁用折叠入口', () => {
    const snapshot = makeSnapshot(9)
    const sessions = snapshot.sessions.map((session) => session.id === 'session-1' ? { ...session, title: '其他事项' } : session)
    const html = renderProjectTree({ ...snapshot, sessions, searchQuery: ' 会话 ' })
    const folder = getFolderButton(html)

    expect(getRenderedSessionIds(html)).toEqual(snapshot.sessions.slice(1).map((session) => session.id))
    expect(folder).toContain('aria-expanded="true"')
    expect(folder).toContain('aria-disabled="true"')
    expect(folder).toContain('lucide-folder-open')
    expect(html).not.toContain('展开显示')
    expect(html).not.toContain('收起显示')
  })
})
