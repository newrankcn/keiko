import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { SessionFileExcerpt, SessionFileReadRange } from '@keiko/protocol'
import { FILE_ATTACHMENT_LIMITS } from '@keiko/protocol'

/** 顺序读取同一文件句柄，验证字节数与摘要；最多分配一个 I/O 块，不解析原件 JSON。 */
export async function verifySessionFile(path: string, expected: { byteSize: number; sha256: string }, signal?: AbortSignal,
  consume?: (chunk: Buffer, last: boolean) => void): Promise<void> {
  const { byteSize, sha256 } = expected
  if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > FILE_ATTACHMENT_LIMITS.maxFileBytes || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw fileError('ATTACHMENT_INVALID', '受管会话文件元数据无效')
  }
  signal?.throwIfAborted()
  // NONBLOCK 防止更换为管道后卡在 open，常规文件的读取语义不变。
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw fileError('ATTACHMENT_INVALID', '受管会话文件类型无效')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== BigInt(byteSize)) {
      throw fileError('ATTACHMENT_INVALID', '受管会话文件身份或大小无效')
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (let read = 0; read < byteSize;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, byteSize - read), read)
      if (!bytesRead) throw fileError('ATTACHMENT_INVALID', '受管会话文件被截短')
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      read += bytesRead
      consume?.(chunk, read === byteSize)
    }
    const after = await lstat(path, { bigint: true })
    if (!after.isFile() || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
        after.mtimeNs !== stat.mtimeNs || hash.digest('hex') !== sha256) {
      throw fileError('ATTACHMENT_INVALID', '受管会话文件完整性校验失败')
    }
    signal?.throwIfAborted()
  } finally {
    await handle.close()
  }
}

/** 按原文行和 UTF-16 列取窗口；完整性复核前不返回页，长行无需 Shell。 */
export async function readVerifiedSessionFile(path: string, expected: { byteSize: number; sha256: string },
  range: SessionFileReadRange, maxOutputBytes: number, signal: AbortSignal): Promise<SessionFileExcerpt> {
  const { offset = 1, column = 0, limit = 100 } = range
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(column) || column < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 2_000) throw invalidRange()
  const budget = Math.min(Math.floor(maxOutputBytes), 32 * 1024)
  const empty = { text: '', next: null }
  const endBytes = Buffer.byteLength(JSON.stringify(empty))
  const cursorBytes = Buffer.byteLength(JSON.stringify({ text: '', next: { offset: 0, column: 0 } })) - 2
  if (budget < endBytes || !Number.isFinite(budget)) throw tooSmall()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let row = 1
  let col = 0
  let started = false
  let text = ''
  let textBytes = 0
  let page: SessionFileExcerpt | undefined
  await verifySessionFile(path, expected, signal, (chunk, last) => {
    if (page) return
    const source = decoder.decode(chunk, { stream: !last })
    let index = 0
    if (!started) {
      while (row < offset) {
        const lf = source.indexOf('\n', index)
        if (lf < 0) { if (last) throw invalidRange(); return }
        index = lf + 1
        row++
      }
      const lf = source.indexOf('\n', index)
      const available = (lf < 0 ? source.length : lf) - index
      const skip = column - col
      if (skip > available) {
        if (lf >= 0 || last) throw invalidRange()
        col += available
        return
      }
      index += skip
      if (/[\udc00-\udfff]/u.test(source.charAt(index))) throw invalidRange()
      col = column
      started = true
    }
    while (index < source.length) {
      if (row - offset >= limit) { page = { text, next: { offset: row, column: col } }; return }
      const point = source.codePointAt(index)!
      const char = String.fromCodePoint(point)
      const nextRow = char === '\n' ? row + 1 : row
      const nextCol = char === '\n' ? 0 : col + char.length
      const atEnd = last && index + char.length === source.length
      const overhead = atEnd ? endBytes : cursorBytes + String(nextRow).length + String(nextCol).length
      const bytes = Buffer.byteLength(JSON.stringify(char)) - 2
      if (textBytes + bytes + overhead > budget) {
        if (text.length === 0) throw tooSmall()
        page = { text, next: { offset: row, column: col } }
        return
      }
      text += char
      textBytes += bytes
      row = nextRow
      col = nextCol
      index += char.length
    }
  })
  return page ?? { text, next: null }
}

function fileError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function invalidRange(): Error {
  return fileError('TOOL_ARGUMENT_INVALID', '无效的受管文件行号、列偏移或行数')
}

function tooSmall(): Error {
  return fileError('TOOL_OUTPUT_TOO_LARGE', '工具预算不足以返回可继续的文件片段')
}
