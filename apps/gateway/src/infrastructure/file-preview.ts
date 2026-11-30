import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { FilePreview } from '@keiko/protocol/gateway'

const maxPreviewBytes = 512 * 1024

/** 按路径段校验范围，防止相似前缀及上级路径绕过目录边界。 */
function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** 在已授权的工作目录内有界读取 UTF-8 普通文件；符号链接目标和敏感目录仍受边界约束。 */
export async function readFilePreview(directory: string, filePath: string, excludedRoots: readonly string[]): Promise<FilePreview> {
  const assertAllowed = (target: string) => {
    if (!isWithin(directory, target) || excludedRoots.some((root) => isWithin(root, target))) {
      throw Object.assign(new Error('文件不在当前工作目录的可预览范围内'), { code: 'PATH_ESCAPE' })
    }
  }
  try {
    const requested = path.resolve(directory, filePath)
    assertAllowed(requested)
    const resolved = await realpath(requested)
    assertAllowed(resolved)
    const entry = await lstat(resolved)
    if (!entry.isFile()) throw new Error('仅支持预览普通文本文件')
    const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino || await realpath(requested) !== resolved) {
        throw new Error('文件路径已变化，请重新打开')
      }
      if (before.size > maxPreviewBytes) throw new Error('文件超过 512 KiB 预览上限')
      const buffer = Buffer.alloc(maxPreviewBytes + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      const after = await handle.stat()
      if (length > maxPreviewBytes || length !== after.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || await realpath(requested) !== resolved) {
        throw new Error('文件在读取期间发生变化或超限，请刷新后重试')
      }
      const bytes = buffer.subarray(0, length)
      const content = bytes.toString('utf8')
      if (bytes.includes(0) || !Buffer.from(content, 'utf8').equals(bytes)) throw new Error('此文件不是可预览的 UTF-8 文本')
      return { path: resolved, content, format: /\.(md|markdown|mdown)$/i.test(resolved) ? 'markdown' : 'text' }
    } finally {
      await handle.close()
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'PATH_ESCAPE') throw cause
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('文件不存在或已被移动'), { code: 'FILE_NOT_FOUND', cause })
    }
    throw Object.assign(new Error(code ? '无法读取文件，请检查路径与系统权限' : (cause as Error).message), { code: 'INVALID_PATH', cause })
  }
}
