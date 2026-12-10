import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createGunzip } from 'node:zlib'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BACKUP_LIMITS, GATEWAY_ERROR_CODES, type BackupFileManifestEntry, type BackupWarning } from '@keiko/protocol/gateway'

const BLOCK_SIZE = 512
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE)
const SMALL_FILE_THRESHOLD = 2 * 1024 * 1024
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** 规范化并校验归档内 POSIX 相对路径，拒绝路径穿越、空段与控制字符。 */
export function assertSafeBackupArchivePath(entryPath: string): string {
  const normalized = entryPath.replace(/^\.\//, '')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    /[\\\0\r\n]/.test(normalized) ||
    /[\u0000-\u001f\u007f]/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && (/[<>:"|?*]|[ .]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(part))))
  ) {
    throw archiveInvalid(`备份归档路径无效：${entryPath}`)
  }
  return normalized
}

/**
 * 零依赖 PAX/USTAR 流式写入器。
 * 支持超长路径与 > 8 GiB 文件，写入同时计算每个文件的 SHA-256 供流尾 manifest 使用。
 */
export class BackupTarWriter {
  private readonly files: BackupFileManifestEntry[] = []
  private readonly warnings: BackupWarning[] = []
  private totalBytes = 0
  private finished = false

  constructor(private readonly output: Writable) {}

  get manifestFiles(): readonly BackupFileManifestEntry[] {
    return this.files
  }

  get skippedWarnings(): readonly BackupWarning[] {
    return this.warnings
  }

  /** 将内存缓冲以常规文件写入 tar 流；`recordInManifest=false` 用于流尾 manifest.json。 */
  async addBuffer(archivePath: string, content: Buffer, mode = 0o600, recordInManifest = true): Promise<string> {
    const safePath = assertSafeBackupArchivePath(archivePath)
    if (recordInManifest && (this.files.length >= BACKUP_LIMITS.maxFiles || this.totalBytes + content.length > BACKUP_LIMITS.maxArchiveBytes)) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '备份文件数量或总大小超出允许上限')
    }
    const sha256 = crypto.createHash('sha256').update(content).digest('hex')
    await this.writeHeader(safePath, content.length, mode & 0o777, Date.now())
    if (content.length > 0) await writeStream(this.output, content)
    await this.padBlock(content.length)
    if (recordInManifest) {
      this.totalBytes += content.length
      this.files.push({ path: safePath, bytes: content.length, mode: mode & 0o777, sha256 })
    }
    return sha256
  }

  /**
   * 尽力流式写入磁盘常规文件。
   * 遇到符号链接、非普通文件、并发删除或不可读时跳过并记录 warning，不中断整次备份。
   */
  async addDiskFile(archivePath: string, diskPath: string, signal?: AbortSignal): Promise<BackupFileManifestEntry | null> {
    signal?.throwIfAborted()
    const safePath = assertSafeBackupArchivePath(archivePath)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(diskPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'READ_FAILED'
      this.warnings.push({ path: safePath, code, message: `跳过不可访问文件（${code}）` })
      return null
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      this.warnings.push({ path: safePath, code: 'SKIPPED_NON_REGULAR', message: '跳过符号链接或非常规文件' })
      return null
    }
    if (this.files.length >= BACKUP_LIMITS.maxFiles || this.totalBytes + stat.size > BACKUP_LIMITS.maxArchiveBytes) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '备份文件数量或总大小超出允许上限')
    }

    const mode = stat.mode & 0o777
    // 小文件（配置、Markdown、常规附件）直接一次性读入内存，避免读取期间长度变化。
    if (stat.size <= SMALL_FILE_THRESHOLD) {
      let content: Buffer
      try {
        content = fs.readFileSync(diskPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'READ_FAILED'
        this.warnings.push({ path: safePath, code, message: `跳过读取失败文件（${code}）` })
        return null
      }
      const sha256 = await this.addBuffer(safePath, content, mode, true)
      return { path: safePath, bytes: content.length, mode, sha256 }
    }

    // 大文件流式直读；为保证 tar 帧边界恒定合法，严格输出 stat.size 字节，若并发变化则记 warning。
    let stream: fs.ReadStream
    try {
      const fd = fs.openSync(diskPath, 'r')
      stream = fs.createReadStream('', { fd, autoClose: true, highWaterMark: 256 * 1024 })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'READ_FAILED'
      this.warnings.push({ path: safePath, code, message: `跳过无法打开文件（${code}）` })
      return null
    }

    const declaredSize = stat.size
    await this.writeHeader(safePath, declaredSize, mode, stat.mtimeMs)
    const hash = crypto.createHash('sha256')
    let written = 0
    let changedDuringRead = false
    try {
      for await (const rawChunk of stream) {
        signal?.throwIfAborted()
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        if (written >= declaredSize) {
          changedDuringRead = true
          break
        }
        const remaining = declaredSize - written
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        if (chunk.length > remaining) changedDuringRead = true
        hash.update(slice)
        await writeStream(this.output, slice)
        written += slice.length
      }
    } catch {
      changedDuringRead = true
    } finally {
      stream.destroy()
    }

    if (written < declaredSize) {
      changedDuringRead = true
      let missing = declaredSize - written
      while (missing > 0) {
        const pad = Buffer.alloc(Math.min(missing, 64 * 1024))
        hash.update(pad)
        await writeStream(this.output, pad)
        missing -= pad.length
      }
    }
    if (changedDuringRead) {
      this.warnings.push({
        path: safePath,
        code: 'FILE_CHANGED_DURING_BACKUP',
        message: '文件在流式备份期间发生并发修改，已按初始长度快照保存',
      })
    }
    await this.padBlock(declaredSize)
    const sha256 = hash.digest('hex')
    const entry: BackupFileManifestEntry = { path: safePath, bytes: declaredSize, mode, sha256 }
    this.totalBytes += declaredSize
    this.files.push(entry)
    return entry
  }

  /** 写入标准双零尾块并关闭底层 tar 输出流。 */
  async finish(): Promise<void> {
    if (this.finished) return
    this.finished = true
    await writeStream(this.output, ZERO_BLOCK)
    await writeStream(this.output, ZERO_BLOCK)
    await new Promise<void>((resolve, reject) => {
      this.output.end((error?: Error | null) => error ? reject(error) : resolve())
    })
  }

  private async writeHeader(name: string, size: number, mode: number, mtimeMs: number): Promise<void> {
    const nameBytes = Buffer.byteLength(name, 'utf8')
    const needsPax = nameBytes > 100 || /[^\x20-\x7e]/.test(name) || size >= 0o77777777777
    if (needsPax) {
      const paxPayload = buildPaxPayload(name, size)
      const paxName = `PaxHeaders/${crypto.createHash('sha1').update(name).digest('hex').slice(0, 16)}`
      await writeStream(this.output, buildUstarHeader(paxName, paxPayload.length, 0o644, mtimeMs, 'x'))
      await writeStream(this.output, paxPayload)
      await this.padBlock(paxPayload.length)
    }
    const shortName = needsPax ? name.replace(/[^\x20-\x7e]/g, '_').slice(0, 99) || 'file' : name
    await writeStream(this.output, buildUstarHeader(shortName, needsPax && size >= 0o77777777777 ? 0 : size, mode, mtimeMs, '0'))
  }

  private async padBlock(size: number): Promise<void> {
    const remainder = size % BLOCK_SIZE
    if (remainder !== 0) {
      await writeStream(this.output, ZERO_BLOCK.subarray(0, BLOCK_SIZE - remainder))
    }
  }
}

export interface ExtractedBackupResult {
  files: Map<string, { bytes: number; mode: number; sha256: string }>
  manifestRaw?: Buffer
}

/**
 * 安全流式解压备份 `.tar.gz` 到隔离目录。
 * 拒绝路径穿越、符号链接/硬链接、大小写别名冲突及超配额归档，并在落盘同时计算每文件 SHA-256。
 */
export async function extractBackupTarGz(
  source: Readable,
  destinationDir: string,
  signal?: AbortSignal,
): Promise<ExtractedBackupResult> {
  const files = new Map<string, { bytes: number; mode: number; sha256: string }>()
  const seenLower = new Map<string, string>()
  let manifestRaw: Buffer | undefined
  let totalBytes = 0

  fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 })

  await pipeline(source, createGunzip(), async (gzipped: AsyncIterable<Buffer>) => {
    const iterator = gzipped[Symbol.asyncIterator]()
    let chunk: Buffer = Buffer.alloc(0)
    let offset = 0

    const consume = async (size: number, write: (part: Buffer) => void, allowEof = false): Promise<boolean> => {
      let remaining = size
      while (remaining > 0) {
        signal?.throwIfAborted()
        if (offset === chunk.length) {
          const next = await iterator.next()
          if (next.done) {
            if (allowEof && remaining === size) return false
            throw archiveInvalid('备份压缩流提前结束')
          }
          chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
          offset = 0
          continue
        }
        const take = Math.min(remaining, chunk.length - offset)
        write(chunk.subarray(offset, offset + take))
        offset += take
        remaining -= take
      }
      return true
    }

    const readBlock = async (allowEof = false): Promise<Buffer | null> => {
      const block = Buffer.alloc(BLOCK_SIZE)
      let pos = 0
      const ok = await consume(BLOCK_SIZE, (part) => {
        part.copy(block, pos)
        pos += part.length
      }, allowEof)
      return ok ? block : null
    }

    const readBytes = async (size: number): Promise<Buffer> => {
      const buf = Buffer.alloc(size)
      let pos = 0
      await consume(size, (part) => {
        part.copy(buf, pos)
        pos += part.length
      })
      const pad = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
      if (pad > 0) await consume(pad, () => undefined)
      return buf
    }

    let paxPath: string | undefined
    let paxSize: number | undefined
    let gnuLongName: string | undefined
    let zeroBlocks = 0

    while (true) {
      const header = await readBlock(true)
      if (!header) break
      if (header.every((byte) => byte === 0)) {
        zeroBlocks += 1
        if (zeroBlocks >= 2) break
        continue
      }
      zeroBlocks = 0
      verifyTarChecksum(header)

      const type = String.fromCharCode(header[156]!)
      const rawSize = parseTarSize(header.subarray(124, 136))
      const mode = parseTarOctal(header.subarray(100, 108)) & 0o777
      const ustarPrefix = readCString(header.subarray(345, 500))
      const ustarName = readCString(header.subarray(0, 100))
      const fallbackName = ustarPrefix ? `${ustarPrefix}/${ustarName}` : ustarName

      if (type === 'x') {
        if (rawSize > 1024 * 1024) throw archiveInvalid('PAX 扩展头过大')
        const parsed = parsePaxRecords(await readBytes(rawSize))
        paxPath = parsed.path
        paxSize = parsed.size
        continue
      }
      if (type === 'g') {
        if (rawSize > 1024 * 1024) throw archiveInvalid('PAX 全局头过大')
        await readBytes(rawSize)
        continue
      }
      if (type === 'L') {
        if (rawSize > 64 * 1024) throw archiveInvalid('GNU 长路径头过大')
        gnuLongName = readCString(await readBytes(rawSize))
        continue
      }

      const rawName = paxPath ?? gnuLongName ?? fallbackName
      const size = paxSize ?? rawSize
      paxPath = undefined
      paxSize = undefined
      gnuLongName = undefined

      if (type === '5') {
        // 目录项跳过数据区即可，实际父目录按文件按需创建。
        if (size !== 0) throw archiveInvalid('归档目录项不能包含正文')
        continue
      }
      if (type !== '0' && type !== '\0') {
        throw archiveInvalid(`备份归档包含不受支持的文件类型：${type}`)
      }

      const safePath = assertSafeBackupArchivePath(rawName)
      const lower = safePath.toLowerCase()
      const conflict = seenLower.get(lower)
      if (conflict) {
        throw archiveInvalid(`备份归档存在重复路径或大小写冲突：${safePath}`)
      }
      seenLower.set(lower, safePath)

      if (safePath === 'manifest.json') {
        if (size > MAX_MANIFEST_BYTES) throw archiveInvalid('备份清单体积超出上限')
        manifestRaw = await readBytes(size)
        continue
      }

      if (!safePath.startsWith('payload/') && !safePath.startsWith('external/global-skills/')) {
        throw archiveInvalid(`备份归档包含未授权目录：${safePath}`)
      }
      if (files.size >= BACKUP_LIMITS.maxFiles || totalBytes + size > BACKUP_LIMITS.maxArchiveBytes) {
        throw archiveInvalid('备份解压文件数或总大小超出允许上限')
      }

      const targetPath = path.join(destinationDir, safePath)
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 })
      const fd = fs.openSync(targetPath, 'wx', 0o600)
      const hash = crypto.createHash('sha256')
      try {
        await consume(size, (part) => {
          hash.update(part)
          fs.writeSync(fd, part)
        })
      } finally {
        fs.closeSync(fd)
      }
      const pad = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
      if (pad > 0) await consume(pad, () => undefined)
      if (process.platform !== 'win32') {
        // 仅保留所有者执行位，强制屏蔽 group/other 权限。
        fs.chmodSync(targetPath, (mode & 0o100) ? 0o700 : 0o600)
      }
      totalBytes += size
      files.set(safePath, { bytes: size, mode, sha256: hash.digest('hex') })
    }
  })

  return { files, manifestRaw }
}

function buildPaxPayload(name: string, size: number): Buffer {
  const formatRecord = (key: string, value: string): string => {
    const body = ` ${key}=${value}\n`
    let length = Buffer.byteLength(body, 'utf8') + 1
    while (true) {
      const candidate = `${length}${body}`
      const actual = Buffer.byteLength(candidate, 'utf8')
      if (actual === length) return candidate
      length = actual
    }
  }
  return Buffer.from(`${formatRecord('path', name)}${formatRecord('size', String(size))}`, 'utf8')
}

function buildUstarHeader(name: string, size: number, mode: number, mtimeMs: number, typeFlag: string): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0)
  header.write(name, 0, 100, 'utf8')
  writeOctal(header, 100, 8, mode)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, Math.max(0, Math.floor(mtimeMs / 1000)))
  header.fill(0x20, 148, 156)
  header.write(typeFlag, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let i = 0; i < BLOCK_SIZE; i++) checksum += header[i]!
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function writeOctal(target: Buffer, offset: number, length: number, value: number): void {
  const encoded = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0')
  target.write(`${encoded.slice(-(length - 1))}\0`, offset, length, 'ascii')
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarOctal(header.subarray(148, 156))
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!
    unsigned += byte
    signed += byte < 128 ? byte : byte - 256
  }
  if (expected !== unsigned && expected !== signed) {
    throw archiveInvalid('备份归档 tar 头校验和无效')
  }
}

function parseTarOctal(slice: Buffer): number {
  const text = readCString(slice).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) throw archiveInvalid('备份归档 tar 字段格式无效')
  return Number.parseInt(text, 8)
}

function parseTarSize(slice: Buffer): number {
  if ((slice[0]! & 0x80) !== 0) {
    let value = 0n
    for (let i = 1; i < slice.length; i++) value = (value << 8n) | BigInt(slice[i]!)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw archiveInvalid('备份文件大小超出范围')
    return Number(value)
  }
  return parseTarOctal(slice)
}

function parsePaxRecords(payload: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {}
  let cursor = 0
  while (cursor < payload.length) {
    const space = payload.indexOf(0x20, cursor)
    if (space <= cursor) throw archiveInvalid('PAX 扩展头格式无效')
    const length = Number.parseInt(payload.subarray(cursor, space).toString('ascii'), 10)
    if (!Number.isInteger(length) || length <= 0 || cursor + length > payload.length) {
      throw archiveInvalid('PAX 扩展头长度无效')
    }
    const line = utf8.decode(payload.subarray(space + 1, cursor + length - 1))
    const eq = line.indexOf('=')
    if (eq > 0) {
      const key = line.slice(0, eq)
      const value = line.slice(eq + 1)
      if (key === 'path') result.path = value
      else if (key === 'size') {
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw archiveInvalid('PAX 文件大小无效')
        result.size = parsed
      }
    }
    cursor += length
  }
  return result
}

function readCString(slice: Buffer): string {
  const zero = slice.indexOf(0)
  return utf8.decode(zero === -1 ? slice : slice.subarray(0, zero))
}

function writeStream(output: Writable, chunk: Buffer): Promise<void> {
  // 回调也会收到已销毁流的写入错误，避免取消后继续等待 drain。
  return new Promise((resolve, reject) => {
    output.write(chunk, (error) => error ? reject(error) : resolve())
  })
}

function archiveInvalid(message: string): Error & { code: string } {
  return backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, message)
}

function backupError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
