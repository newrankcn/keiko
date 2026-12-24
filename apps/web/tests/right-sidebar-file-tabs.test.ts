import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RightSidebarTabBar, getRightSidebarTabElementId } from '../src/features/sidebar-right/RightSidebarTabBar.js'
import { TooltipProvider } from '../src/ui/tooltip.js'
import {
  closeFileTabsForPath,
  createInitialRightSidebarState,
  getFileTabId,
  navigateFileTab,
  openOrFocusTab,
  renameFileTabsForPath,
  setFileTabDirty,
  updateFileTabLabel,
} from '../src/models/layout/right-sidebar.js'

describe('RightSidebar file tabs root rename and delete reconciliation', () => {
  it('updates both tab.root and tab.path while preserving dirty state and instanceKey when a root directory is renamed', () => {
    let state = createInitialRightSidebarState()
    const filePath = '/Users/dev/demo/src/app.ts'
    const tabId = getFileTabId(filePath)
    state = openOrFocusTab(state, {
      id: tabId,
      kind: 'file',
      root: '/Users/dev/demo',
      path: filePath,
      instanceKey: tabId,
    })
    state = setFileTabDirty(state, tabId, true)

    const renamed = renameFileTabsForPath(state, {
      oldPath: '/Users/dev/demo',
      newPath: '/Users/dev/demo-v2',
      kind: 'directory',
    })

    const expectedPath = '/Users/dev/demo-v2/src/app.ts'
    const expectedId = getFileTabId(expectedPath)
    expect(renamed.activeTabId).toBe(expectedId)
    expect(renamed.tabs).toHaveLength(1)
    expect(renamed.tabs[0]).toMatchObject({
      id: expectedId,
      kind: 'file',
      root: '/Users/dev/demo-v2',
      path: expectedPath,
      dirty: true,
      instanceKey: tabId,
    })
  })

  it('closes all opened local file tabs under a deleted root directory', () => {
    let state = createInitialRightSidebarState()
    state = openOrFocusTab(state, {
      id: getFileTabId('/Users/dev/demo/a.ts'),
      kind: 'file',
      root: '/Users/dev/demo',
      path: '/Users/dev/demo/a.ts',
    })
    state = openOrFocusTab(state, {
      id: getFileTabId('/Users/dev/other/b.ts'),
      kind: 'file',
      root: '/Users/dev/other',
      path: '/Users/dev/other/b.ts',
    })

    const next = closeFileTabsForPath(state, {
      path: '/Users/dev/demo',
      kind: 'directory',
    })

    expect(next.tabs).toHaveLength(1)
    expect(next.tabs[0]?.id).toBe(getFileTabId('/Users/dev/other/b.ts'))
  })

  it('opens a separate file tab and keeps the plan tab when navigating from a plan to a project file', () => {
    const planId = 'plan_a1b2c3d4-1234-4567-8abc-0123456789ab'
    const planTabId = getFileTabId('mcp-reload-abc123.md', { sessionId: 'sess_1', planId })
    let state = createInitialRightSidebarState()
    state = openOrFocusTab(state, {
      id: planTabId,
      kind: 'file',
      sessionId: 'sess_1',
      agentId: 'agent_1',
      path: 'mcp-reload-abc123.md',
      planId,
      label: 'MCP 设置页 / 手动重载',
    })

    const next = navigateFileTab(
      state,
      planTabId,
      'apps/web/src/ui/MarkdownContent.tsx',
      42,
      '/Users/dev/keiko',
      'sess_1',
    )

    const fileTabId = getFileTabId('apps/web/src/ui/MarkdownContent.tsx')
    expect(next.tabs).toHaveLength(2)
    expect(next.tabs.map((tab) => tab.id)).toEqual([planTabId, fileTabId])
    expect(next.activeTabId).toBe(fileTabId)
    expect(next.tabs[1]).toMatchObject({
      kind: 'file',
      path: 'apps/web/src/ui/MarkdownContent.tsx',
      root: '/Users/dev/keiko',
      line: 42,
    })
  })

  it('keeps the same plan tab and requests a fresh document each time a plan is reopened', () => {
    const sessionId = 'sess_1'
    const planId = 'plan_a1b2c3d4-1234-4567-8abc-0123456789ab'
    const fileName = '会话方案-abc123.md'
    const id = getFileTabId(fileName, { sessionId, planId })
    const fromList = { id, kind: 'file', sessionId, planId, path: fileName, label: '当前方案' } as const
    const href = `/v1/sessions/${sessionId}/plans/${planId}`
    const fromCard = { id: getFileTabId(href, { sessionId, planId }), kind: 'file', sessionId, planId, path: href } as const
    const opened = openOrFocusTab(createInitialRightSidebarState(), fromList)
    const first = openOrFocusTab(opened, fromCard)
    const second = openOrFocusTab(first, fromCard)

    expect(first.tabs).toMatchObject([{ id, label: '当前方案', planReloadKey: 1 }])
    expect(second.tabs).toMatchObject([{ id, label: '当前方案', planReloadKey: 2 }])
    expect(second.activeTabId).toBe(id)
  })

  it('renders full plan titles containing slashes and falls back cleanly before plan title loads', () => {
    const planIdA = 'plan_a1b2c3d4-1234-4567-8abc-0123456789ab'
    const planIdB = 'plan_b1b2c3d4-1234-4567-8abc-0123456789ab'
    const tabAId = getFileTabId('/v1/sessions/sess_1/plans/' + planIdA, { sessionId: 'sess_1', planId: planIdA })
    const tabBId = getFileTabId('/v1/sessions/sess_1/plans/' + planIdB, { sessionId: 'sess_1', planId: planIdB })
    let state = createInitialRightSidebarState()
    state = openOrFocusTab(state, {
      id: tabAId,
      kind: 'file',
      sessionId: 'sess_1',
      path: `/v1/sessions/sess_1/plans/${planIdA}`,
      planId: planIdA,
    })
    state = openOrFocusTab(state, {
      id: tabBId,
      kind: 'file',
      sessionId: 'sess_1',
      path: `/v1/sessions/sess_1/plans/${planIdB}`,
      planId: planIdB,
    })
    state = updateFileTabLabel(state, tabAId, 'HTTP/SSE 计划改造')

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(RightSidebarTabBar, {
          tabs: state.tabs,
          activeTabId: state.activeTabId,
          gitDirectory: null,
          onSelectTab: () => {},
          onCloseTab: () => {},
          onNewTab: () => {},
          onCloseSidebar: () => {},
        }),
      ),
    )

    expect(html).toContain('>HTTP/SSE 计划改造<')
    expect(html).toContain('>计划文档<')
    // 内部 DOM ID 用于关联内容面板，不属于用户可见的标题。
    const tabIdAttribute = ` id="${getRightSidebarTabElementId(tabBId)}"`
    expect(html.replace(tabIdAttribute, '')).not.toContain(planIdB)
  })
})
