import { describe, expect, it } from 'vitest'
import {
  closeFileTabsForPath,
  createInitialRightSidebarState,
  getFileTabId,
  openOrFocusTab,
  renameFileTabsForPath,
  setFileTabDirty,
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
})
