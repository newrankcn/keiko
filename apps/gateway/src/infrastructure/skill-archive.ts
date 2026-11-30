import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createGunzip, inflateRawSync } from 'node:zlib'
import { SKILL_UPLOAD_LIMITS } from '@keiko/protocol'
import { MAX_ENTRY_BYTES, MAX_RESOURCE_BYTES, parseSkillDocument } from './agent-skill-store.js'

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export type DetectedSkillPayloadKind = 'zip' | 'tar.gz' | 'skill-md'

export interface ExtractArchiveLimits {
  maxFiles?: number
  maxTotalBytes?: number
  maxFileBytes?: number
}

function archiveError(message: string, code = 'SKILL_ARCHIVE_INVALID'): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/** 识别上传或下载的原始负载类型：优先按魔数识别压缩包，其次按文件名后缀判断。 */
export function detectSkillPayloadKind(fileName: string, bytes: Buffer): DetectedSkillPayloadKind | null {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
    return 'zip'
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return 'tar.gz'
  }
  const lower = fileName.trim().toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz'
  if (lower === 'skill.md' || lower.endsWith('/skill.md') || lower.endsWith('\\skill.md') || lower.endsWith('.md')) {
    return 'skill-md'
  }
  return null
}

/**
 * 将归档（.zip / .tar.gz / .tgz）或单文件 SKILL.md 安全解包到目标暂存目录。
 * 拒绝路径穿越、大小写别名冲突、符号链接、特殊文件与解压炸弹；自动跳过 __MACOSX 等系统噪声。
 */
export async function unpackSkillPayloadToDirectory(
  fileName: string,
  bytes: Buffer,
  destination: string,
  options: ExtractArchiveLimits & { kind?: DetectedSkillPayloadKind; signal?: AbortSignal } = {},
): Promise<DetectedSkillPayloadKind> {
  if (!bytes.length) throw archiveError('上传或下载的内容为空')
  if (bytes.byteLength > SKILL_UPLOAD_LIMITS.maxUploadBytes) {
    throw archiveError(`单个归档大小不能超过 ${Math.floor(SKILL_UPLOAD_LIMITS.maxUploadBytes / (1024 * 1024))} MiB`, 'SKILL_CATALOG_TOO_LARGE')
  }
  const kind = options.kind ?? detectSkillPayloadKind(fileName, bytes)
  if (!kind) {
    throw archiveError('仅支持 .zip、.tar.gz、.tgz 压缩包或 SKILL.md 文件')
  }
  if (kind === 'skill-md') {
    await unpackSingleSkillMarkdown(bytes, destination)
    return kind
  }
  if (kind === 'zip') {
    await extractZipToDirectory(bytes, destination, options)
    return kind
  }
  await extractTarGzToDirectory(bytes, destination, options)
  return kind
}

/** 校验单文件 SKILL.md 并落盘到暂存根目录，保留合法目录布局供统一发现流程扫描。 */
async function unpackSingleSkillMarkdown(bytes: Buffer, destination: string): Promise<void> {
  if (bytes.byteLength > MAX_ENTRY_BYTES) {
    throw archiveError(`SKILL.md 超过大小限制（最大 ${Math.floor(MAX_ENTRY_BYTES / 1024)} KiB）`, 'SKILL_INVALID')
  }
  parseSkillDocument(bytes)
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(destination, 'SKILL.md'), bytes, { mode: 0o600, flag: 'wx' })
}

/** 规范化归档内路径并执行安全过滤；返回 null 表示可安全跳过的系统噪声条目。 */
function normalizeArchiveEntryPath(rawPath: string): { relative: string; isDirectory: boolean } | null {
  if (!rawPath || rawPath.includes('\0')) throw archiveError('归档路径包含空字节或非法字符')
  const isDirectory = rawPath.endsWith('/') || rawPath.endsWith('\\')
  const slashNormalized = rawPath.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(slashNormalized) || slashNormalized.startsWith('/')) {
    throw archiveError(`归档包含绝对路径：${rawPath}`)
  }
  const stripped = slashNormalized.replace(/^\.\//, '').replace(/\/+$/, '')
  if (!stripped || stripped === '.') return null
  const segments = stripped.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || /[\u0000-\u001f\u007f]/.test(segment)) {
      throw archiveError(`归档路径越界或包含非法字符：${rawPath}`)
    }
  }
  // 跳过 macOS/Windows 打包工具产生的元数据噪声以及版本库/依赖目录。
  const first = segments[0]!
  const last = segments[segments.length - 1]!
  if (
    first === '__MACOSX' ||
    segments.includes('.git') ||
    segments.includes('node_modules') ||
    last === '.DS_Store' ||
    last === 'Thumbs.db' ||
    last.startsWith('._')
  ) {
    return null
  }
  return { relative: segments.join('/'), isDirectory }
}

/** 追踪解压路径集合，拒绝大小写冲突、文件与目录同名冲突以及超限解压。 */
function createExtractionTracker(limits: ExtractArchiveLimits) {
  const maxFiles = limits.maxFiles ?? SKILL_UPLOAD_LIMITS.maxStageFiles
  const maxTotalBytes = limits.maxTotalBytes ?? SKILL_UPLOAD_LIMITS.maxStageBytes
  const maxFileBytes = limits.maxFileBytes ?? MAX_RESOURCE_BYTES
  const seen = new Map<string, { name: string; directory: boolean; explicit: boolean }>()
  let fileCount = 0
  let totalBytes = 0

  function registerPath(relative: string, directory: boolean, explicit: boolean): void {
    const key = relative.toLowerCase()
    const existing = seen.get(key)
    if (existing) {
      if (existing.name !== relative || existing.directory !== directory || (explicit && existing.explicit && !directory)) {
        throw archiveError(`归档包含重复路径或大小写冲突：${relative}`)
      }
      if (explicit) existing.explicit = true
      return
    }
    seen.set(key, { name: relative, directory, explicit })
  }

  return {
    maxFileBytes,
    remainingBytes(): number {
      return Math.max(0, maxTotalBytes - totalBytes)
    },
    addDirectory(relative: string): void {
      registerPath(relative, true, true)
      for (let parent = path.posix.dirname(relative); parent !== '.'; parent = path.posix.dirname(parent)) {
        registerPath(parent, true, false)
      }
    },
    addFile(relative: string, size: number): void {
      if (size > maxFileBytes) {
        throw archiveError(`归档内单个文件过大：${relative}（上限 ${Math.floor(maxFileBytes / (1024 * 1024))} MiB）`, 'SKILL_CATALOG_TOO_LARGE')
      }
      fileCount += 1
      if (fileCount > maxFiles) {
        throw archiveError(`归档文件数量超过上限（最多 ${maxFiles} 个）`, 'SKILL_CATALOG_TOO_LARGE')
      }
      totalBytes += size
      if (totalBytes > maxTotalBytes) {
        throw archiveError(`归档解压总大小超过上限（最大 ${Math.floor(maxTotalBytes / (1024 * 1024))} MiB）`, 'SKILL_CATALOG_TOO_LARGE')
      }
      registerPath(relative, false, true)
      for (let parent = path.posix.dirname(relative); parent !== '.'; parent = path.posix.dirname(parent)) {
        registerPath(parent, true, false)
      }
    },
    get fileCount(): number {
      return fileCount
    },
  }
}

/** 解析并安全解压 ZIP 归档（支持 Store=0 与 Deflate=8，防 Zip Slip / Zip Bomb / 符号链接）。 */
async function extractZipToDirectory(
  archive: Buffer,
  destination: string,
  options: ExtractArchiveLimits & { signal?: AbortSignal },
): Promise<void> {
  if (archive.length < 22) throw archiveError('ZIP 文件不完整')
  const eocdOffset = findZipEocd(archive)
  if (eocdOffset < 0) throw archiveError('无效的 ZIP 文件或不支持分卷压缩包')

  const diskNumber = archive.readUInt16LE(eocdOffset + 4)
  const centralDisk = archive.readUInt16LE(eocdOffset + 6)
  const diskEntries = archive.readUInt16LE(eocdOffset + 8)
  const totalEntries = archive.readUInt16LE(eocdOffset + 10)
  const centralSize = archive.readUInt32LE(eocdOffset + 12)
  const centralOffset = archive.readUInt32LE(eocdOffset + 16)
  if (diskNumber !== 0 || centralDisk !== 0 || diskEntries !== totalEntries) {
    throw archiveError('不支持分卷 ZIP 归档')
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw archiveError('不支持 ZIP64 超大归档')
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw archiveError('ZIP 中央目录越界')
  }

  const tracker = createExtractionTracker(options)
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })
  let cursor = centralOffset
  for (let index = 0; index < totalEntries; index++) {
    options.signal?.throwIfAborted()
    if (cursor + 46 > centralOffset + centralSize) throw archiveError('ZIP 中央目录记录截断')
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw archiveError('ZIP 中央目录签名无效')

    const versionMadeBy = archive.readUInt16LE(cursor + 4)
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const expectedCrc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const externalAttrs = archive.readUInt32LE(cursor + 38)
    const localHeaderOffset = archive.readUInt32LE(cursor + 42)
    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen
    if (recordEnd > centralOffset + centralSize) throw archiveError('ZIP 条目元数据越界')
    if ((flags & 0x01) !== 0) throw archiveError('不支持加密 ZIP 归档')
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw archiveError('不支持 ZIP64 条目')
    }

    const rawNameBytes = archive.subarray(cursor + 46, cursor + 46 + nameLen)
    let rawName: string
    try {
      rawName = utf8Decoder.decode(rawNameBytes)
    } catch {
      throw archiveError('ZIP 文件名不是合法 UTF-8 编码')
    }
    cursor = recordEnd

    const unixMade = (versionMadeBy >> 8) === 3
    const unixMode = unixMade ? (externalAttrs >>> 16) : 0
    const unixType = unixMode & 0o170000
    if (unixMade && unixType === 0o120000) {
      throw archiveError(`ZIP 归档不允许包含符号链接：${rawName}`)
    }
    if (unixMade && unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
      throw archiveError(`ZIP 归档包含不支持的特殊文件：${rawName}`)
    }

    const normalized = normalizeArchiveEntryPath(rawName)
    if (!normalized) continue
    if (normalized.isDirectory || (unixMade && unixType === 0o040000)) {
      tracker.addDirectory(normalized.relative)
      await fs.mkdir(path.join(destination, ...normalized.relative.split('/')), { recursive: true, mode: 0o700 })
      continue
    }

    if (method !== 0 && method !== 8) {
      throw archiveError(`ZIP 条目使用了不支持的压缩方式（method=${method}）：${normalized.relative}`)
    }
    if (localHeaderOffset + 30 > centralOffset) throw archiveError('ZIP 本地文件头越界')
    if (archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) throw archiveError('ZIP 本地文件头签名无效')
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > centralOffset) throw archiveError('ZIP 条目压缩数据越界')

    const maxAllowedForFile = Math.min(tracker.maxFileBytes, tracker.remainingBytes())
    if (uncompressedSize > maxAllowedForFile) {
      throw archiveError(`归档解压大小超出安全限制：${normalized.relative}`, 'SKILL_CATALOG_TOO_LARGE')
    }

    const compressedData = archive.subarray(dataStart, dataEnd)
    let fileBytes: Buffer
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw archiveError(`ZIP Store 条目长度不一致：${normalized.relative}`)
      fileBytes = compressedData
    } else {
      try {
        fileBytes = inflateRawSync(compressedData, { maxOutputLength: maxAllowedForFile })
      } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode === 'ERR_BUFFER_TOO_LARGE') {
          throw archiveError(`归档实际解压大小超出安全限制：${normalized.relative}`, 'SKILL_CATALOG_TOO_LARGE')
        }
        throw archiveError(`ZIP 条目解压失败：${normalized.relative}`)
      }
      if (fileBytes.byteLength !== uncompressedSize) {
        throw archiveError(`ZIP 条目解压长度与元数据不符：${normalized.relative}`)
      }
    }

    if (crc32(fileBytes) !== expectedCrc) {
      throw archiveError(`ZIP 条目 CRC32 校验失败：${normalized.relative}`)
    }
    tracker.addFile(normalized.relative, fileBytes.byteLength)

    const targetPath = path.join(destination, ...normalized.relative.split('/'))
    await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 })
    const executable = unixMade && (unixMode & 0o111) !== 0
    await fs.writeFile(targetPath, fileBytes, { mode: executable ? 0o700 : 0o600, flag: 'wx' })
  }

  if (tracker.fileCount === 0) {
    throw archiveError('ZIP 归档中未包含有效文件')
  }
}

/** 从文件末尾向前定位 ZIP End of Central Directory 签名（支持合法 ZIP 注释）。 */
function findZipEocd(archive: Buffer): number {
  const minOffset = Math.max(0, archive.length - 22 - 0xffff)
  for (let offset = archive.length - 22; offset >= minOffset; offset--) {
    if (archive.readUInt32LE(offset) !== 0x06054b50) continue
    const commentLength = archive.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === archive.length) return offset
  }
  return -1
}

/** 流式解压 .tar.gz / .tgz（兼容 GitHub/GitLab tarball、ustar/PAX/GNU 长路径），拒绝链接并防解压炸弹。 */
async function extractTarGzToDirectory(
  archive: Buffer,
  destination: string,
  options: ExtractArchiveLimits & { signal?: AbortSignal },
): Promise<void> {
  const tracker = createExtractionTracker(options)
  await fs.mkdir(destination, { recursive: true, mode: 0o700 })

  const maxGunzipStreamBytes = (options.maxTotalBytes ?? SKILL_UPLOAD_LIMITS.maxStageBytes) + 32 * 1024 * 1024
  let totalDecompressedStream = 0

  await pipeline(Readable.from([archive]), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    const iterator = source[Symbol.asyncIterator]()
    let chunk: Buffer = Buffer.alloc(0)
    let offset = 0

    async function readBytes(size: number, onChunk?: (part: Buffer) => void, allowEof = false): Promise<boolean> {
      let remaining = size
      while (remaining > 0) {
        options.signal?.throwIfAborted()
        if (offset === chunk.length) {
          const next = await iterator.next()
          if (next.done) {
            if (allowEof && remaining === size) return false
            throw archiveError('tar.gz 归档提前结束或数据损坏')
          }
          chunk = next.value
          offset = 0
          totalDecompressedStream += chunk.byteLength
          if (totalDecompressedStream > maxGunzipStreamBytes) {
            throw archiveError('tar.gz 解压数据流超过安全上限', 'SKILL_CATALOG_TOO_LARGE')
          }
          continue
        }
        const take = Math.min(remaining, chunk.length - offset)
        onChunk?.(chunk.subarray(offset, offset + take))
        offset += take
        remaining -= take
      }
      return true
    }

    async function readBlock(size: number, allowEof = false): Promise<Buffer | undefined> {
      const target = Buffer.alloc(size)
      let pos = 0
      const ok = await readBytes(size, (part) => { pos += part.copy(target, pos) }, allowEof)
      return ok ? target : undefined
    }

    const skipPadding = (size: number) => readBytes((512 - (size % 512)) % 512)
    let pending: { path?: string; size?: number } | undefined
    let zeroBlocks = 0
    let entryRecords = 0

    for (let header = await readBlock(512, true); header; header = await readBlock(512, true)) {
      if (header.every((byte) => byte === 0)) {
        if (++zeroBlocks > 2048) throw archiveError('tar.gz 尾部填充异常')
        continue
      }
      if (zeroBlocks > 0 || ++entryRecords > (options.maxFiles ?? SKILL_UPLOAD_LIMITS.maxStageFiles) * 3) {
        throw archiveError('tar.gz 条目结构异常或条目过多')
      }
      if (!validTarChecksum(header)) throw archiveError('tar.gz 文件头校验和无效')

      const typeChar = header[156] === 0 ? '0' : String.fromCharCode(header[156]!)
      const rawSize = parseTarNumber(header, 124, 12)

      // PAX 扩展头（x）、PAX 全局头（g，如 GitHub pax_global_header）与 GNU 长路径（L）
      if (typeChar === 'x' || typeChar === 'g' || typeChar === 'L') {
        if (rawSize > 128 * 1024) throw archiveError('tar.gz 扩展头大小超限')
        const meta = rawSize > 0 ? (await readBlock(rawSize))! : Buffer.alloc(0)
        await skipPadding(rawSize)
        if (typeChar === 'L') {
          const nul = meta.indexOf(0)
          const longPath = utf8Decoder.decode(nul === -1 ? meta : meta.subarray(0, nul))
          pending = { ...pending, path: longPath }
        } else if (typeChar === 'x') {
          pending = { ...pending, ...parsePaxAttributes(meta) }
        }
        // typeChar === 'g'（如 GitHub tarball 的 commit comment）安全忽略即可
        continue
      }

      if (typeChar === '1' || typeChar === '2') {
        throw archiveError('tar.gz 归档不允许包含符号链接或硬链接')
      }
      if (typeChar !== '0' && typeChar !== '5') {
        throw archiveError(`tar.gz 归档包含不支持的特殊文件类型（${typeChar}）`)
      }

      const isDirectory = typeChar === '5'
      const isUstar = header.toString('ascii', 257, 262) === 'ustar'
      const prefix = isUstar ? readTarText(header.subarray(345, 500)) : ''
      const base = readTarText(header.subarray(0, 100))
      const rawName = pending?.path ?? (prefix ? `${prefix}/${base}` : base)
      const size = pending?.size ?? rawSize
      const rawMode = parseTarNumber(header, 100, 8)
      pending = undefined

      const normalized = normalizeArchiveEntryPath(isDirectory ? `${rawName}/` : rawName)
      if (!normalized) {
        if (size > 0) {
          await readBytes(size)
          await skipPadding(size)
        }
        continue
      }

      if (isDirectory) {
        if (size > 0) {
          await readBytes(size)
          await skipPadding(size)
        }
        tracker.addDirectory(normalized.relative)
        await fs.mkdir(path.join(destination, ...normalized.relative.split('/')), { recursive: true, mode: 0o700 })
        continue
      }

      tracker.addFile(normalized.relative, size)
      const chunks: Buffer[] = []
      await readBytes(size, (part) => { chunks.push(Buffer.from(part)) })
      await skipPadding(size)

      const targetPath = path.join(destination, ...normalized.relative.split('/'))
      await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 })
      const executable = (rawMode & 0o111) !== 0
      await fs.writeFile(targetPath, Buffer.concat(chunks), { mode: executable ? 0o700 : 0o600, flag: 'wx' })
    }
  }, { signal: options.signal })

  if (tracker.fileCount === 0) {
    throw archiveError('tar.gz 归档中未包含有效文件')
  }
}

function readTarText(field: Buffer): string {
  const nul = field.indexOf(0)
  return utf8Decoder.decode(nul === -1 ? field : field.subarray(0, nul))
}

function parseTarNumber(header: Buffer, offset: number, length: number): number {
  const field = header.subarray(offset, offset + length)
  if ((field[0]! & 0x80) !== 0) {
    let value = 0
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!
    if (!Number.isSafeInteger(value)) throw archiveError('tar.gz 数值字段溢出')
    return value
  }
  const text = readTarText(field).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) throw archiveError('tar.gz 八进制字段无效')
  return Number.parseInt(text, 8)
}

function validTarChecksum(header: Buffer): boolean {
  let sum = 0
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 32 : header[i]!
  }
  return parseTarNumber(header, 148, 8) === sum
}

function parsePaxAttributes(data: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(32, offset)
    if (space <= offset || space - offset > 8) break
    const lengthText = data.toString('ascii', offset, space)
    if (!/^[1-9]\d*$/.test(lengthText)) break
    const recordEnd = offset + Number(lengthText)
    if (recordEnd <= space + 2 || recordEnd > data.length) break
    const record = utf8Decoder.decode(data.subarray(space + 1, recordEnd - 1))
    const eq = record.indexOf('=')
    if (eq > 0) {
      const key = record.slice(0, eq)
      const value = record.slice(eq + 1)
      if (key === 'path' && !value.includes('\0')) result.path = value
      else if (key === 'size' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) result.size = Number(value)
    }
    offset = recordEnd
  }
  return result
}
