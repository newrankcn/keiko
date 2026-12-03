import { describe, expect, it } from 'vitest'
import type { AgentSummary, Project } from '../src/models/types.js'
import {
  formatDisplayRootPath,
  resolveFileManagerRoots,
  resolveWorkspaceRoots,
} from '../src/models/workspace/workspace-roots.js'

const sampleAgent: AgentSummary = {
  id: 'main',
  name: 'Main',
  modelId: 'openai/gpt-5',
  workspace: '/Users/dev/.keiko/workspace/main',
  accessMode: 'auto',
}

const sampleProject: Project = {
  id: 'proj-1',
  name: 'Keiko',
  directory: '/Users/dev/code/keiko',
  additionalDirectories: ['/Users/dev/code/shared-lib'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('resolveFileManagerRoots & resolveWorkspaceRoots', () => {
  it('starts agent non-project file manager at ~ (homeDirectory) while keeping workspaceRoots on agent.workspace', () => {
    const fmRoots = resolveFileManagerRoots({
      session: null,
      effectiveProject: undefined,
      effectiveWorkDirectory: null,
      homeDirectory: '/Users/dev',
    })
    expect(fmRoots).toEqual([
      { path: '/Users/dev', label: '~', qualifier: undefined, badge: undefined },
    ])

    const wsRoots = resolveWorkspaceRoots({
      session: null,
      effectiveProject: undefined,
      effectiveWorkDirectory: null,
      effectiveAgent: sampleAgent,
    })
    expect(wsRoots).toEqual([
      { path: '/Users/dev/.keiko/workspace/main', label: 'main', qualifier: undefined, badge: undefined },
    ])
  })

  it('falls back to literal ~ when homeDirectory is not yet provided and never uses agent.workspace', () => {
    const fmRoots = resolveFileManagerRoots({
      session: null,
      effectiveProject: undefined,
      effectiveWorkDirectory: null,
      homeDirectory: null,
    })
    expect(fmRoots).toEqual([
      { path: '~', label: '~', qualifier: undefined, badge: undefined },
    ])
  })

  it('prioritizes explicit effectiveWorkDirectory over ~ in agent sessions', () => {
    const fmRoots = resolveFileManagerRoots({
      session: null,
      effectiveProject: undefined,
      effectiveWorkDirectory: '/tmp/scratch',
      homeDirectory: '/Users/dev',
    })
    expect(fmRoots).toEqual([
      { path: '/tmp/scratch', label: 'scratch', qualifier: undefined, badge: undefined },
    ])
  })

  it('keeps multi-folder roots for project sessions and allows customRoot override', () => {
    const projectRoots = resolveFileManagerRoots({
      session: null,
      effectiveProject: sampleProject,
      effectiveWorkDirectory: null,
      homeDirectory: '/Users/dev',
    })
    expect(projectRoots).toEqual([
      { path: '/Users/dev/code/keiko', label: 'keiko', qualifier: undefined, badge: '主要' },
      { path: '/Users/dev/code/shared-lib', label: 'shared-lib', qualifier: undefined, badge: undefined },
    ])

    const overriddenToHome = resolveFileManagerRoots({
      session: null,
      effectiveProject: sampleProject,
      effectiveWorkDirectory: null,
      homeDirectory: '/Users/dev',
      customRoot: '/Users/dev',
    })
    expect(overriddenToHome).toEqual([
      { path: '/Users/dev', label: '~', qualifier: undefined, badge: undefined },
    ])

    const overriddenToKeiko = resolveFileManagerRoots({
      session: null,
      effectiveProject: sampleProject,
      effectiveWorkDirectory: null,
      homeDirectory: '/Users/dev',
      customRoot: '/Users/dev/.keiko',
    })
    expect(overriddenToKeiko).toEqual([
      { path: '/Users/dev/.keiko', label: '.keiko', qualifier: undefined, badge: undefined },
    ])
  })

  it('formats paths relative to homeDirectory cleanly on POSIX and Windows', () => {
    expect(formatDisplayRootPath('/Users/dev', '/Users/dev')).toBe('~')
    expect(formatDisplayRootPath('/Users/dev/.keiko/agents', '/Users/dev')).toBe('~/.keiko/agents')
    expect(formatDisplayRootPath('/etc/hosts', '/Users/dev')).toBe('/etc/hosts')
    expect(formatDisplayRootPath('C:\\Users\\Alice', 'C:\\Users\\Alice')).toBe('~')
    expect(formatDisplayRootPath('C:\\Users\\Alice\\.keiko', 'C:\\Users\\Alice')).toBe('~/.keiko')
    expect(formatDisplayRootPath('D:\\work', 'C:\\Users\\Alice')).toBe('D:\\work')
  })
})
