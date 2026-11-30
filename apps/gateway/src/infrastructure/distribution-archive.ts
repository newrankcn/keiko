import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { isKeikoDistributionPath } from '@keiko/protocol/gateway'
import { updateError } from './update-error.js'

export const MAX_DISTRIBUTION_FILES = 100_000
export const MAX_DISTRIBUTION_BYTES = 8 * 1024 ** 3
export const MAX_DISTRIBUTION_DESCRIPTION = 16 * 1024 ** 2

type ArchiveFiles = Map<string, { size: number; mode: number }>
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invalid = (message: string) => updateError('KEIKO_UPDATE_INVALID_ARTIFACT', message)

/** 校验文件以及隐式父目录，防止不同平台对大小写别名或同一个文件及目录产生不同解释。 */
function archiveInventory() {
  const files: ArchiveFiles = new Map()
  const paths = new Map<string, { name: string; directory: boolean; explicit: boolean }>()
  let size = 0
  function add(name: string, directory: boolean, explicit: boolean): boolean {
    const key = name.toLowerCase()
    const previous = paths.get(key)
    if (previous && (previous.name !== name || previous.directory !== directory || explicit && previous.explicit)) {
      throw invalid('归档包含重复路径、大小写别名或目录冲突。')
    }
    if (previous && !explicit) return false
    if (!previous && paths.size >= MAX_DISTRIBUTION_FILES) throw invalid('归档路径数超限。')
    paths.set(key, { name, directory, explicit })
    return !previous
  }
  return {
    files,
    entry(name: string, directory: boolean, bytes: number, mode: number): void {
      if (!isKeikoDistributionPath(name)) throw invalid('归档路径无效。')
      add(name, directory, true)
      for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) {
        if (!add(parent, true, false)) break
      }
      if (directory) return
      size += bytes
      if (size > MAX_DISTRIBUTION_BYTES || name === 'keiko-service.json' && bytes > MAX_DISTRIBUTION_DESCRIPTION) {
        throw invalid('归档展开大小超限。')
      }
      files.set(name, { size: bytes, mode })
    },
    finish(): ArchiveFiles {
      const parents = parentDirectories(files.keys())
      if ([...paths.values()].some((item) => item.directory && !parents.has(item.name))) throw invalid('归档含未登记目录。')
      return files
    },
  }
}

/** 只用一次 gzip 解压即时校验并写入，支持发行端 BSD/PAX 和 GNU tar 的普通文件与目录。 */
export async function extractDistributionTarGz(archive: string, destination: string, signal?: AbortSignal): Promise<ArchiveFiles> {
  const inventory = archiveInventory()
  const directories = new Set<string>(['.'])
  await pipeline(fs.createReadStream(archive), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    const chunks = source[Symbol.asyncIterator]()
    let chunk: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    let offset = 0
    async function consume(size: number, write: (part: Buffer) => void, allowEof = false): Promise<boolean> {
      let remaining = size
      while (remaining) {
        signal?.throwIfAborted()
        if (offset === chunk.length) {
          const result = await chunks.next()
          if (result.done) {
            if (allowEof && remaining === size) return false
            throw invalid('归档数据提前结束。')
          }
          chunk = result.value
          offset = 0
          continue
        }
        const length = Math.min(remaining, chunk.length - offset)
        write(chunk.subarray(offset, offset + length))
        offset += length
        remaining -= length
      }
      return true
    }
    async function block(size: number, allowEof = false): Promise<Buffer | undefined> {
      const result = Buffer.alloc(size)
      let cursor = 0
      return await consume(size, (part) => { cursor += part.copy(result, cursor) }, allowEof) ? result : undefined
    }
    const ignore = () => {}
    const pad = (size: number) => consume((512 - size % 512) % 512, ignore)
    let pending: { path?: string; size?: number } | undefined
    let zeroBlocks = 0
    let metadataBytes = 0
    let entries = 0
    let seenRoot = false
    for (let header = await block(512, true); header; header = await block(512, true)) {
      if (header.every((byte) => byte === 0)) {
        if (++zeroBlocks > 2048) throw invalid('归档尾部填充超限。')
        continue
      }
      if (zeroBlocks || ++entries > 2 * MAX_DISTRIBUTION_FILES || !validTarChecksum(header)) throw invalid('归档条目或校验和无效。')
      const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]!)
      const rawSize = tarNumber(header, 124, 12)
      if (type === 'x' || type === 'g' || type === 'L') {
        metadataBytes += rawSize
        if (!rawSize || rawSize > 64 * 1024 || metadataBytes > MAX_DISTRIBUTION_DESCRIPTION || pending) {
          throw invalid('归档扩展头重复或超出大小限制。')
        }
        const data = (await block(rawSize))!
        await pad(rawSize)
        if (type === 'L') {
          const terminator = data.indexOf(0)
          if (terminator < 1 || data.subarray(terminator).some((byte) => byte !== 0)) throw invalid('GNU 归档长路径格式无效。')
          pending = { path: text.decode(data.subarray(0, terminator)) }
        } else {
          const attributes = paxAttributes(data)
          if (type === 'g' && Object.keys(attributes).length) throw invalid('归档全局头不能覆盖条目的路径或大小。')
          if (type === 'x') pending = attributes
        }
        continue
      }
      if (type !== '0' && type !== '5') throw invalid('归档包含链接或特殊文件。')
      const directory = type === '5'
      const prefix = header.toString('ascii', 257, 263) === 'ustar\0' ? tarText(header.subarray(345, 500)) : ''
      const base = tarText(header.subarray(0, 100))
      const name = (pending?.path ?? (prefix ? `${prefix}/${base}` : base)).replace(/^\.\//, '')
      const relative = directory ? name.replace(/\/$/, '') : name
      const size = pending?.size ?? rawSize
      const rawMode = tarNumber(header, 100, 8)
      const mode = rawMode & 0o7777
      pending = undefined
      if (directory && size !== 0 || !directory && mode !== 0o644 && mode !== 0o755) throw invalid('归档条目大小或权限无效。')
      if (directory && (relative === '' || relative === '.')) {
        if (seenRoot) throw invalid('归档根目录重复。')
        seenRoot = true
        continue
      }
      inventory.entry(relative, directory, size, mode)
      if (directory) continue
      const parent = path.posix.dirname(relative)
      if (!directories.has(parent)) {
        fs.mkdirSync(path.join(destination, parent), { recursive: true, mode: 0o700 })
        directories.add(parent)
      }
      const descriptor = fs.openSync(path.join(destination, relative), 'wx', mode)
      try {
        await consume(size, (part) => {
          for (let cursor = 0; cursor < part.length;) {
            const written = fs.writeSync(descriptor, part, cursor, part.length - cursor)
            if (!written) throw invalid('归档文件写入未完成。')
            cursor += written
          }
        })
        fs.fchmodSync(descriptor, mode)
      } finally { fs.closeSync(descriptor) }
      await pad(size)
    }
    if (zeroBlocks < 2 || pending || !inventory.files.size) throw invalid('归档缺少结束标记或完整条目。')
  }, { signal })
  return inventory.finish()
}

/** 只接受发行端生成的普通文件 ZIP，核对中央目录、连续本地头、文件类型与展开上限。 */
export function distributionZipInventory(file: string): ArchiveFiles {
  const descriptor = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(descriptor).size
    if (size < 22 || size > 0xffff_ffff) throw invalid('ZIP 大小或格式不支持。')
    function read(position: number, length: number): Buffer {
      if (position < 0 || length < 0 || position + length > size) throw invalid('ZIP 目录越界。')
      const buffer = Buffer.alloc(length)
      if (fs.readSync(descriptor, buffer, 0, length, position) !== length) throw invalid('ZIP 内容不完整。')
      return buffer
    }
    const end = read(size - 22, 22)
    if (end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(4) || end.readUInt16LE(6) || end.readUInt16LE(20) ||
        end.readUInt16LE(8) !== end.readUInt16LE(10)) throw invalid('ZIP 不支持分卷、注释或未知目录。')
    const count = end.readUInt16LE(10)
    const start = end.readUInt32LE(16)
    let central = start, local = 0
    if (!count || central + end.readUInt32LE(12) !== size - 22) throw invalid('ZIP 中央目录无效。')
    const inventory = archiveInventory()
    for (let index = 0; index < count; index++) {
      const header = read(central, 46)
      const nameSize = header.readUInt16LE(28), compressed = header.readUInt32LE(20), uncompressed = header.readUInt32LE(24)
      const mode = header.readUInt32LE(38) >>> 16
      if (!nameSize || nameSize > 4096 || central + 46 + nameSize > size - 22 || local + 30 + nameSize + compressed > start) {
        throw invalid('ZIP 条目尺寸或偏移无效。')
      }
      const name = read(central + 46, nameSize)
      const localHeader = read(local, 30)
      if (header.readUInt32LE(0) !== 0x02014b50 || header.readUInt16LE(4) !== 0x0314 || header.readUInt16LE(8) !== 0x800 ||
          header.readUInt16LE(10) !== 8 || header.readUInt16LE(30) || header.readUInt16LE(32) || header.readUInt16LE(34) ||
          header.readUInt32LE(42) !== local || (mode !== 0o100644 && mode !== 0o100755) ||
          localHeader.readUInt32LE(0) !== 0x04034b50 || localHeader.readUInt16LE(6) !== 0x800 || localHeader.readUInt16LE(8) !== 8 ||
          localHeader.readUInt32LE(14) !== header.readUInt32LE(16) || localHeader.readUInt32LE(18) !== compressed ||
          localHeader.readUInt32LE(22) !== uncompressed || localHeader.readUInt16LE(26) !== nameSize || localHeader.readUInt16LE(28) ||
          !read(local + 30, nameSize).equals(name)) throw invalid('ZIP 含特殊文件、未知格式或不一致的文件头。')
      inventory.entry(text.decode(name), false, uncompressed, mode & 0o777)
      central += 46 + nameSize
      local += 30 + nameSize + compressed
    }
    if (central !== size - 22 || local !== start) throw invalid('ZIP 含清单之外的数据。')
    return inventory.finish()
  } finally { fs.closeSync(descriptor) }
}

/** 核对已安全解压的 ZIP 文件集合与元数据，且不读取文件正文。 */
export function verifyExtractedZip(root: string, inventory: ArchiveFiles, prefix = ''): void {
  const remaining = new Set(inventory.keys())
  const parents = parentDirectories(remaining)
  const visit = (directory: string, archivePath: string) => {
    for (const name of fs.readdirSync(directory)) {
      const member = archivePath ? `${archivePath}/${name}` : name
      const target = path.join(directory, name)
      const stat = fs.lstatSync(target)
      if (stat.isDirectory() && !stat.isSymbolicLink() && parents.has(member)) visit(target, member)
      else {
        const entry = inventory.get(member)
        if (!entry || !stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size ||
          process.platform !== 'win32' && (stat.mode & 0o7777) !== entry.mode || !remaining.delete(member)) {
          throw invalid('ZIP 解压后的类型、大小、权限或文件集合不符。')
        }
      }
    }
  }
  visit(root, prefix)
  if (remaining.size) throw invalid('ZIP 解压后缺少文件。')
}

/** 归档目录只允许已登记文件的父目录。 */
export function parentDirectories(paths: Iterable<string>): Set<string> {
  const parents = new Set<string>()
  for (const file of paths) {
    for (let parent = path.posix.dirname(file); parent !== '.' && !parents.has(parent); parent = path.posix.dirname(parent)) parents.add(parent)
  }
  return parents
}

function tarText(field: Buffer): string {
  const nul = field.indexOf(0)
  return text.decode(nul === -1 ? field : field.subarray(0, nul))
}

function tarNumber(header: Buffer, offset: number, length: number): number {
  // GNU tar 的非负 base-256 数值最高字节为 0x80，负数与不支持的表示直接拒绝。
  const field = header.subarray(offset, offset + length)
  if (field[0] === 0x80) {
    const value = field.subarray(1).reduce((sum, byte) => sum * 256 + byte, 0)
    if (Number.isSafeInteger(value)) return value
  } else {
    const value = tarText(field).trim()
    if (!value || /^[0-7]+$/.test(value)) return Number.parseInt(value || '0', 8)
  }
  throw invalid('归档数字字段无效。')
}

function validTarChecksum(header: Buffer): boolean {
  const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0)
  return tarNumber(header, 148, 8) === sum
}

function paxAttributes(data: Buffer): { path?: string; size?: number } {
  const fields = new Set<string>()
  const attributes: { path?: string; size?: number } = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(32, offset)
    if (space <= offset || space - offset > 6) throw invalid('PAX 属性长度无效。')
    const digits = data.toString('ascii', offset, space)
    const end = offset + Number(digits)
    if (!/^[1-9]\d*$/.test(digits) || end <= space + 3 || end > data.length || data[end - 1] !== 10) {
      throw invalid('PAX 属性长度无效。')
    }
    const record = text.decode(data.subarray(space + 1, end - 1))
    const equals = record.indexOf('=')
    const key = record.slice(0, equals)
    const value = record.slice(equals + 1)
    if (equals <= 0 || fields.has(key) || value.includes('\0')) throw invalid('PAX 属性格式无效。')
    fields.add(key)
    if (key === 'path') attributes.path = value
    else if (key === 'size') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid('PAX 文件大小无效。')
      attributes.size = Number(value)
    } else if (!/^(?:uid|gid|uname|gname|mtime|atime|ctime|charset|hdrcharset|comment)$/.test(key)) {
      throw invalid('归档含不支持的 PAX 属性。')
    }
    offset = end
  }
  return attributes
}
