import crypto from 'node:crypto'
import { constants, type BigIntStats, type Stats } from 'node:fs'
import { chmod, link, lstat, mkdir, open, opendir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  FILE_MANAGER_MAX_BYTES,
  FILE_MANAGER_UPLOAD_MAX_BYTES,
  getGatewayHttpError,
  type DeleteFileEntryResult,
  type DirectoryListing,
  type FileDocument,
  type FileEntry,
  type FileSearchMatch,
  type FileSearchResult,
  type FileSearchRootError,
  type FileUploadInput,
  type FileUploadResult,
  type FileWriteResult,
  type RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import { resourceVersionConflict } from '../transport/http/concurrency.js'
import { expandTilde } from './storage-path.js'

const MAX_LIST_SCANNED = 2000
const MAX_LIST_ENTRIES = 1000
const STAT_CONCURRENCY = 16
const SEARCH_DEADLINE_MS = 2000
const SEARCH_MAX_SCANNED_PER_ROOT = 10_000
const SEARCH_MAX_DIRS_PER_ROOT = 500
const SEARCH_DEFAULT_LIMIT = 100
const SEARCH_MAX_LIMIT = 200
const SEARCH_SKIPPED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
])
const WINDOWS_ILLEGAL_NAME = /[<>:"|?*]/
const WINDOWS_RESERVED_UPLOAD_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i
const UPLOAD_OPEN_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
let pendingFileCommit: Promise<void> = Promise.resolve()

/** 上传与文本替换共用提交锁；不按路径字符串分锁，以免同一卷的不同名称拼写绕过复核。 */
async function withFileCommit<T>(commit: () => Promise<T>): Promise<T> {
  const previous = pendingFileCommit
  let release!: () => void
  pendingFileCommit = new Promise<void>((resolve) => { release = resolve })
  try {
    await previous
    return await commit()
  } finally {
    release()
  }
}

/** 按路径段判断目录包含关系，避免相似前缀绕过目录边界。 */
export function isPathWithinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function hashBytes(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function fileError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message), cause === undefined ? { code } : { code, cause })
}

function validateFileNameSegment(segment: string, forCreation: boolean): void {
  if (!segment || segment === '.' || segment === '..') {
    throw fileError('INVALID_ARGUMENTS', '路径不能包含空段、"." 或 ".."')
  }
  if (Buffer.byteLength(segment, 'utf8') > 255) {
    throw fileError('INVALID_ARGUMENTS', '单段文件名不能超过 255 字节')
  }
  if (forCreation && process.platform === 'win32' && (WINDOWS_ILLEGAL_NAME.test(segment) || /[. ]$/.test(segment))) {
    throw fileError('INVALID_ARGUMENTS', '文件名包含当前系统不支持的字符')
  }
}

/**
 * 解析并校验文件管理器根目录；支持宿主机绝对路径与 `~` / `~/...` 展开。
 * 独立于工作区策略且不设特权或排除目录，仅校验目录真实存在且可访问。
 */
export async function resolveFileManagerRoot(rawRoot: unknown, options: { preserveWhitespace?: boolean } = {}): Promise<string> {
  if (
    typeof rawRoot !== 'string' ||
    !rawRoot.trim() ||
    rawRoot.length > 8192 ||
    rawRoot.includes('\0') ||
    /[\u0000-\u001f\u007f]/.test(rawRoot)
  ) {
    throw fileError('INVALID_ARGUMENTS', 'root 必须为有效的宿主绝对路径或 ~ 开头目录路径')
  }
  const expanded = expandTilde(options.preserveWhitespace ? rawRoot : rawRoot.trim())
  if (!path.isAbsolute(expanded)) {
    throw fileError('INVALID_PATH', 'root 必须为有效的宿主绝对路径或 ~ 开头目录路径')
  }
  let real: string
  try {
    real = await realpath(expanded)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw fileError('DIRECTORY_NOT_FOUND', '根目录不存在或已被移除', cause)
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw fileError('PATH_FORBIDDEN', '服务账号无权访问此目录', cause)
    }
    throw fileError('INVALID_PATH', '无法访问根目录，请检查路径与系统权限', cause)
  }
  let stat: Stats
  try {
    stat = await lstat(real)
  } catch (cause) {
    throw mapFsError(cause, '无法读取根目录信息')
  }
  if (!stat.isDirectory()) {
    throw fileError('INVALID_PATH', '目标路径不是目录')
  }
  return real
}

/**
 * 校验并拆分相对路径段（统一按 POSIX `/` 表达）。
 * 禁止空字节、控制字符、绝对路径、`.` / `..` 以及超长路径；新建路径在 Windows 下额外拦截非法文件名字符。
 */
export function normalizeRelativePath(
  raw: string,
  options: { allowEmpty?: boolean; forCreation?: boolean } = {},
): string[] {
  const { allowEmpty = false, forCreation = false } = options
  if (typeof raw !== 'string' || raw.length > 4096 || raw.includes('\0') || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw fileError('INVALID_ARGUMENTS', '文件路径包含非法字符或超过长度限制')
  }
  const normalized = raw.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) {
    if (allowEmpty) return []
    throw fileError('INVALID_ARGUMENTS', '文件路径不能为空')
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw fileError('INVALID_ARGUMENTS', '路径必须为根目录内的相对路径')
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    validateFileNameSegment(segment, forCreation)
  }
  return segments
}

/** 校验根目录本身真实存在且未被替换为符号链接。 */
async function assertRootClean(root: string): Promise<void> {
  let real: string
  try {
    real = await realpath(root)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw fileError('DIRECTORY_NOT_FOUND', '根目录不存在或已被移除', cause)
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw fileError('PATH_FORBIDDEN', '服务账号无权访问此目录', cause)
    }
    throw fileError('INVALID_PATH', '无法访问根目录，请检查路径与系统权限', cause)
  }
  if (real !== root) {
    throw fileError('PATH_ESCAPE', '根目录已发生变化，请刷新后重试')
  }
}

/**
 * 从已校验的 root 逐段验证已存在路径链，拒绝任何符号链接穿越。
 * 当 allowMissingLeaf 为 true 时，允许末段尚不存在并返回 `stat: null`。
 */
async function walkExistingChain(
  root: string,
  segments: readonly string[],
  options: { allowMissingLeaf?: boolean } = {},
): Promise<{ targetPath: string; stat: Stats | null }> {
  await assertRootClean(root)
  let current = root
  if (segments.length === 0) {
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw fileError('DIRECTORY_NOT_FOUND', '根目录不可用')
    }
    return { targetPath: root, stat: rootStat }
  }
  for (let index = 0; index < segments.length; index++) {
    const isLeaf = index === segments.length - 1
    current = path.join(current, segments[index]!)
    if (!isPathWithinRoot(root, current)) {
      throw fileError('PATH_ESCAPE', '目标路径超出当前根目录范围')
    }
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) {
        throw fileError('PATH_ESCAPE', '不支持通过符号链接访问或修改文件')
      }
      if (!isLeaf && !stat.isDirectory()) {
        throw fileError('INVALID_PATH', '路径中的上级节点不是目录')
      }
      if (isLeaf) return { targetPath: current, stat }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        if (isLeaf && options.allowMissingLeaf) {
          return { targetPath: current, stat: null }
        }
        throw fileError(
          isLeaf ? 'FILE_NOT_FOUND' : 'PARENT_DIRECTORY_NOT_FOUND',
          isLeaf ? '目标文件或目录不存在' : '父目录不存在',
          cause,
        )
      }
      if (code === 'ENOTDIR') {
        throw fileError('INVALID_PATH', '路径中的上级节点不是目录', cause)
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw fileError('PATH_FORBIDDEN', '服务账号无权访问此路径', cause)
      }
      throw cause
    }
  }
  return { targetPath: current, stat: null }
}

/** 逐层确保父目录存在（不跟随符号链接）；baseDirectory 是已校验且不可自动重建的起点。 */
async function ensureParentDirectories(
  root: string,
  parentSegments: readonly string[],
  { baseDirectory = root, signal }: { baseDirectory?: string; signal?: AbortSignal } = {},
): Promise<string> {
  await assertRootClean(root)
  let current = baseDirectory
  for (const segment of parentSegments) {
    current = path.join(current, segment)
    if (!isPathWithinRoot(root, current)) {
      throw fileError('PATH_ESCAPE', '目标路径超出当前根目录范围')
    }
    let existing: Stats | null = null
    try {
      existing = await lstat(current)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw mapFsError(cause, '无法创建父目录')
    }
    if (!existing) {
      signal?.throwIfAborted()
      try {
        await mkdir(current)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw mapFsError(cause, '无法创建父目录')
      }
      existing = await lstat(current)
    }
    if (existing.isSymbolicLink()) {
      throw fileError('PATH_ESCAPE', '不支持通过符号链接创建目录')
    }
    if (!existing.isDirectory()) {
      throw fileError('INVALID_PATH', '目标路径的上级已存在同名文件')
    }
  }
  return current
}

/** 有界读取普通 UTF-8 文件原始字节并生成 SHA-256 修订与权限位，读取前后复核 inode 防 TOCTOU。 */
async function readRegularUtf8File(
  root: string,
  targetPath: string,
  entryStat: Stats,
): Promise<{ content: string; bytes: Buffer; mtimeMs: number; mode: number; dev: number; ino: number; revision: string }> {
  if (!entryStat.isFile() || entryStat.isSymbolicLink()) {
    throw fileError('FILE_NOT_TEXT', '仅支持打开普通文本文件')
  }
  if (entryStat.size > FILE_MANAGER_MAX_BYTES) {
    throw fileError('FILE_TOO_LARGE', `文件超过 ${Math.floor(FILE_MANAGER_MAX_BYTES / 1024)} KiB 读写限制`)
  }
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(targetPath, flags)
  } catch (cause) {
    throw mapFsError(cause, '无法打开文件，请检查路径与系统权限')
  }
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.dev !== entryStat.dev || before.ino !== entryStat.ino) {
      throw fileError('INVALID_PATH', '文件路径在读取期间发生变化，请刷新后重试')
    }
    const real = await realpath(targetPath)
    if (real !== targetPath || !isPathWithinRoot(root, real)) {
      throw fileError('PATH_ESCAPE', '文件路径超出当前根目录范围')
    }
    if (before.size > FILE_MANAGER_MAX_BYTES) {
      throw fileError('FILE_TOO_LARGE', `文件超过 ${Math.floor(FILE_MANAGER_MAX_BYTES / 1024)} KiB 读写限制`)
    }
    const buffer = Buffer.alloc(FILE_MANAGER_MAX_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await handle.stat()
    if (
      length > FILE_MANAGER_MAX_BYTES ||
      length !== after.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      await realpath(targetPath) !== targetPath
    ) {
      throw fileError('INVALID_PATH', '文件在读取期间发生变化或超限，请刷新后重试')
    }
    const bytes = buffer.subarray(0, length)
    const content = bytes.toString('utf8')
    if (bytes.includes(0) || !Buffer.from(content, 'utf8').equals(bytes)) {
      throw fileError('FILE_NOT_TEXT', '此文件不是可编辑的 UTF-8 文本文件')
    }
    return {
      content,
      bytes,
      mtimeMs: after.mtimeMs,
      mode: after.mode & 0o7777,
      dev: after.dev,
      ino: after.ino,
      revision: hashBytes(bytes),
    }
  } finally {
    await handle.close()
  }
}

/** 懒加载列出单个目录的直属子项；完整展示普通目录/文件并将符号链接标为只读占位，不排除任何子目录。 */
export async function listDirectory(
  root: string,
  relativeDir: string,
): Promise<DirectoryListing> {
  const segments = normalizeRelativePath(relativeDir, { allowEmpty: true })
  const { targetPath, stat } = await walkExistingChain(root, segments)
  if (!stat?.isDirectory()) {
    throw fileError('INVALID_PATH', '目标路径不是目录')
  }
  const normalizedDir = segments.join('/')
  const rawItems: { name: string; relativePath: string; fullPath: string; kind: FileEntry['kind'] }[] = []
  let scanned = 0
  let truncated = false
  try {
    const dir = await opendir(targetPath)
    for await (const dirent of dir) {
      if (scanned >= MAX_LIST_SCANNED || rawItems.length >= MAX_LIST_ENTRIES) {
        truncated = true
        break
      }
      scanned += 1
      const kind: FileEntry['kind'] | null = dirent.isSymbolicLink()
        ? 'symlink'
        : dirent.isDirectory()
          ? 'directory'
          : dirent.isFile()
            ? 'file'
            : null
      if (!kind) continue
      const fullPath = path.join(targetPath, dirent.name)
      if (!isPathWithinRoot(root, fullPath)) continue
      const relativePath = normalizedDir ? `${normalizedDir}/${dirent.name}` : dirent.name
      rawItems.push({ name: dirent.name, relativePath, fullPath, kind })
    }
  } catch (cause) {
    throw mapFsError(cause, '无法读取目录内容，请检查权限')
  }

  const entries: FileEntry[] = []
  for (let start = 0; start < rawItems.length; start += STAT_CONCURRENCY) {
    const batch = rawItems.slice(start, start + STAT_CONCURRENCY)
    const resolved = await Promise.all(
      batch.map(async (item): Promise<FileEntry | null> => {
        try {
          const info = await lstat(item.fullPath)
          return {
            name: item.name,
            relativePath: item.relativePath,
            path: item.fullPath,
            kind: item.kind,
            ...(item.kind === 'file' ? { size: info.size } : {}),
            mtimeMs: info.mtimeMs,
          }
        } catch {
          return null
        }
      }),
    )
    for (const item of resolved) if (item) entries.push(item)
  }

  entries.sort(compareEntries)
  const parent = path.dirname(targetPath)
  return {
    root,
    relativePath: normalizedDir,
    directory: targetPath,
    parentDirectory: parent === targetPath ? null : parent,
    entries,
    truncated,
  }
}

/**
 * 跨多个根目录按文件名与相对路径搜索。
 * 单个根目录不可访问时记入 rootErrors，不中断其余可用根目录；跳过常见依赖和构建产物目录。
 */
export async function searchFiles(
  roots: readonly string[],
  initialErrors: readonly FileSearchRootError[],
  rawQuery: string,
  limit = SEARCH_DEFAULT_LIMIT,
  signal?: AbortSignal,
): Promise<FileSearchResult> {
  const query = rawQuery.trim()
  if (!query || query.length > 256) {
    throw fileError('INVALID_ARGUMENTS', '搜索词长度须在 1 到 256 个字符之间')
  }
  const maxResults = Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.floor(limit)))
  const tokens = query.replaceAll('\\', '/').toLowerCase().split(/\s+/).filter(Boolean)
  const primaryQuery = query.replaceAll('\\', '/').toLowerCase()
  const deadline = Date.now() + SEARCH_DEADLINE_MS

  const scored: { match: FileSearchMatch; score: number }[] = []
  const rootErrors: FileSearchRootError[] = [...initialErrors]
  let truncated = false

  for (const root of roots) {
    if (signal?.aborted) break
    if (Date.now() >= deadline) {
      truncated = true
      break
    }
    try {
      await assertRootClean(root)
    } catch (cause) {
      const err = cause as Error & { code?: string }
      rootErrors.push({ root, code: err.code ?? 'INVALID_PATH', message: err.message })
      continue
    }

    const queue = [root]
    let scanned = 0
    for (let index = 0; index < queue.length; index++) {
      if (signal?.aborted) break
      if (Date.now() >= deadline || scanned >= SEARCH_MAX_SCANNED_PER_ROOT) {
        truncated = true
        break
      }
      const current = queue[index]!
      try {
        if (await realpath(current) !== current) {
          truncated = true
          continue
        }
        const handle = await opendir(current)
        for await (const dirent of handle) {
          if (signal?.aborted) break
          if (++scanned > SEARCH_MAX_SCANNED_PER_ROOT || Date.now() >= deadline) {
            truncated = true
            break
          }
          if (dirent.isSymbolicLink() || (!dirent.isFile() && !dirent.isDirectory())) continue
          const isDir = dirent.isDirectory()
          if (isDir && SEARCH_SKIPPED_DIRECTORIES.has(dirent.name)) continue
          const fullPath = path.join(current, dirent.name)
          if (!isPathWithinRoot(root, fullPath)) continue
          const relativePath = path.relative(root, fullPath).split(path.sep).join('/')
          const lowerRelative = relativePath.toLowerCase()
          if (tokens.every((token) => lowerRelative.includes(token))) {
            scored.push({
              match: { root, name: dirent.name, relativePath, path: fullPath, kind: isDir ? 'directory' : 'file' },
              score: scoreSearchMatch(dirent.name.toLowerCase(), lowerRelative, primaryQuery, tokens),
            })
            if (scored.length >= maxResults * 4) {
              truncated = true
              break
            }
          }
          if (isDir) {
            if (queue.length < SEARCH_MAX_DIRS_PER_ROOT) queue.push(fullPath)
            else truncated = true
          }
        }
      } catch (cause) {
        if (index === 0) {
          const err = mapFsError(cause, '无法读取目录')
          rootErrors.push({ root, code: err.code, message: err.message })
        } else {
          truncated = true
        }
      }
      if (scored.length >= maxResults * 4) break
    }
  }

  scored.sort(
    (left, right) =>
      left.score - right.score ||
      left.match.relativePath.length - right.match.relativePath.length ||
      left.match.relativePath.localeCompare(right.match.relativePath, undefined, { numeric: true, sensitivity: 'base' }),
  )
  if (scored.length > maxResults) truncated = true
  return {
    query,
    matches: scored.slice(0, maxResults).map((item) => item.match),
    truncated,
    ...(rootErrors.length ? { rootErrors } : {}),
  }
}

/** 读取单文件 UTF-8 文本与 SHA-256 修订令牌；兼容 root 内的绝对路径、`~/` 路径或相对路径。 */
export async function readFileDocument(
  root: string,
  rawFilePath: string,
): Promise<FileDocument> {
  const relativePathInput = resolveInputRelativePath(root, rawFilePath)
  const segments = normalizeRelativePath(relativePathInput)
  const { targetPath, stat } = await walkExistingChain(root, segments)
  if (!stat) throw fileError('FILE_NOT_FOUND', '文件不存在或已被移动')
  const file = await readRegularUtf8File(root, targetPath, stat)
  return {
    root,
    relativePath: segments.join('/'),
    path: targetPath,
    content: file.content,
    format: /\.(md|markdown|mdown)$/i.test(targetPath) ? 'markdown' : 'text',
    bytes: file.bytes.length,
    mtimeMs: file.mtimeMs,
    revision: file.revision,
  }
}

/**
 * 新建或按单文件 ETag 乐观锁原子保存文本文件。
 * expectedRevision === null 时独占新建不覆盖；为修订串时核对单文件完整字节哈希后原子替换并保留原权限位。
 */
export async function writeFileDocument(
  root: string,
  rawFilePath: string,
  content: string,
  expectedRevision: string | null,
  options: { createParents?: boolean } = {},
): Promise<{ result: FileWriteResult; created: boolean }> {
  const payload = Buffer.from(content, 'utf8')
  if (payload.length > FILE_MANAGER_MAX_BYTES) {
    throw fileError('FILE_TOO_LARGE', `文件正文超过 ${Math.floor(FILE_MANAGER_MAX_BYTES / 1024)} KiB 上限`)
  }
  const segments = normalizeRelativePath(rawFilePath, { forCreation: expectedRevision === null })
  const relativePath = segments.join('/')
  const parentSegments = segments.slice(0, -1)
  const fileName = segments[segments.length - 1]!

  if (expectedRevision === null) {
    const parentDir = options.createParents
      ? await ensureParentDirectories(root, parentSegments)
      : (await walkExistingChain(root, parentSegments)).targetPath
    const targetPath = path.join(parentDir, fileName)
    if (!isPathWithinRoot(root, targetPath)) {
      throw fileError('PATH_ESCAPE', '目标路径超出当前根目录范围')
    }
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
    // 文本新建直接打开目标文件；写完前不允许上传替换这个仍在写入的 inode。
    const stat = await withFileCommit(async () => {
      let handle: Awaited<ReturnType<typeof open>>
      try {
        handle = await open(targetPath, flags, 0o666)
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code
        if (code === 'EEXIST') throw fileError('FILE_ALREADY_EXISTS', '目标文件或目录已存在', cause)
        throw mapFsError(cause, '无法创建文件，请检查目录权限')
      }
      try {
        await handle.writeFile(payload)
        await handle.sync()
        return await handle.stat()
      } finally {
        await handle.close()
      }
    })
    return {
      created: true,
      result: { root, relativePath, path: targetPath, bytes: payload.length, mtimeMs: stat.mtimeMs, revision: hashBytes(payload) },
    }
  }

  let targetPath: string
  let targetStat: Stats | null
  try {
    const walked = await walkExistingChain(root, segments, { allowMissingLeaf: true })
    targetPath = walked.targetPath
    targetStat = walked.stat
  } catch (cause) {
    if ((cause as { code?: string }).code === 'PARENT_DIRECTORY_NOT_FOUND') {
      throw resourceVersionConflict('文件所在目录已被删除或移动，本次保存未生效。')
    }
    throw cause
  }
  if (!targetStat) {
    throw resourceVersionConflict('文件已被外部删除或移动，本次保存未生效。')
  }
  const current = await readRegularUtf8File(root, targetPath, targetStat)
  if (current.revision !== expectedRevision) {
    throw resourceVersionConflict('文件已被外部或运行中的任务修改，本次保存未生效。请刷新最新内容后再合并。', current.revision)
  }

  const tempPath = path.join(path.dirname(targetPath), `.keiko-edit-${crypto.randomUUID()}.tmp`)
  let committed = false
  try {
    const tempHandle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      current.mode || 0o666,
    )
    try {
      await tempHandle.writeFile(payload)
      await tempHandle.sync()
    } finally {
      await tempHandle.close()
    }
    if (process.platform !== 'win32' && current.mode) {
      await chmod(tempPath, current.mode)
    }
    const outcome = await withFileCommit(async () => {
      const latestStat = await lstat(targetPath)
      if (
        latestStat.isSymbolicLink() ||
        !latestStat.isFile() ||
        latestStat.dev !== current.dev ||
        latestStat.ino !== current.ino ||
        latestStat.size !== current.bytes.length ||
        latestStat.mtimeMs !== current.mtimeMs
      ) {
        return { saved: false as const, stat: latestStat }
      }
      await rename(tempPath, targetPath)
      committed = true
      return { saved: true as const, stat: await lstat(targetPath) }
    })
    if (!outcome.saved) {
      let latestRevision: string | undefined
      try {
        latestRevision = (await readRegularUtf8File(root, targetPath, outcome.stat)).revision
      } catch {
        // 读取最新修订失败时不掩盖版本冲突事实。
      }
      throw resourceVersionConflict('文件在保存前被外部修改，本次保存未生效。请刷新最新内容后再合并。', latestRevision)
    }
    return {
      created: false,
      result: {
        root,
        relativePath,
        path: targetPath,
        bytes: payload.length,
        mtimeMs: outcome.stat.mtimeMs,
        revision: hashBytes(payload),
      },
    }
  } catch (cause) {
    if ((cause as { code?: string }).code === 'RESOURCE_VERSION_CONFLICT') throw cause
    throw mapFsError(cause, '保存文件失败，请检查磁盘空间与权限')
  } finally {
    if (!committed) {
      await unlink(tempPath).catch(() => undefined)
    }
  }
}

function normalizeUploadPath(raw: string, allowEmpty = false): string[] {
  if (raw.includes('\\') || raw.endsWith('/')) {
    throw fileError('INVALID_ARGUMENTS', '上传路径不能含反斜杠或空段')
  }
  const segments = normalizeRelativePath(raw, { allowEmpty, forCreation: true })
  if (process.platform === 'win32' && segments.some((segment) => WINDOWS_RESERVED_UPLOAD_NAME.test(segment))) {
    throw fileError('INVALID_ARGUMENTS', '上传路径包含系统保留名称')
  }
  return segments
}

async function uploadStat(targetPath: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(targetPath, { bigint: true })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
    return undefined
  }
}

async function uploadDirectory(root: string, segments: readonly string[]): Promise<{ path: string; stat: BigIntStats }> {
  const { targetPath, stat } = await walkExistingChain(root, segments).catch((cause: unknown) => {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'FILE_NOT_FOUND' || code === 'PARENT_DIRECTORY_NOT_FOUND') {
      throw fileError('DIRECTORY_NOT_FOUND', '上传目录不存在', cause)
    }
    throw cause
  })
  const current = await uploadStat(targetPath)
  if (!current) throw fileError('DIRECTORY_NOT_FOUND', '上传目录不存在')
  if (current.isSymbolicLink()) throw fileError('PATH_ESCAPE', '不能通过符号链接上传')
  if (!stat?.isDirectory() || !current.isDirectory()) throw fileError('INVALID_PATH', '上传目标不是目录')
  if (stat.dev !== Number(current.dev) || stat.ino !== Number(current.ino)) {
    throw fileError('INVALID_PATH', '上传目录已变化，请刷新后重试')
  }
  return { path: targetPath, stat: current }
}

function sameUploadEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/** 上传版本只标识目标路径和元数据快照，不读取旧文件，也不与文本 ETag 互用。 */
function uploadRevision(targetPath: string, parent: BigIntStats, stat: BigIntStats): string {
  const snapshot = [
    targetPath, parent.dev, parent.ino,
    stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs,
  ].join('\0')
  return `upload-${crypto.createHash('sha256').update(snapshot).digest('hex')}`
}

function assertUploadPrecondition(
  targetPath: string,
  parent: BigIntStats,
  current: BigIntStats | undefined,
  expected: string | null,
): void {
  if (current?.isSymbolicLink()) throw fileError('PATH_ESCAPE', '不能覆盖符号链接')
  if (current && !current.isFile()) throw fileError('FILE_ALREADY_EXISTS', '同名目标不是可覆盖的普通文件')
  const revision = current && uploadRevision(targetPath, parent, current)
  if (expected === null) {
    if (revision) {
      throw Object.assign(fileError('FILE_ALREADY_EXISTS', '已存在同名文件'), { currentRevision: revision })
    }
  } else if (revision !== expected) {
    throw resourceVersionConflict('文件已被修改、移动或删除，本次上传未覆盖该文件', revision)
  }
}

/** 原样提交单个文件：只补齐文件自己的子目录，完整暂存后再按版本发布；取消不回滚已发布文件。 */
export async function uploadFile(
  input: FileUploadInput,
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<FileUploadResult> {
  if (bytes.length > FILE_MANAGER_UPLOAD_MAX_BYTES) {
    throw fileError('UPLOAD_TOO_LARGE', getGatewayHttpError('UPLOAD_TOO_LARGE').message)
  }
  const directorySegments = normalizeUploadPath(input.directory ?? '', true)
  const fileSegments = normalizeUploadPath(input.path)
  const relativePath = [...directorySegments, ...fileSegments].join('/')
  if (relativePath.length > 4096) throw fileError('INVALID_ARGUMENTS', '上传路径超过长度限制')
  const nestedSegments = fileSegments.slice(0, -1)
  const parentSegments = [...directorySegments, ...nestedSegments]
  const name = fileSegments[fileSegments.length - 1]!
  const overwritten = input.expectedRevision !== null
  signal?.throwIfAborted()

  try {
    // 根行可能来自真实路径回显；不能把目录名末尾的空格裁成另一个宿主目录。
    const root = await resolveFileManagerRoot(input.root, { preserveWhitespace: true })
    const selected = await uploadDirectory(root, directorySegments)
    if (!overwritten && nestedSegments.length) {
      await ensureParentDirectories(root, nestedSegments, { baseDirectory: selected.path, signal })
    }
    const parent = nestedSegments.length ? await uploadDirectory(root, parentSegments) : selected
    const targetPath = path.join(parent.path, name)
    if (!isPathWithinRoot(selected.path, targetPath)) throw fileError('PATH_ESCAPE', '上传路径超出所选目录')
    const current = await uploadStat(targetPath)
    assertUploadPrecondition(targetPath, parent.stat, current, input.expectedRevision)

    const verifyDirectories = async () => {
      const latestSelected = await uploadDirectory(root, directorySegments)
      const latestParent = nestedSegments.length ? await uploadDirectory(root, parentSegments) : latestSelected
      if (!sameUploadEntry(selected.stat, latestSelected.stat) || !sameUploadEntry(parent.stat, latestParent.stat)) {
        if (overwritten) throw resourceVersionConflict('上传目录已变化，本次上传未覆盖该文件')
        throw fileError('INVALID_PATH', '上传目录已变化，请刷新后重试')
      }
    }
    const tempPath = path.join(parent.path, `.keiko-upload-${crypto.randomUUID()}.tmp`)
    let ownedTemp: BigIntStats | undefined
    let renamed = false
    try {
      await verifyDirectories()
      signal?.throwIfAborted()
      const handle = await open(tempPath, UPLOAD_OPEN_FLAGS, 0o600)
      let staged: BigIntStats
      try {
        ownedTemp = await handle.stat({ bigint: true })
        signal?.throwIfAborted()
        await handle.writeFile(bytes)
        if (current && process.platform !== 'win32') await handle.chmod(Number(current.mode & 0o777n))
        await handle.sync()
        staged = await handle.stat({ bigint: true })
      } finally {
        await handle.close()
      }

      await withFileCommit(async () => {
        signal?.throwIfAborted()
        await verifyDirectories()
        const liveTemp = await uploadStat(tempPath)
        if (!liveTemp?.isFile() || !sameUploadEntry(staged, liveTemp) || liveTemp.size !== BigInt(bytes.length)
          || liveTemp.mtimeNs !== staged.mtimeNs || liveTemp.ctimeNs !== staged.ctimeNs) {
          throw fileError('INVALID_PATH', '上传暂存文件已变化，未提交')
        }
        const latest = await uploadStat(targetPath)
        assertUploadPrecondition(targetPath, parent.stat, latest, input.expectedRevision)
        signal?.throwIfAborted()
        if (overwritten) {
          await rename(tempPath, targetPath)
          renamed = true
          return
        }
        try {
          // link 在目标已存在时原子失败；不能用可能覆盖目标的 rename 降级。
          await link(tempPath, targetPath)
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code
          if (code === 'EEXIST') {
            assertUploadPrecondition(targetPath, parent.stat, await uploadStat(targetPath), null)
            throw fileError('FILE_ALREADY_EXISTS', '目标名称刚被占用，请刷新后重试', cause)
          }
          if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EXDEV') {
            throw fileError('INVALID_PATH', '目标磁盘不支持安全新建文件，请选择其他位置', cause)
          }
          throw cause
        }
      })
      return {
        name,
        relativePath,
        path: targetPath,
        kind: 'file',
        size: bytes.length,
        mtimeMs: Number(staged.mtimeNs) / 1e6,
        overwritten,
      }
    } finally {
      if (ownedTemp && !renamed) {
        try {
          await verifyDirectories()
          const remaining = await uploadStat(tempPath)
          if (remaining?.isFile() && sameUploadEntry(ownedTemp, remaining)) await unlink(tempPath)
        } catch {
          // 仅清理仍可确认归属的暂存文件；清理失败不改变发布结果或掩盖原始失败。
        }
      }
    }
  } catch (cause) {
    signal?.throwIfAborted()
    const error = mapFsError(cause, '上传文件未保存，请检查磁盘空间、权限或目标位置')
    if (overwritten && ['FILE_NOT_FOUND', 'DIRECTORY_NOT_FOUND', 'PARENT_DIRECTORY_NOT_FOUND'].includes(error.code)) {
      throw resourceVersionConflict('文件或所在目录已被移动或删除，本次上传未覆盖该文件')
    }
    throw error
  }
}

/** 在指定根目录下新建目录（支持嵌套路径），禁止覆盖已有文件、目录或符号链接。 */
export async function createDirectoryEntry(
  root: string,
  rawDirPath: string,
): Promise<FileEntry> {
  const segments = normalizeRelativePath(rawDirPath, { forCreation: true })
  const relativePath = segments.join('/')
  const parentDir = await ensureParentDirectories(root, segments.slice(0, -1))
  const name = segments[segments.length - 1]!
  const targetPath = path.join(parentDir, name)
  if (!isPathWithinRoot(root, targetPath)) {
    throw fileError('PATH_ESCAPE', '目标路径超出当前根目录范围')
  }
  try {
    await mkdir(targetPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
      throw fileError('FILE_ALREADY_EXISTS', '目标文件或目录已存在', cause)
    }
    throw mapFsError(cause, '无法创建文件夹，请检查权限')
  }
  const stat = await lstat(targetPath)
  return {
    name,
    relativePath,
    path: targetPath,
    kind: 'directory',
    mtimeMs: stat.mtimeMs,
  }
}

/**
 * 重命名或移动文件/目录；不覆盖已有目标。
 * rawSourcePath 为空字符串时表示重命名/移动当前根目录本身；兼容 macOS / Windows 纯大小写重命名。
 */
export async function renameFileEntry(
  root: string,
  rawSourcePath: string,
  rawTargetPath: string,
): Promise<RenameFileEntryResult> {
  if (typeof rawSourcePath === 'string' && rawSourcePath.trim() === '') {
    return renameRootDirectory(root, rawTargetPath)
  }

  const sourceSegments = normalizeRelativePath(rawSourcePath)
  const targetSegments = normalizeRelativePath(rawTargetPath, { forCreation: true })
  const oldRelativePath = sourceSegments.join('/')
  const relativePath = targetSegments.join('/')
  const { targetPath: sourcePath, stat: sourceStat } = await walkExistingChain(root, sourceSegments)
  if (!sourceStat) throw fileError('FILE_NOT_FOUND', '源文件或目录不存在')
  const kind: 'file' | 'directory' = sourceStat.isDirectory() ? 'directory' : sourceStat.isFile() ? 'file' : (() => {
    throw fileError('INVALID_PATH', '仅支持重命名普通文件或文件夹')
  })()

  if (kind === 'directory' && relativePath.startsWith(`${oldRelativePath}/`)) {
    throw fileError('INVALID_ARGUMENTS', '不能将文件夹移动到其自身子目录中')
  }

  const { targetPath: targetParentPath, stat: parentStat } = await walkExistingChain(
    root,
    targetSegments.slice(0, -1),
  )
  if (!parentStat?.isDirectory()) {
    throw fileError('PARENT_DIRECTORY_NOT_FOUND', '目标父目录不存在')
  }
  const name = targetSegments[targetSegments.length - 1]!
  const targetPath = path.join(targetParentPath, name)
  if (!isPathWithinRoot(root, targetPath)) {
    throw fileError('PATH_ESCAPE', '目标路径超出当前根目录范围')
  }

  if (oldRelativePath === relativePath) {
    return { root, oldRelativePath, oldPath: sourcePath, relativePath, path: targetPath, name, kind }
  }

  await performSafeRename(sourcePath, sourceStat, targetPath, oldRelativePath.toLowerCase() === relativePath.toLowerCase())
  return { root, oldRelativePath, oldPath: sourcePath, relativePath, path: targetPath, name, kind }
}

/** 重命名或移动当前挂载的根目录本身（操作系统文件系统根目录除外）。 */
async function renameRootDirectory(root: string, rawTargetPath: string): Promise<RenameFileEntryResult> {
  await assertRootClean(root)
  const sourceStat = await lstat(root)
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw fileError('DIRECTORY_NOT_FOUND', '根目录不可用')
  }
  const parentDir = path.dirname(root)
  if (parentDir === root) {
    throw fileError('INVALID_ARGUMENTS', '文件系统根目录不能重命名')
  }
  if (typeof rawTargetPath !== 'string' || !rawTargetPath.trim() || rawTargetPath.length > 4096 || /[\u0000-\u001f\u007f]/.test(rawTargetPath)) {
    throw fileError('INVALID_ARGUMENTS', '目标路径包含非法字符或超过长度限制')
  }

  const trimmed = rawTargetPath.trim()
  const expanded = expandTilde(trimmed)
  let targetPath: string
  let name: string

  if (path.isAbsolute(expanded)) {
    const parsedRoot = path.parse(expanded).root
    const cleaned = expanded === parsedRoot ? expanded : expanded.replace(/[\\/]+$/, '')
    if (path.dirname(cleaned) === cleaned) {
      throw fileError('INVALID_ARGUMENTS', '不能重命名为文件系统根目录')
    }
    name = path.basename(cleaned)
    validateFileNameSegment(name, true)
    let resolvedParent: string
    try {
      resolvedParent = await realpath(path.dirname(cleaned))
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw fileError('PARENT_DIRECTORY_NOT_FOUND', '目标父目录不存在', cause)
      }
      throw mapFsError(cause, '无法访问目标父目录')
    }
    const parentStat = await lstat(resolvedParent)
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw fileError('PARENT_DIRECTORY_NOT_FOUND', '目标父目录不可用')
    }
    targetPath = path.join(resolvedParent, name)
  } else {
    const segments = normalizeRelativePath(trimmed, { forCreation: true })
    if (segments.length !== 1) {
      throw fileError('INVALID_ARGUMENTS', '重命名根目录时请填写单个目录名或目标绝对路径')
    }
    name = segments[0]!
    targetPath = path.join(parentDir, name)
  }

  if (targetPath === root) {
    return { root, oldRelativePath: '', oldPath: root, relativePath: '', path: root, name: path.basename(root), kind: 'directory' }
  }

  const isCaseOnlyCandidate = path.dirname(targetPath) === parentDir && targetPath.toLowerCase() === root.toLowerCase()
  if (!isCaseOnlyCandidate && isPathWithinRoot(root, targetPath)) {
    throw fileError('INVALID_ARGUMENTS', '不能将文件夹移动到其自身子目录中')
  }

  await performSafeRename(root, sourceStat, targetPath, isCaseOnlyCandidate)
  return { root: targetPath, oldRelativePath: '', oldPath: root, relativePath: '', path: targetPath, name, kind: 'directory' }
}

/** 执行不覆盖已有目标的重命名，并兼容大小写不敏感文件系统上的纯大小写重命名。 */
async function performSafeRename(
  sourcePath: string,
  sourceStat: Stats,
  targetPath: string,
  isCaseOnlyCandidate: boolean,
): Promise<void> {
  let existingTarget: Stats | null = null
  try {
    existingTarget = await lstat(targetPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw mapFsError(cause, '无法检查目标路径')
  }

  const isCaseOnlyRename = Boolean(
    existingTarget &&
    existingTarget.dev === sourceStat.dev &&
    existingTarget.ino === sourceStat.ino &&
    isCaseOnlyCandidate,
  )
  if (existingTarget && !isCaseOnlyRename) {
    throw fileError('FILE_ALREADY_EXISTS', '目标名称已被其他文件或文件夹占用')
  }

  try {
    if (isCaseOnlyRename) {
      const bridgePath = path.join(path.dirname(sourcePath), `.keiko-rename-${crypto.randomUUID()}`)
      await rename(sourcePath, bridgePath)
      try {
        await rename(bridgePath, targetPath)
      } catch (cause) {
        await rename(bridgePath, sourcePath).catch(() => undefined)
        throw cause
      }
    } else {
      await rename(sourcePath, targetPath)
    }
  } catch (cause) {
    throw mapFsError(cause, '重命名失败，请检查权限或文件占用状态')
  }
}

/**
 * 删除指定根目录内的普通文件或目录；rawTargetPath 为空字符串时表示删除当前根目录本身。
 * 非空目录未显式确认 recursive 时返回 DIRECTORY_NOT_EMPTY。
 */
export async function deleteFileEntry(
  root: string,
  rawTargetPath: string,
  options: { recursive?: boolean; expectedRevision?: string } = {},
): Promise<DeleteFileEntryResult> {
  if (typeof rawTargetPath === 'string' && rawTargetPath.trim() === '') {
    await assertRootClean(root)
    if (path.dirname(root) === root) {
      throw fileError('INVALID_ARGUMENTS', '不能删除文件系统根目录')
    }
    const nonEmpty = await isDirectoryNonEmpty(root)
    if (nonEmpty && !options.recursive) {
      throw fileError('DIRECTORY_NOT_EMPTY', '目录非空，请确认后递归删除')
    }
    try {
      if (nonEmpty) await rm(root, { recursive: true, force: false })
      else await rmdir(root)
    } catch (cause) {
      throw mapFsError(cause, '删除文件夹失败，请检查权限或文件占用状态')
    }
    return { root, relativePath: '', path: root, kind: 'directory' }
  }

  const segments = normalizeRelativePath(rawTargetPath)
  const relativePath = segments.join('/')
  const { targetPath, stat } = await walkExistingChain(root, segments)
  if (!stat) throw fileError('FILE_NOT_FOUND', '目标文件或目录不存在')

  if (stat.isFile()) {
    if (options.expectedRevision !== undefined) {
      const current = await readRegularUtf8File(root, targetPath, stat)
      if (current.revision !== options.expectedRevision) {
        throw resourceVersionConflict('文件已被外部修改，本次删除未生效。请刷新确认后重试。', current.revision)
      }
    }
    try {
      await unlink(targetPath)
    } catch (cause) {
      throw mapFsError(cause, '删除文件失败，请检查权限')
    }
    return { root, relativePath, path: targetPath, kind: 'file' }
  }

  if (stat.isDirectory()) {
    const nonEmpty = await isDirectoryNonEmpty(targetPath)
    if (nonEmpty && !options.recursive) {
      throw fileError('DIRECTORY_NOT_EMPTY', '目录非空，请确认后递归删除')
    }
    try {
      if (nonEmpty) await rm(targetPath, { recursive: true, force: false })
      else await rmdir(targetPath)
    } catch (cause) {
      throw mapFsError(cause, '删除文件夹失败，请检查权限或文件占用状态')
    }
    return { root, relativePath, path: targetPath, kind: 'directory' }
  }

  throw fileError('INVALID_PATH', '仅支持删除普通文件或文件夹')
}


async function isDirectoryNonEmpty(directory: string): Promise<boolean> {
  const dir = await opendir(directory)
  try {
    const first = await dir.read()
    return first !== null
  } finally {
    await dir.close()
  }
}

function resolveInputRelativePath(root: string, rawFilePath: string): string {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim() || rawFilePath.length > 8192 || rawFilePath.includes('\0')) {
    throw fileError('INVALID_ARGUMENTS', '文件路径不合法')
  }
  const expanded = expandTilde(rawFilePath.trim())
  if (path.isAbsolute(expanded)) {
    const resolved = path.resolve(expanded)
    if (!isPathWithinRoot(root, resolved)) {
      throw fileError('PATH_ESCAPE', '文件不在所选根目录内')
    }
    const rel = path.relative(root, resolved).split(path.sep).join('/')
    if (!rel) throw fileError('INVALID_PATH', '目标路径是目录而非文件')
    return rel
  }
  return rawFilePath.trim()
}

function compareEntries(left: FileEntry, right: FileEntry): number {
  const rank = (kind: FileEntry['kind']) => (kind === 'directory' ? 0 : kind === 'file' ? 1 : 2)
  return rank(left.kind) - rank(right.kind) || left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
}

function scoreSearchMatch(
  lowerName: string,
  lowerRelative: string,
  primaryQuery: string,
  tokens: readonly string[],
): number {
  if (lowerName === primaryQuery) return 0
  if (lowerName.startsWith(primaryQuery)) return 1
  if (lowerName.includes(primaryQuery)) return 2
  if (tokens.length > 1 && tokens.every((token) => lowerName.includes(token))) return 2
  if (lowerRelative.startsWith(primaryQuery)) return 3
  if (tokens.some((token) => lowerName.includes(token))) return 3
  return 4
}

function mapFsError(cause: unknown, fallbackMessage: string): Error & { code: string } {
  const existing = cause as Error & { code?: string }
  if (
    existing.code &&
    [
      'INVALID_ARGUMENTS',
      'INVALID_PATH',
      'PATH_ESCAPE',
      'PATH_FORBIDDEN',
      'DIRECTORY_NOT_FOUND',
      'FILE_NOT_FOUND',
      'PARENT_DIRECTORY_NOT_FOUND',
      'FILE_ALREADY_EXISTS',
      'FILE_TOO_LARGE',
      'UPLOAD_TOO_LARGE',
      'FILE_NOT_TEXT',
      'DIRECTORY_NOT_EMPTY',
      'RESOURCE_VERSION_CONFLICT',
    ].includes(existing.code)
  ) {
    return existing as Error & { code: string }
  }
  const errno = (cause as NodeJS.ErrnoException).code
  if (errno === 'ENOENT') return fileError('FILE_NOT_FOUND', '文件或目录不存在', cause)
  if (errno === 'ENOTDIR') return fileError('INVALID_PATH', '路径中的节点不是目录', cause)
  if (errno === 'EEXIST') return fileError('FILE_ALREADY_EXISTS', '目标文件或目录已存在', cause)
  if (errno === 'EACCES' || errno === 'EPERM' || errno === 'EROFS') {
    return fileError('PATH_FORBIDDEN', '服务账号无权操作该路径或文件系统为只读', cause)
  }
  if (errno === 'EBUSY' || errno === 'ENOTEMPTY') {
    return fileError('DIRECTORY_NOT_EMPTY', '目录正在被占用或非空，无法完成操作', cause)
  }
  return fileError('INVALID_PATH', fallbackMessage, cause)
}
