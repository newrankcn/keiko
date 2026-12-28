import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceService } from '@keiko/workspace'
import { createSystemDirectory, listSystemDirectories } from '../src/infrastructure/system-directories.js'

function createTempDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-system-directories-')))
}

async function captureCode(action: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await action()
    return undefined
  } catch (cause) {
    return (cause as { code?: string }).code
  }
}

describe('system directories', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('creates one folder in the current directory and lists it afterwards', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
    const workspaceService = new WorkspaceService()

    const created = await createSystemDirectory(workspaceService, base, 'new-project')
    expect(created).toEqual({ name: 'new-project', path: path.join(base, 'new-project') })
    expect(fs.statSync(created.path).isDirectory()).toBe(true)

    const listing = await listSystemDirectories(workspaceService, base)
    expect(listing.directories).toEqual([{ name: 'new-project', path: created.path }])
  })

  it('rejects names that are not a single folder and leaves the parent untouched', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
    const workspaceService = new WorkspaceService()

    for (const name of ['', '   ', '.', '..', 'a/b', 'a\\b', 'x\u0000y', 'n'.repeat(256)]) {
      expect(await captureCode(() => createSystemDirectory(workspaceService, base, name))).toBe('INVALID_ARGUMENTS')
    }
    expect(fs.readdirSync(base)).toEqual([])
  })

  it('never overwrites an existing folder or file', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
    const workspaceService = new WorkspaceService()
    fs.mkdirSync(path.join(base, 'exists'))
    fs.writeFileSync(path.join(base, 'notes.txt'), 'keep', 'utf8')

    expect(await captureCode(() => createSystemDirectory(workspaceService, base, 'exists'))).toBe('FILE_ALREADY_EXISTS')
    expect(await captureCode(() => createSystemDirectory(workspaceService, base, 'notes.txt'))).toBe('FILE_ALREADY_EXISTS')
    expect(fs.readFileSync(path.join(base, 'notes.txt'), 'utf8')).toBe('keep')
  })

  it('reports a missing parent directory instead of creating it', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
    const workspaceService = new WorkspaceService()

    const missing = path.join(base, 'missing')
    expect(await captureCode(() => createSystemDirectory(workspaceService, missing, 'child'))).toBe('DIRECTORY_NOT_FOUND')
    expect(fs.existsSync(missing)).toBe(false)
  })

  it('blocks excluded roots in auto access without creating anything, and allows them in full access', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
    const blocked = path.join(base, 'blocked')
    const workspaceService = new WorkspaceService({ excludedRoots: [blocked] })

    expect(await captureCode(() => createSystemDirectory(workspaceService, base, 'blocked'))).toBe('PATH_ESCAPE')
    expect(fs.existsSync(blocked)).toBe(false)

    const created = await createSystemDirectory(workspaceService, base, 'blocked', 'full')
    expect(created.path).toBe(blocked)
  })
})
