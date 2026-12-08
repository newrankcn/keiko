import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { link, open } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FILE_MANAGER_UPLOAD_MAX_BYTES } from '@keiko/protocol/gateway'
import {
  createDirectoryEntry,
  deleteFileEntry,
  listDirectory,
  readFileDocument,
  renameFileEntry,
  resolveFileManagerRoot,
  searchFiles,
  uploadFile,
  writeFileDocument,
} from '../src/infrastructure/file-manager.js'
import { resolveHomeDirectory } from '../src/infrastructure/storage-path.js'

vi.mock('node:fs/promises', async (original) => {
  const io = await original<typeof import('node:fs/promises')>()
  return { ...io, open: vi.fn(io.open), link: vi.fn(io.link) }
})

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

describe('文件管理器原始字节上传', () => {
  const cleanups: Array<() => void> = []
  const sandbox = () => {
    const root = createTempDir()
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
    return root
  }

  afterEach(() => {
    vi.mocked(open).mockReset()
    vi.mocked(link).mockReset()
    while (cleanups.length) cleanups.pop()?.()
  })

  async function revisionOf(root: string, target: string): Promise<string> {
    const conflict = await uploadFile({ root, path: target, expectedRevision: null }, Buffer.alloc(0)).catch((error: unknown) => error)
    expect(conflict).toMatchObject({ code: 'FILE_ALREADY_EXISTS', currentRevision: expect.any(String) })
    return (conflict as { currentRevision: string }).currentRevision
  }

  it('保留原始字节、顶层文件夹与子目录，允许在根目录新建空文件', async () => {
    const root = sandbox()
    fs.mkdirSync(path.join(root, 'selected'))
    const bytes = Buffer.of(0xff, 0x00, 0xc0, 0x80, 0x2a)
    const relativePath = 'selected/资料/子目录/无扩展名'
    const target = path.join(root, relativePath)
    const result = await uploadFile({ root, directory: 'selected', path: '资料/子目录/无扩展名', expectedRevision: null }, bytes)
    expect(result).toMatchObject({ path: target, relativePath, kind: 'file', size: bytes.length, overwritten: false })
    expect(fs.readFileSync(target)).toEqual(bytes)
    expect(fs.readdirSync(path.dirname(target))).toEqual(['无扩展名'])
    await expect(uploadFile({ root, path: 'empty', expectedRevision: null }, Buffer.alloc(0))).resolves.toMatchObject({ size: 0 })
    await expect(readFileDocument(root, relativePath)).rejects.toMatchObject({ code: 'FILE_NOT_TEXT' })
  })

  it.skipIf(process.platform === 'win32')('根目录末尾有空格时不会上传到去掉空格的另一目录', async () => {
    const base = sandbox()
    const root = path.join(base, 'picked ')
    fs.mkdirSync(root)
    fs.mkdirSync(path.join(base, 'picked'))
    await uploadFile({ root, path: 'data ', expectedRevision: null }, Buffer.of(1))
    expect(fs.readdirSync(root)).toEqual(['data '])
    expect(fs.readdirSync(path.join(base, 'picked'))).toEqual([])
  })

  it('无效路径和超限不产生写入，已失效的所选目录不会被重建', async () => {
    const root = sandbox()
    for (const invalidPath of ['../outside', '/absolute', 'x/./y', 'x//y', 'dir/', 'x\\y', 'x/\0y', 'C:/other']) {
      await expect(uploadFile({ root, path: invalidPath, expectedRevision: null }, Buffer.alloc(0)))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    }
    await expect(uploadFile({ root, directory: '/', path: 'empty', expectedRevision: null }, Buffer.alloc(0)))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    await expect(uploadFile({ root, path: 'nested/large', expectedRevision: null }, Buffer.alloc(FILE_MANAGER_UPLOAD_MAX_BYTES + 1)))
      .rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE' })
    fs.mkdirSync(path.join(root, 'gone'))
    fs.rmdirSync(path.join(root, 'gone'))
    await expect(uploadFile({ root, directory: 'gone', path: 'nested/file', expectedRevision: null }, Buffer.alloc(0)))
      .rejects.toMatchObject({ code: 'DIRECTORY_NOT_FOUND' })
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('拒绝 Windows 保留名称和不支持的文件名', async () => {
    const root = sandbox()
    for (const invalidPath of ['CON.txt', 'COM¹.bin', 'ok/LPT1', 'x/NUL .pdf', 'name.', 'name ', 'name:stream']) {
      await expect(uploadFile({ root, path: invalidPath, expectedRevision: null }, Buffer.alloc(0)))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' })
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('不穿越目录链接，不替换链接本身或同名目录', async () => {
    const base = sandbox()
    const root = path.join(base, 'root')
    const outside = path.join(base, 'outside')
    fs.mkdirSync(root)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'file'), 'original')
    fs.symlinkSync(outside, path.join(root, 'linked-parent'), 'dir')
    fs.symlinkSync(path.join(outside, 'file'), path.join(root, 'linked-file'), 'file')
    fs.mkdirSync(path.join(root, 'directory'))
    for (const target of ['linked-parent/nested/file', 'linked-file']) {
      await expect(uploadFile({ root, path: target, expectedRevision: null }, Buffer.of(1)))
        .rejects.toMatchObject({ code: 'PATH_ESCAPE' })
    }
    await expect(uploadFile({ root, path: 'linked-file', expectedRevision: 'old' }, Buffer.of(1)))
      .rejects.toMatchObject({ code: 'PATH_ESCAPE' })
    const occupied = await uploadFile({ root, path: 'directory', expectedRevision: null }, Buffer.of(1)).catch((error: unknown) => error)
    expect(occupied).toMatchObject({ code: 'FILE_ALREADY_EXISTS' })
    expect(occupied).not.toHaveProperty('currentRevision')
    expect(fs.readdirSync(outside)).toEqual(['file'])
    expect(fs.readFileSync(path.join(outside, 'file'), 'utf8')).toBe('original')
    expect(fs.lstatSync(path.join(root, 'linked-file')).isSymbolicLink()).toBe(true)
    expect(fs.lstatSync(path.join(root, 'directory')).isDirectory()).toBe(true)
  })

  it('按目标卷的大小写规则判断重名，不替换已有文件', async () => {
    const root = sandbox()
    const original = path.join(root, 'Photo.dat')
    const input = { root, path: 'photo.dat', expectedRevision: null }
    const alternate = path.join(root, input.path)
    fs.writeFileSync(original, 'original')

    if (fs.existsSync(alternate)) {
      await expect(uploadFile(input, Buffer.of(0xff))).rejects.toMatchObject({
        code: 'FILE_ALREADY_EXISTS', currentRevision: expect.any(String),
      })
      expect(fs.readdirSync(root)).toEqual(['Photo.dat'])
    } else {
      await expect(uploadFile(input, Buffer.of(0xff))).resolves.toMatchObject({ overwritten: false })
      expect(fs.readFileSync(alternate)).toEqual(Buffer.of(0xff))
    }
    expect(fs.readFileSync(original, 'utf8')).toBe('original')
  })

  it('只有一个并发新建者能提交，同一覆盖确认也只能成功一次', async () => {
    const root = sandbox()
    const target = path.join(root, 'same')
    const race = (expectedRevision: string | null, contents: readonly string[]) => Promise.allSettled(contents.map((text) =>
      uploadFile({ root, path: 'same', expectedRevision }, Buffer.from(text)),
    ))
    const created = await race(null, ['first', 'second'])
    expect(created.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(created.find((item) => item.status === 'rejected')).toMatchObject({
      status: 'rejected', reason: { code: 'FILE_ALREADY_EXISTS', currentRevision: expect.any(String) },
    })
    expect(fs.readFileSync(target, 'utf8')).toBe(created[0]?.status === 'fulfilled' ? 'first' : 'second')

    const revision = await revisionOf(root, 'same')
    const replacements = await race(revision, ['third', 'fourth'])
    expect(replacements.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(replacements.find((item) => item.status === 'rejected')).toMatchObject({ reason: { code: 'RESOURCE_VERSION_CONFLICT' } })
    expect(fs.readFileSync(target, 'utf8')).toBe(replacements[0]?.status === 'fulfilled' ? 'third' : 'fourth')
    expect(fs.readdirSync(root)).toEqual(['same'])
  })

  it('先前确认不会覆盖后续文本保存，也不会重新创建已删除的文件', async () => {
    const root = sandbox()
    const target = path.join(root, 'note')
    fs.writeFileSync(target, 'old')
    const before = await revisionOf(root, 'note')
    const doc = await readFileDocument(root, 'note')
    const afterSave = await writeFileDocument(root, 'note', 'edited', doc.revision)
    await expect(uploadFile({ root, path: 'note', expectedRevision: before }, Buffer.of(0xff)))
      .rejects.toMatchObject({ code: 'RESOURCE_VERSION_CONFLICT', currentRevision: expect.any(String) })
    await expect(uploadFile({ root, path: 'note', expectedRevision: afterSave.result.revision }, Buffer.of(0xff)))
      .rejects.toMatchObject({ code: 'RESOURCE_VERSION_CONFLICT' })
    const latest = await revisionOf(root, 'note')
    expect(latest).not.toBe(before)
    expect(fs.readFileSync(target, 'utf8')).toBe('edited')
    fs.unlinkSync(target)
    await expect(uploadFile({ root, path: 'note', expectedRevision: latest }, Buffer.of(0xff)))
      .rejects.toMatchObject({ code: 'RESOURCE_VERSION_CONFLICT' })
    expect(fs.readdirSync(root)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('覆盖只保留普通权限位', async () => {
    const root = sandbox()
    const target = path.join(root, 'mode')
    fs.writeFileSync(target, 'old')
    fs.chmodSync(target, 0o6754)
    const expectedRevision = await revisionOf(root, 'mode')
    await expect(uploadFile({ root, path: 'mode', expectedRevision }, Buffer.of(0xff)))
      .resolves.toMatchObject({ overwritten: true })
    expect(fs.statSync(target).mode & 0o7777).toBe(0o754)
    expect(fs.readFileSync(target)).toEqual(Buffer.of(0xff))
  })

  it('写入失败或发布前取消只清理本次暂存文件', async () => {
    const root = sandbox()
    const old = path.join(root, 'old')
    fs.writeFileSync(old, 'original')
    const expectedRevision = await revisionOf(root, 'old')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const controller = new AbortController()
    for (const cancel of [false, true]) {
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await actual.open(...args)
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          await handle.write(Buffer.of(0xff))
          if (cancel) controller.abort()
          else throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        })
        return handle
      })
      const pending = uploadFile({ root, path: cancel ? 'old' : 'new', expectedRevision: cancel ? expectedRevision : null }, Buffer.of(0xff), controller.signal)
      if (cancel) await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      else await expect(pending).rejects.toMatchObject({ code: 'INVALID_PATH' })
      expect(fs.readdirSync(root)).toEqual(['old'])
      expect(fs.readFileSync(old, 'utf8')).toBe('original')
    }
  })

  it('发布成功后取消不回滚；卷不支持原子新建时不退化为普通写入', async () => {
    const root = sandbox()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const controller = new AbortController()
    vi.mocked(link).mockImplementationOnce(async (from, to) => {
      await actual.link(from, to)
      controller.abort()
    })
    await expect(uploadFile({ root, path: 'published', expectedRevision: null }, Buffer.of(0xff), controller.signal))
      .resolves.toMatchObject({ overwritten: false, size: 1 })
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('not supported'), { code: 'ENOTSUP' }))
    await expect(uploadFile({ root, path: 'unsupported', expectedRevision: null }, Buffer.of(1)))
      .rejects.toMatchObject({ code: 'INVALID_PATH' })
    expect(fs.readdirSync(root)).toEqual(['published'])
    expect(fs.readFileSync(path.join(root, 'published'))).toEqual(Buffer.of(0xff))
  })
})
