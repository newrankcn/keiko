import fs from 'node:fs'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw, inflateRawSync } from 'node:zlib'
import { executeResourceCommand } from '../resource-command.js'
import { BrowserAccessError } from './access.js'

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const MAX_EOCD_SEARCH_BYTES = 22 + 65535
const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
const MAX_SYMLINK_TARGET_BYTES = 4096

/** 单个受管浏览器压缩包的展开硬上限，防止异常包或 Zip Bomb 耗尽磁盘。 */
export const BROWSER_ARCHIVE_MAX_ENTRIES = 20_000
export const BROWSER_ARCHIVE_MAX_BYTES = 1536 * 1024 * 1024

export interface ExtractBrowserArchiveOptions {
  readonly signal?: AbortSignal
  readonly maxEntries?: number
  readonly maxBytes?: number
}

interface ZipEntry {
  readonly name: string
  readonly kind: 'directory' | 'file' | 'symlink'
  readonly method: 0 | 8
  readonly crc: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
  readonly executable: boolean
}

function installFailed(): BrowserAccessError {
  return new BrowserAccessError('BROWSER_INSTALL_FAILED')
}

function readExact(fd: number, position: number, length: number, fileSize: number): Buffer {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > fileSize) {
    throw installFailed()
  }
  const buffer = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const chunk = fs.readSync(fd, buffer, read, length - read, position + read)
    if (chunk <= 0) throw installFailed()
    read += chunk
  }
  return buffer
}

/** 在已校验的 Chrome DEB 中按 ar 成员边界定位数据包，不读取或执行维护脚本。 */
function chromeDataRange(archive: string): { start: number; end: number } {
  const fd = fs.openSync(archive, 'r')
  try {
    const size = fs.fstatSync(fd).size
    if (readExact(fd, 0, 8, size).toString('ascii') !== '!<arch>\n') throw installFailed()
    let offset = 8
    for (const expected of ['debian-binary', 'control.tar.xz', 'data.tar.xz']) {
      const header = readExact(fd, offset, 60, size)
      const name = header.toString('ascii', 0, 16).trimEnd().replace(/\/$/, '')
      const length = Number(header.toString('ascii', 48, 58).trim())
      const start = offset + 60
      if (name !== expected || header[58] !== 0x60 || header[59] !== 0x0a
        || !Number.isSafeInteger(length) || length <= 0 || start + length > size) {
        throw installFailed()
      }
      if (name === 'data.tar.xz') return { start, end: start + length - 1 }
      offset = start + length + (length % 2)
    }
    throw installFailed()
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 仅供安装器在大小与锁定 SHA-256 均通过后调用。仅展开 Chrome 私有目录，
 * 排除系统链接与配置；取消时等 tar 进程组退出再由安装器清理暂存目录。
 */
export async function extractBrowserDeb(archive: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const range = chromeDataRange(archive)
  const payload = path.join(path.dirname(archive), 'data.tar.xz')
  await pipeline(fs.createReadStream(archive, range), fs.createWriteStream(payload, { flags: 'wx', mode: 0o600 }), { signal })
  fs.mkdirSync(destination, { mode: 0o700 })
  await executeResourceCommand('/usr/bin/tar', [
    '-xJf', payload, '--no-same-owner', '--no-same-permissions', '-C', destination, './opt/google/chrome',
  ], { signal, timeout: 120_000 })
  // 用户目录中的沙箱助手不应继承系统安装包的 setuid 位。
  const sandbox = path.join(destination, 'opt/google/chrome/chrome-sandbox')
  if (!fs.lstatSync(sandbox).isFile()) throw installFailed()
  fs.chmodSync(sandbox, 0o755)
}

function readUInt64LE(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw installFailed()
  return Number(value)
}

/** 校验并规范化归档内相对路径；拒绝绝对路径、反斜杠、控制字符与路径穿越段。 */
function normalizeEntryPath(rawName: string): { readonly name: string; readonly trailingSlash: boolean } {
  if (!rawName || rawName.length > 4096 || rawName.includes('\0') || rawName.includes('\\')) throw installFailed()
  const trailingSlash = rawName.endsWith('/')
  const stripped = trailingSlash ? rawName.replace(/\/+$/, '') : rawName
  if (!stripped || stripped.startsWith('/') || /^[A-Za-z]:/.test(stripped)) throw installFailed()
  const segments = stripped.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || /[\u0000-\u001f\u007f]/.test(segment)) {
      throw installFailed()
    }
  }
  return { name: segments.join('/'), trailingSlash }
}

function findEocd(fd: number, fileSize: number): { readonly offset: number; readonly buffer: Buffer } {
  if (fileSize < 22) throw installFailed()
  const windowSize = Math.min(fileSize, MAX_EOCD_SEARCH_BYTES)
  const windowStart = fileSize - windowSize
  const tail = readExact(fd, windowStart, windowSize, fileSize)
  for (let index = windowSize - 22; index >= 0; index--) {
    if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue
    const commentLength = tail.readUInt16LE(index + 20)
    if (index + 22 + commentLength === windowSize) {
      return { offset: windowStart + index, buffer: tail.subarray(index, index + 22) }
    }
  }
  throw installFailed()
}

function readCentralDirectoryBounds(fd: number, fileSize: number): {
  readonly entryCount: number
  readonly cdSize: number
  readonly cdOffset: number
} {
  const eocd = findEocd(fd, fileSize)
  const disk = eocd.buffer.readUInt16LE(4)
  const cdDisk = eocd.buffer.readUInt16LE(6)
  if ((disk !== 0 && disk !== 0xffff) || (cdDisk !== 0 && cdDisk !== 0xffff)) throw installFailed()
  let entryCount = eocd.buffer.readUInt16LE(10)
  let cdSize = eocd.buffer.readUInt32LE(12)
  let cdOffset = eocd.buffer.readUInt32LE(16)
  if (entryCount !== 0xffff && cdSize !== 0xffffffff && cdOffset !== 0xffffffff) {
    return { entryCount, cdSize, cdOffset }
  }
  if (eocd.offset < 20) throw installFailed()
  const locator = readExact(fd, eocd.offset - 20, 20, fileSize)
  if (locator.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIGNATURE) throw installFailed()
  if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) > 1) throw installFailed()
  const zip64Offset = readUInt64LE(locator, 8)
  const zip64 = readExact(fd, zip64Offset, 56, fileSize)
  if (zip64.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) throw installFailed()
  if (zip64.readUInt32LE(16) !== 0 || zip64.readUInt32LE(20) !== 0) throw installFailed()
  entryCount = readUInt64LE(zip64, 32)
  cdSize = readUInt64LE(zip64, 40)
  cdOffset = readUInt64LE(zip64, 48)
  return { entryCount, cdSize, cdOffset }
}

function parseZip64Extra(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needLocalOffset: boolean,
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } {
  for (let offset = 0; offset + 4 <= extra.length;) {
    const headerId = extra.readUInt16LE(offset)
    const size = extra.readUInt16LE(offset + 2)
    offset += 4
    if (offset + size > extra.length) throw installFailed()
    if (headerId === 0x0001) {
      let cursor = offset
      const result: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {}
      if (needUncompressed) {
        if (cursor + 8 > offset + size) throw installFailed()
        result.uncompressedSize = readUInt64LE(extra, cursor)
        cursor += 8
      }
      if (needCompressed) {
        if (cursor + 8 > offset + size) throw installFailed()
        result.compressedSize = readUInt64LE(extra, cursor)
        cursor += 8
      }
      if (needLocalOffset) {
        if (cursor + 8 > offset + size) throw installFailed()
        result.localHeaderOffset = readUInt64LE(extra, cursor)
      }
      return result
    }
    offset += size
  }
  throw installFailed()
}

function parseEntries(fd: number, fileSize: number, maxEntries: number, maxBytes: number): ZipEntry[] {
  const { entryCount, cdSize, cdOffset } = readCentralDirectoryBounds(fd, fileSize)
  if (entryCount <= 0 || entryCount > maxEntries || cdOffset + cdSize > fileSize) throw installFailed()
  const cd = readExact(fd, cdOffset, cdSize, fileSize)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const entries: ZipEntry[] = []
  const seen = new Map<string, { readonly name: string; readonly kind: ZipEntry['kind'] }>()
  let totalUncompressed = 0
  let offset = 0

  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== CENTRAL_HEADER_SIGNATURE) throw installFailed()
    const versionMadeBy = cd.readUInt16LE(offset + 4)
    const flags = cd.readUInt16LE(offset + 8)
    const method = cd.readUInt16LE(offset + 10)
    const crc = cd.readUInt32LE(offset + 16)
    let compressedSize = cd.readUInt32LE(offset + 20)
    let uncompressedSize = cd.readUInt32LE(offset + 24)
    const nameLen = cd.readUInt16LE(offset + 28)
    const extraLen = cd.readUInt16LE(offset + 30)
    const commentLen = cd.readUInt16LE(offset + 32)
    const externalAttr = cd.readUInt32LE(offset + 38)
    let localHeaderOffset = cd.readUInt32LE(offset + 42)
    if ((flags & 0x1) !== 0 || (method !== 0 && method !== 8)) throw installFailed()
    const entryEnd = offset + 46 + nameLen + extraLen + commentLen
    if (entryEnd > cd.length) throw installFailed()

    let decodedName: string
    try {
      decodedName = decoder.decode(cd.subarray(offset + 46, offset + 46 + nameLen))
    } catch {
      throw installFailed()
    }
    const { name, trailingSlash } = normalizeEntryPath(decodedName)

    const needUncompressed = uncompressedSize === 0xffffffff
    const needCompressed = compressedSize === 0xffffffff
    const needLocalOffset = localHeaderOffset === 0xffffffff
    if (needUncompressed || needCompressed || needLocalOffset) {
      const extra = cd.subarray(offset + 46 + nameLen, offset + 46 + nameLen + extraLen)
      const parsed = parseZip64Extra(extra, needUncompressed, needCompressed, needLocalOffset)
      if (parsed.uncompressedSize !== undefined) uncompressedSize = parsed.uncompressedSize
      if (parsed.compressedSize !== undefined) compressedSize = parsed.compressedSize
      if (parsed.localHeaderOffset !== undefined) localHeaderOffset = parsed.localHeaderOffset
    }

    const isUnix = (versionMadeBy >>> 8) === 3
    const unixMode = isUnix ? (externalAttr >>> 16) : 0
    const fileType = unixMode & S_IFMT
    let kind: ZipEntry['kind']
    if (trailingSlash || fileType === S_IFDIR) {
      kind = 'directory'
    } else if (fileType === S_IFLNK) {
      kind = 'symlink'
    } else if (fileType === 0 || fileType === S_IFREG) {
      kind = 'file'
    } else {
      throw installFailed()
    }

    if (kind === 'directory' && uncompressedSize !== 0) throw installFailed()
    if (kind === 'symlink' && uncompressedSize > MAX_SYMLINK_TARGET_BYTES) throw installFailed()

    totalUncompressed += uncompressedSize
    if (totalUncompressed > maxBytes) throw installFailed()

    const lower = name.toLowerCase()
    const previous = seen.get(lower)
    if (previous) {
      if (previous.name !== name || previous.kind !== 'directory' || kind !== 'directory') throw installFailed()
      offset = entryEnd
      continue
    }
    seen.set(lower, { name, kind })
    entries.push({
      name,
      kind,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      executable: kind === 'file' && isUnix && (unixMode & 0o111) !== 0,
    })
    offset = entryEnd
  }

  // 确认没有任何普通文件或符号链接与另一条目的父目录同名冲突。
  for (const entry of entries) {
    for (let parent = path.posix.dirname(entry.name); parent !== '.'; parent = path.posix.dirname(parent)) {
      const existing = seen.get(parent.toLowerCase())
      if (existing && (existing.name !== parent || existing.kind !== 'directory')) throw installFailed()
    }
  }
  return entries
}

function resolveDataOffset(fd: number, entry: ZipEntry, fileSize: number): number {
  const local = readExact(fd, entry.localHeaderOffset, 30, fileSize)
  if (local.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) throw installFailed()
  const localMethod = local.readUInt16LE(8)
  if (localMethod !== entry.method) throw installFailed()
  const nameLen = local.readUInt16LE(26)
  const extraLen = local.readUInt16LE(28)
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen
  if (dataOffset + entry.compressedSize > fileSize) throw installFailed()
  return dataOffset
}

function readSmallEntryBytes(fd: number, entry: ZipEntry, fileSize: number): Buffer {
  const dataOffset = resolveDataOffset(fd, entry, fileSize)
  const raw = readExact(fd, dataOffset, entry.compressedSize, fileSize)
  const data = entry.method === 0
    ? raw
    : inflateRawSync(raw, { maxOutputLength: Math.max(entry.uncompressedSize, 1) })
  if (data.length !== entry.uncompressedSize) throw installFailed()
  if ((crc32(data) >>> 0) !== entry.crc) throw installFailed()
  return data
}

async function extractFileEntry(
  archivePath: string,
  fd: number,
  entry: ZipEntry,
  fileSize: number,
  targetPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const dataOffset = resolveDataOffset(fd, entry, fileSize)
  const mode = entry.executable ? 0o755 : 0o644
  if (entry.compressedSize === 0) {
    if (entry.uncompressedSize !== 0 || entry.crc !== 0) throw installFailed()
    const out = fs.openSync(targetPath, 'wx', mode)
    fs.closeSync(out)
    return
  }

  let actualBytes = 0
  let actualCrc = 0
  const verifier = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      actualBytes += chunk.length
      if (actualBytes > entry.uncompressedSize) {
        callback(installFailed())
        return
      }
      actualCrc = crc32(chunk, actualCrc)
      callback(null, chunk)
    },
  })

  const outFd = fs.openSync(targetPath, 'wx', mode)
  const output = fs.createWriteStream(targetPath, { fd: outFd, autoClose: true })
  const input = fs.createReadStream(archivePath, {
    start: dataOffset,
    end: dataOffset + entry.compressedSize - 1,
    highWaterMark: 256 * 1024,
  })

  try {
    if (entry.method === 0) {
      await pipeline(input, verifier, output, { signal })
    } else {
      await pipeline(input, createInflateRaw(), verifier, output, { signal })
    }
    if (actualBytes !== entry.uncompressedSize || (actualCrc >>> 0) !== entry.crc) {
      throw installFailed()
    }
    fs.chmodSync(targetPath, mode)
  } catch (error) {
    fs.rmSync(targetPath, { force: true })
    signal?.throwIfAborted()
    throw error instanceof BrowserAccessError ? error : installFailed()
  }
}

function ensureSafeDirectory(rootReal: string, relativeDir: string): void {
  if (!relativeDir || relativeDir === '.') return
  let current = rootReal
  for (const segment of relativeDir.split('/')) {
    current = path.join(current, segment)
    try {
      const status = fs.lstatSync(current)
      if (!status.isDirectory() || status.isSymbolicLink()) throw installFailed()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      fs.mkdirSync(current, { mode: 0o700 })
    }
  }
}

function assertInsideRoot(rootReal: string, candidate: string): void {
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    throw installFailed()
  }
}

/**
 * 安全解压受管浏览器 ZIP 归档到空目标目录，不依赖宿主机外部 unzip 命令。
 * 校验 CRC-32、展开体积/条目上限与路径穿越；允许 macOS .app 必需的归档内相对符号链接，
 * 并拒绝任何绝对路径或逃逸出目标根目录的链接。
 *
 * @throws {BrowserAccessError} 归档损坏、超限或存在路径逃逸时抛出 `BROWSER_INSTALL_FAILED`
 */
export async function extractBrowserZip(
  archivePath: string,
  destinationDir: string,
  options: ExtractBrowserArchiveOptions = {},
): Promise<void> {
  const maxEntries = options.maxEntries ?? BROWSER_ARCHIVE_MAX_ENTRIES
  const maxBytes = options.maxBytes ?? BROWSER_ARCHIVE_MAX_BYTES
  fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 })
  const rootReal = fs.realpathSync(destinationDir)
  const fd = fs.openSync(archivePath, 'r')

  try {
    const fileSize = fs.fstatSync(fd).size
    const entries = parseEntries(fd, fileSize, maxEntries, maxBytes)
    const symlinks: Array<{ readonly entry: ZipEntry; readonly linkTarget: string }> = []

    // 第一阶段：先建立目录与普通文件，确保所有父目录真实且无符号链接穿透。
    for (const entry of entries) {
      options.signal?.throwIfAborted()
      if (entry.kind === 'directory') {
        ensureSafeDirectory(rootReal, entry.name)
        continue
      }
      const parent = path.posix.dirname(entry.name)
      ensureSafeDirectory(rootReal, parent)
      if (entry.kind === 'symlink') {
        const rawTarget = readSmallEntryBytes(fd, entry, fileSize).toString('utf8')
        if (!rawTarget || rawTarget.includes('\0') || path.isAbsolute(rawTarget) || rawTarget.startsWith('/') || rawTarget.includes('\\')) {
          throw installFailed()
        }
        const entryPath = path.join(rootReal, ...entry.name.split('/'))
        const resolvedTarget = path.resolve(path.dirname(entryPath), rawTarget)
        assertInsideRoot(rootReal, resolvedTarget)
        symlinks.push({ entry, linkTarget: rawTarget })
        continue
      }
      const targetPath = path.join(rootReal, ...entry.name.split('/'))
      assertInsideRoot(rootReal, targetPath)
      await extractFileEntry(archivePath, fd, entry, fileSize, targetPath, options.signal)
    }

    // 第二阶段：创建已校验的归档内相对符号链接。
    for (const { entry, linkTarget } of symlinks) {
      options.signal?.throwIfAborted()
      const entryPath = path.join(rootReal, ...entry.name.split('/'))
      assertInsideRoot(rootReal, entryPath)
      fs.symlinkSync(linkTarget, entryPath)
    }
  } finally {
    fs.closeSync(fd)
  }
}
