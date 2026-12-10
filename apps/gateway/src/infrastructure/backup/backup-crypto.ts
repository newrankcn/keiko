import crypto from 'node:crypto'
import fs from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { BACKUP_LIMITS, GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'

const KEY_BYTES = 32
const SALT_BYTES = 16
const NONCE_PREFIX_BYTES = 8
const TAG_BYTES = 16
const KDF_DEFAULTS = Object.freeze({ memory: 65536, passes: 3, parallelism: 4 })
const KDF_LIMITS = Object.freeze({ maxMemory: 262144, maxPasses: 10, maxParallelism: 16 })

/** 加密备份容器明文头部；仅承载解密所需的公开密码学参数。 */
export interface BackupEncryptedHeader {
  format: 'keiko-backup'
  formatVersion: 1 | 2
  encrypted: true
  kdf: 'argon2id'
  kdfParams: {
    memory: number
    passes: number
    parallelism: number
    salt: string
  }
  cipher: 'aes-256-gcm-chunked'
  chunkSize: number
  noncePrefix: string
  createdAt: string
}

/** 未加密备份容器明文头部；头部之后直接跟随原始 tar.gz 字节流。 */
export interface BackupPlainHeader {
  format: 'keiko-backup'
  formatVersion: 1 | 2
  encrypted: false
  createdAt: string
}

export type BackupCryptoHeader = BackupEncryptedHeader | BackupPlainHeader

/** 校验必填备份口令；口令长度须在约定范围内，错误不回显口令正文。 */
export function validateBackupPassphrase(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < BACKUP_LIMITS.minPassphraseLength ||
    value.length > BACKUP_LIMITS.maxPassphraseLength
  ) {
    throw backupError(
      GATEWAY_ERROR_CODES.BACKUP_PASSPHRASE_REQUIRED,
      `该备份已加密，请提供 ${BACKUP_LIMITS.minPassphraseLength} 到 ${BACKUP_LIMITS.maxPassphraseLength} 个字符的备份口令`,
    )
  }
  return value
}

/** 规范化可选口令；省略或空串表示不加密，非空时严格校验口令长度。 */
export function normalizeOptionalBackupPassphrase(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return validateBackupPassphrase(value)
}

/**
 * 创建备份容器输出流：提供口令时启用分块 AEAD 加密，省略口令时仅写入明文容器头并透传 tar.gz 流。
 */
export async function createBackupContainerTransform(
  passphrase?: string,
  createdAt = new Date().toISOString(),
  formatVersion: 1 | 2 = 1,
): Promise<Transform> {
  if (!passphrase) return createBackupPlainTransform(createdAt, formatVersion)
  return createBackupEncryptTransform(passphrase, createdAt, formatVersion)
}

/** 未加密容器转换流：在流首写入 `[HeaderLen(4B) | HeaderJSON(encrypted=false)]`，随后透传正文。 */
function createBackupPlainTransform(createdAt: string, formatVersion: 1 | 2): Transform {
  const header: BackupPlainHeader = {
    format: 'keiko-backup',
    formatVersion,
    encrypted: false,
    createdAt,
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  const headerPrefix = Buffer.allocUnsafe(4)
  headerPrefix.writeUInt32BE(headerBytes.length, 0)
  let headerEmitted = false

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!headerEmitted) {
        headerEmitted = true
        this.push(headerPrefix)
        this.push(headerBytes)
      }
      if (chunk.length > 0) this.push(chunk)
      callback()
    },
    flush(callback) {
      if (!headerEmitted) {
        headerEmitted = true
        this.push(headerPrefix)
        this.push(headerBytes)
      }
      callback()
    },
  })
}

/**
 * 创建流式分块 AEAD 加密转换流（长度前缀 JSON 头 + 1 MiB AES-256-GCM 分块）。
 * 派生密钥仅驻留本次流生命周期，在流结束或销毁时立即清零。
 */
export async function createBackupEncryptTransform(
  passphrase: string,
  createdAt = new Date().toISOString(),
  formatVersion: 1 | 2 = 1,
): Promise<Transform> {
  const validPassphrase = validateBackupPassphrase(passphrase)
  const salt = crypto.randomBytes(SALT_BYTES)
  const noncePrefix = crypto.randomBytes(NONCE_PREFIX_BYTES)
  const key = await deriveKey(validPassphrase, salt, KDF_DEFAULTS)

  const header: BackupEncryptedHeader = {
    format: 'keiko-backup',
    formatVersion,
    encrypted: true,
    kdf: 'argon2id',
    kdfParams: { ...KDF_DEFAULTS, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm-chunked',
    chunkSize: BACKUP_LIMITS.chunkSizeBytes,
    noncePrefix: noncePrefix.toString('base64'),
    createdAt,
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  if (headerBytes.length === 0 || headerBytes.length > BACKUP_LIMITS.maxHeaderBytes) {
    key.fill(0)
    throw backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '备份容器头部大小超出限制')
  }
  const headerSha256 = crypto.createHash('sha256').update(headerBytes).digest('hex')
  const headerPrefix = Buffer.allocUnsafe(4)
  headerPrefix.writeUInt32BE(headerBytes.length, 0)

  const chunkSize = header.chunkSize
  let headerEmitted = false
  let chunkIndex = 0
  let pending: Buffer[] = []
  let pendingLength = 0
  let wiped = false
  const wipeKey = () => {
    if (!wiped) {
      wiped = true
      key.fill(0)
    }
  }

  const emitChunk = (stream: Transform, plaintext: Buffer, isFinal: 0 | 1): void => {
    if (!headerEmitted) {
      headerEmitted = true
      stream.push(headerPrefix)
      stream.push(headerBytes)
    }
    if (chunkIndex > 0xffff_ffff) {
      throw backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '备份分块数量超出上限')
    }
    const nonce = buildChunkNonce(noncePrefix, chunkIndex)
    const aad = buildChunkAad(headerSha256, chunkIndex, isFinal)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const frameHeader = Buffer.allocUnsafe(5)
    frameHeader.writeUInt32BE(plaintext.length, 0)
    frameHeader.writeUInt8(isFinal, 4)
    stream.push(frameHeader)
    if (ciphertext.length > 0) stream.push(ciphertext)
    stream.push(tag)
    chunkIndex += 1
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        if (chunk.length > 0) {
          pending.push(chunk)
          pendingLength += chunk.length
        }
        while (pendingLength >= chunkSize) {
          const combined = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingLength)
          const block = combined.subarray(0, chunkSize)
          const rest = combined.subarray(chunkSize)
          pending = rest.length > 0 ? [rest] : []
          pendingLength = rest.length
          emitChunk(this, block, 0)
        }
        callback()
      } catch (error) {
        wipeKey()
        callback(error instanceof Error ? error : new Error(String(error)))
      }
    },
    flush(callback) {
      try {
        const remaining = pendingLength === 0
          ? Buffer.alloc(0)
          : pending.length === 1
            ? pending[0]!
            : Buffer.concat(pending, pendingLength)
        pending = []
        pendingLength = 0
        emitChunk(this, remaining, 1)
        wipeKey()
        callback()
      } catch (error) {
        wipeKey()
        callback(error instanceof Error ? error : new Error(String(error)))
      }
    },
    destroy(error, callback) {
      wipeKey()
      callback(error)
    },
  })
}

/**
 * 流式校验备份容器头并输出内部 tar.gz 明文流。
 * 未加密容器直接透传正文；已加密容器先校验口令再逐块 AEAD 解密认证。
 */
export async function decryptBackupFile(
  filePath: string,
  passphrase: unknown,
  consumePlaintext: (plaintext: Readable, header: BackupCryptoHeader) => Promise<void>,
  signal?: AbortSignal,
): Promise<BackupCryptoHeader> {
  const fileStream = fs.createReadStream(filePath)
  const reader = new ByteStreamReader(fileStream, signal)

  let key: Buffer | undefined
  try {
    const lengthBytes = await reader.readExact(4, false)
    if (!lengthBytes) throw invalidArchive('备份文件为空或头部不完整')
    const headerLength = lengthBytes.readUInt32BE(0)
    if (headerLength < 2 || headerLength > BACKUP_LIMITS.maxHeaderBytes) {
      throw invalidArchive('备份文件格式无效')
    }
    const headerBytes = await reader.readExact(headerLength, false)
    if (!headerBytes) throw invalidArchive('备份文件头部提前结束')
    const header = parseHeader(headerBytes)

    if (!header.encrypted) {
      const plaintext = Readable.from(reader.remainingChunks())
      await consumePlaintext(plaintext, header)
      return header
    }

    const validPassphrase = validateBackupPassphrase(passphrase)
    const headerSha256 = crypto.createHash('sha256').update(headerBytes).digest('hex')
    const salt = Buffer.from(header.kdfParams.salt, 'base64')
    const noncePrefix = Buffer.from(header.noncePrefix, 'base64')
    const chunkSize = header.chunkSize

    key = await deriveKey(validPassphrase, salt, header.kdfParams)
    const derivedKey = key

    async function* plaintextChunks(): AsyncGenerator<Buffer> {
      let chunkIndex = 0
      let sawFinal = false
      while (true) {
        signal?.throwIfAborted()
        const frameHeader = await reader.readExact(5, true)
        if (!frameHeader) {
          if (!sawFinal) throw invalidArchive('备份数据不完整或已被截断')
          return
        }
        if (sawFinal) throw invalidArchive('备份末尾包含多余数据')
        const plainLen = frameHeader.readUInt32BE(0)
        const isFinal = frameHeader.readUInt8(4)
        if (plainLen > chunkSize || (isFinal !== 0 && isFinal !== 1)) {
          throw invalidArchive('备份分块元数据无效')
        }
        const ciphertext = plainLen > 0 ? await reader.readExact(plainLen, false) : Buffer.alloc(0)
        if (!ciphertext) throw invalidArchive('备份分块密文提前结束')
        const tag = await reader.readExact(TAG_BYTES, false)
        if (!tag) throw invalidArchive('备份分块认证标签缺失')

        const nonce = buildChunkNonce(noncePrefix, chunkIndex)
        const aad = buildChunkAad(headerSha256, chunkIndex, isFinal as 0 | 1)
        let plaintext: Buffer
        try {
          const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, nonce)
          decipher.setAAD(aad)
          decipher.setAuthTag(tag)
          plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
        } catch {
          throw backupError(
            GATEWAY_ERROR_CODES.BACKUP_PASSPHRASE_INVALID,
            '备份口令不正确或归档内容已被篡改',
          )
        }
        chunkIndex += 1
        if (isFinal === 1) sawFinal = true
        if (plaintext.length > 0) yield plaintext
      }
    }

    const plaintext = Readable.from(plaintextChunks())
    await consumePlaintext(plaintext, header)
    // 确认末尾分块与 EOF 均通过 AEAD 认证，防截断或追加垃圾。
    for await (const _rest of plaintext) {
      // 排空剩余认证块。
    }
    return header
  } finally {
    key?.fill(0)
    fileStream.destroy()
  }
}

function parseHeader(headerBytes: Buffer): BackupCryptoHeader {
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes))
  } catch {
    throw invalidArchive('备份文件头部不是合法 UTF-8 JSON')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidArchive('备份文件头部结构无效')
  }
  const doc = raw as Record<string, unknown>
  if (doc.format !== 'keiko-backup') {
    throw invalidArchive('文件不是有效的 Keiko 备份归档')
  }
  if (doc.formatVersion !== 1 && doc.formatVersion !== 2) {
    throw backupError(
      GATEWAY_ERROR_CODES.BACKUP_VERSION_INCOMPATIBLE,
      `不支持的备份容器版本：${String(doc.formatVersion)}`,
    )
  }
  if (typeof doc.createdAt !== 'string') {
    throw invalidArchive('备份文件头部缺少创建时间')
  }

  if (doc.encrypted === false) {
    return {
      format: 'keiko-backup',
      formatVersion: doc.formatVersion,
      encrypted: false,
      createdAt: doc.createdAt,
    }
  }

  // 兼容未显式写 encrypted 字段但声明了 kdf 的 v1 加密头。
  if (doc.encrypted !== true && doc.encrypted !== undefined) {
    throw invalidArchive('备份容器加密标识无效')
  }
  const kdf = doc.kdfParams as Record<string, unknown> | undefined
  if (
    doc.kdf !== 'argon2id' ||
    doc.cipher !== 'aes-256-gcm-chunked' ||
    typeof doc.chunkSize !== 'number' ||
    !Number.isInteger(doc.chunkSize) ||
    doc.chunkSize < 4096 ||
    doc.chunkSize > 4 * 1024 * 1024 ||
    typeof doc.noncePrefix !== 'string' ||
    Buffer.from(doc.noncePrefix, 'base64').length !== NONCE_PREFIX_BYTES ||
    !kdf ||
    typeof kdf !== 'object' ||
    Array.isArray(kdf) ||
    typeof kdf.memory !== 'number' ||
    !Number.isInteger(kdf.memory) ||
    kdf.memory < 8192 ||
    kdf.memory > KDF_LIMITS.maxMemory ||
    typeof kdf.passes !== 'number' ||
    !Number.isInteger(kdf.passes) ||
    kdf.passes < 1 ||
    kdf.passes > KDF_LIMITS.maxPasses ||
    typeof kdf.parallelism !== 'number' ||
    !Number.isInteger(kdf.parallelism) ||
    kdf.parallelism < 1 ||
    kdf.parallelism > KDF_LIMITS.maxParallelism ||
    typeof kdf.salt !== 'string' ||
    Buffer.from(kdf.salt, 'base64').length !== SALT_BYTES
  ) {
    throw invalidArchive('备份加密头部参数无效或超出安全范围')
  }
  return {
    format: 'keiko-backup',
    formatVersion: doc.formatVersion,
    encrypted: true,
    kdf: 'argon2id',
    kdfParams: {
      memory: kdf.memory,
      passes: kdf.passes,
      parallelism: kdf.parallelism,
      salt: kdf.salt,
    },
    cipher: 'aes-256-gcm-chunked',
    chunkSize: doc.chunkSize,
    noncePrefix: doc.noncePrefix,
    createdAt: doc.createdAt,
  }
}

function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: { memory: number; passes: number; parallelism: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.argon2(
      'argon2id',
      {
        message: passphrase,
        nonce: salt,
        parallelism: params.parallelism,
        tagLength: KEY_BYTES,
        memory: params.memory,
        passes: params.passes,
      },
      (error, derived) => {
        if (error) reject(backupError(GATEWAY_ERROR_CODES.BACKUP_FAILED, '备份密钥派生失败', error))
        else resolve(Buffer.from(derived))
      },
    )
  })
}

function buildChunkNonce(prefix: Buffer, index: number): Buffer {
  const nonce = Buffer.allocUnsafe(12)
  prefix.copy(nonce, 0, 0, NONCE_PREFIX_BYTES)
  nonce.writeUInt32BE(index, NONCE_PREFIX_BYTES)
  return nonce
}

function buildChunkAad(headerSha256: string, index: number, isFinal: 0 | 1): Buffer {
  return Buffer.from(`keiko:backup|${headerSha256}|${index}|${isFinal}`, 'utf8')
}

function invalidArchive(message: string): Error & { code: string } {
  return backupError(GATEWAY_ERROR_CODES.BACKUP_ARCHIVE_INVALID, message)
}

function backupError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause instanceof Error ? { cause } : undefined), { code })
}

/** 从异步字节流中按精确字节长度读取，也支持在读完头部后直接流式产出剩余字节。 */
class ByteStreamReader {
  private readonly iterator: AsyncIterator<Buffer>
  private current: Buffer = Buffer.alloc(0)
  private offset = 0
  private ended = false

  constructor(source: AsyncIterable<Buffer>, private readonly signal?: AbortSignal) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  async readExact(size: number, allowCleanEof: boolean): Promise<Buffer | null> {
    if (size === 0) return Buffer.alloc(0)
    const chunks: Buffer[] = []
    let remaining = size
    while (remaining > 0) {
      this.signal?.throwIfAborted()
      if (this.offset === this.current.length) {
        if (this.ended) {
          if (allowCleanEof && remaining === size) return null
          return null
        }
        const next = await this.iterator.next()
        if (next.done) {
          this.ended = true
          if (allowCleanEof && remaining === size) return null
          return null
        }
        this.current = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
        this.offset = 0
        continue
      }
      const take = Math.min(remaining, this.current.length - this.offset)
      chunks.push(this.current.subarray(this.offset, this.offset + take))
      this.offset += take
      remaining -= take
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size)
  }

  async *remainingChunks(): AsyncGenerator<Buffer> {
    if (this.offset < this.current.length) {
      yield this.current.subarray(this.offset)
      this.offset = this.current.length
    }
    while (!this.ended) {
      this.signal?.throwIfAborted()
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        return
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
      if (buf.length > 0) yield buf
    }
  }
}
