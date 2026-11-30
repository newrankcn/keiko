import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceService } from '../src/index.js'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-workspace-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('@keiko/workspace WorkspaceService', () => {
  it('resolves valid directories and rejects relative or missing paths', () => {
    const root = createTempDir()
    const service = new WorkspaceService()

    expect(service.resolveWorkingDirectory(root)).toBe(fs.realpathSync(root))
    expect(() => service.resolveWorkingDirectory('relative/path')).toThrow()
    expect(() => service.resolveWorkingDirectory(path.join(root, 'missing-dir'))).toThrow(/Directory does not exist/)
  })

  it('blocks excluded roots in auto mode while permitting managed workspaces', () => {
    const dataRoot = createTempDir()
    const secretSubdir = path.join(dataRoot, 'config')
    const managedRoot = path.join(dataRoot, 'workspace')
    const agentWorkspace = path.join(managedRoot, 'main')
    fs.mkdirSync(secretSubdir, { recursive: true })
    fs.mkdirSync(agentWorkspace, { recursive: true })

    const service = new WorkspaceService({
      excludedRoots: [dataRoot],
      managedWorkspaceRoot: managedRoot,
    })

    expect(() => service.resolveWorkingDirectory(secretSubdir, 'auto')).toThrow(/excluded root/)
    expect(service.resolveWorkingDirectory(secretSubdir, 'full')).toBe(fs.realpathSync(secretSubdir))
    expect(service.resolveWorkingDirectory(agentWorkspace, 'auto')).toBe(fs.realpathSync(agentWorkspace))
  })

  it('rejects recovery when an authorized root enters excluded roots', () => {
    const projectDir = fs.realpathSync(createTempDir())
    const service = new WorkspaceService({ excludedRoots: [projectDir] })

    expect(() => service.validateResourceAccessSnapshot([projectDir], [])).toThrow(/Authorized root is now excluded/)
  })
})
