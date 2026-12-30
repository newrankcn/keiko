import { statfs } from 'node:fs/promises'

/** 先在实际落盘目录检查本次写入；并发竞争、系统配额和 SQLite 提交仍以写入结果为准。 */
export async function checkAttachmentSpace(directory: string, size: number): Promise<void> {
  const { bavail, bsize } = await statfs(directory, { bigint: true })
  if (bavail * bsize < BigInt(size)) throw attachmentStorageError({ code: 'ENOSPC' })
}

/** 保留与空间无关的错误，不把磁盘不足报成会话额度超限。 */
export function attachmentStorageError(error: unknown): unknown {
  // Drizzle 等封装层可能只在 cause 中提供 SQLite 原始错误码。
  let cause = error
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const { code } = cause as NodeJS.ErrnoException
    if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'SQLITE_FULL') {
      return Object.assign(new Error('附件存储空间不足，请释放空间后重试'), { code: 'ATTACHMENT_STORAGE_FULL' })
    }
    cause = (cause as Error).cause
  }
  return error
}
