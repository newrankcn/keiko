import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createDirectoryEntry,
  deleteFileEntry,
  listDirectory,
  readFileDocument,
  renameFileEntry,
  resolveFileManagerRoot,
  searchFiles,
  writeFileDocument,
} from '../src/infrastructure/file-manager.js'
import { resolveHomeDirectory } from '../src/infrastructure/storage-path.js'

function createTempDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-file-manager-')))
}

async function captureCode(action: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await action()
    return undefined
  } catch (cause) {
    return (cause as { code?: string }).code
  }
}

describe('FileManager infrastructure (decoupled from WorkspaceService)', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('expands ~ to the canonical home directory and rejects invalid paths', async () => {
    const resolvedHome = await resolveFileManagerRoot('~')
    expect(resolvedHome).toBe(resolveHomeDirectory())

    expect(await captureCode(() => resolveFileManagerRoot('relative/dir'))).toBe('INVALID_PATH')
    expect(await captureCode(() => resolveFileManagerRoot(''))).toBe('INVALID_ARGUMENTS')
    expect(await captureCode(() => resolveFileManagerRoot('/nonexistent-keiko-path-99999'))).toBe('DIRECTORY_NOT_FOUND')
  })

  it('lists, searches, reads, and writes arbitrary directories including .keiko without exclusions, and returns parentDirectory', async () => {
    const base = createTempDir()
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))

    const keikoDir = path.join(base, '.keiko')
    fs.mkdirSync(keikoDir, { recursive: true })
    fs.writeFileSync(path.join(keikoDir, 'settings.json'), '{"ok":true}\n', 'utf8')

    const listing = await listDirectory(base, '')
    expect(listing.root).toBe(base)
    expect(listing.parentDirectory).toBe(path.dirname(base))
    expect(listing.entries.some((entry) => entry.name === '.keiko' && entry.kind === 'directory')).toBe(true)

    const nestedListing = await listDirectory(base, '.keiko')
    expect(nestedListing.parentDirectory).toBe(base)
    expect(nestedListing.entries.map((entry) => entry.name)).toEqual(['settings.json'])

    const search = await searchFiles([base], [], 'settings.json')
    expect(search.matches.some((item) => item.relativePath === '.keiko/settings.json')).toBe(true)

    const doc = await readFileDocument(base, '.keiko/settings.json')
    expect(doc.content).toBe('{"ok":true}\n')

    const saved = await writeFileDocument(base, '.keiko/settings.json', '{"ok":false}\n', doc.revision)
    expect(saved.created).toBe(false)
    expect(fs.readFileSync(path.join(keikoDir, 'settings.json'), 'utf8')).toBe('{"ok":false}\n')

    const createdDir = await createDirectoryEntry(base, '.keiko/sub/dir')
    expect(createdDir.relativePath).toBe('.keiko/sub/dir')
  })

  it('supports renaming the mounted root directory itself (including case-only rename) while blocking self-nesting and OS root', async () => {
    const sandbox = createTempDir()
    cleanups.push(() => fs.rmSync(sandbox, { recursive: true, force: true }))

    const originalRoot = path.join(sandbox, 'alpha')
    fs.mkdirSync(originalRoot)
    fs.writeFileSync(path.join(originalRoot, 'note.txt'), 'hello', 'utf8')

    const renamed = await renameFileEntry(originalRoot, '', 'beta')
    const expectedBeta = path.join(sandbox, 'beta')
    expect(renamed).toMatchObject({
      root: expectedBeta,
      oldRelativePath: '',
      oldPath: originalRoot,
      relativePath: '',
      path: expectedBeta,
      name: 'beta',
      kind: 'directory',
    })
    expect(fs.existsSync(originalRoot)).toBe(false)
    expect(fs.readFileSync(path.join(expectedBeta, 'note.txt'), 'utf8')).toBe('hello')

    // 纯大小写重命名兼容
    const caseRenamed = await renameFileEntry(expectedBeta, '', 'Beta')
    const expectedCase = path.join(sandbox, 'Beta')
    expect(caseRenamed.path).toBe(expectedCase)
    expect(fs.readdirSync(sandbox)).toContain('Beta')

    // 禁止移入自身子目录
    expect(await captureCode(() => renameFileEntry(expectedCase, '', path.join(expectedCase, 'child')))).toBe('INVALID_ARGUMENTS')

    // 禁止重命名操作系统文件系统根
    const osRoot = path.parse(sandbox).root
    expect(await captureCode(() => renameFileEntry(osRoot, '', 'not-allowed'))).toBe('INVALID_ARGUMENTS')
  })

  it('supports deleting the mounted root directory itself with recursive safety and OS root guard', async () => {
    const sandbox = createTempDir()
    cleanups.push(() => fs.rmSync(sandbox, { recursive: true, force: true }))

    const emptyRoot = path.join(sandbox, 'empty-root')
    fs.mkdirSync(emptyRoot)
    const deletedEmpty = await deleteFileEntry(emptyRoot, '')
    expect(deletedEmpty).toEqual({
      root: emptyRoot,
      relativePath: '',
      path: emptyRoot,
      kind: 'directory',
    })
    expect(fs.existsSync(emptyRoot)).toBe(false)

    const nonEmptyRoot = path.join(sandbox, 'non-empty-root')
    fs.mkdirSync(nonEmptyRoot)
    fs.writeFileSync(path.join(nonEmptyRoot, 'child.txt'), 'data', 'utf8')

    expect(await captureCode(() => deleteFileEntry(nonEmptyRoot, ''))).toBe('DIRECTORY_NOT_EMPTY')
    expect(fs.existsSync(nonEmptyRoot)).toBe(true)

    const deletedRecursive = await deleteFileEntry(nonEmptyRoot, '', { recursive: true })
    expect(deletedRecursive.path).toBe(nonEmptyRoot)
    expect(fs.existsSync(nonEmptyRoot)).toBe(false)

    const osRoot = path.parse(sandbox).root
    expect(await captureCode(() => deleteFileEntry(osRoot, '', { recursive: true }))).toBe('INVALID_ARGUMENTS')
  })
})
