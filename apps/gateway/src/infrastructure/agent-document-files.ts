import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeAgentId } from '@keiko/protocol'

/** 按大小写不敏感的唯一名称定位直接子项；任何符号链接或歧义均拒绝。 */
export function findDocumentChild(directory: string, name: string): string | undefined {
  const matches = fs.readdirSync(directory).filter((entry) => entry.toLowerCase() === name.toLowerCase())
  if (matches.length > 1) throw documentError('CONTEXT_DOCUMENT_INVALID', `文件名称冲突：${name}`)
  if (!matches.length) return undefined
  const target = path.join(directory, matches[0])
  if (fs.lstatSync(target).isSymbolicLink()) throw documentError('CONTEXT_DOCUMENT_INVALID', `不允许符号链接：${name}`)
  return target
}

/** 创建或验证宿主管理的目录；不接受符号链接，不触碰工作区文件权限。 */
export function ensureDocumentDirectory(directory: string): void {
  try {
    fs.mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw documentError('CONTEXT_DOCUMENT_INVALID', 'Agent 文档目录必须是真实目录')
  }
  if (process.platform !== 'win32') fs.chmodSync(directory, 0o700)
}

/** 仅在已确定的 agents 根目录内按规范 Agent ID 定位，不接受调用者路径。 */
export function resolveAgentDocumentDirectory(agentsRoot: string, agentId: string): string {
  const normalized = normalizeAgentId(agentId)
  const dataRoot = fs.lstatSync(path.dirname(agentsRoot))
  if (!dataRoot.isDirectory() || dataRoot.isSymbolicLink()) {
    throw documentError('CONTEXT_DOCUMENT_INVALID', 'Agent 数据根目录必须是真实目录')
  }
  ensureDocumentDirectory(agentsRoot)
  const directory = findDocumentChild(agentsRoot, normalized) ?? path.join(agentsRoot, normalized)
  ensureDocumentDirectory(directory)
  return directory
}

/** 逐层检查固定相对路径；仅宿主新建操作允许补齐父目录。 */
export function resolveDocumentPath(root: string, relativePath: string, createParents = false): string | undefined {
  const segments = relativePath.split('/')
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\\\0:]/.test(part)) || path.isAbsolute(relativePath)) {
    throw documentError('INVALID_ARGUMENTS', '文档路径必须是规范相对路径')
  }
  const rootStat = fs.lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw documentError('CONTEXT_DOCUMENT_INVALID', '文档根目录已变化')
  let directory = root
  for (const segment of segments.slice(0, -1)) {
    let next = findDocumentChild(directory, segment)
    if (!next) {
      if (!createParents) return undefined
      next = path.join(directory, segment)
      ensureDocumentDirectory(next)
    }
    if (!fs.lstatSync(next).isDirectory()) throw documentError('CONTEXT_DOCUMENT_INVALID', '文档路径包含非目录组件')
    directory = next
  }
  return findDocumentChild(directory, segments[segments.length - 1])
}

/** 为新文件解析已经逐层校验的父目录与目标名。 */
export function newDocumentPath(root: string, relativePath: string): string {
  const existing = resolveDocumentPath(root, relativePath, true)
  if (existing) return existing
  const segments = relativePath.split('/')
  let parent = root
  for (const segment of segments.slice(0, -1)) parent = findDocumentChild(parent, segment)!
  return path.join(parent, segments[segments.length - 1])
}

/** 有界读取 UTF-8 正文并复核打开的 inode 与路径；revision 始终来自原始字节。 */
export function readDocumentFile(filePath: string, maxBytes: number, privateFile = true): {
  content: string; revision: string; bytes: number
} {
  let fd: number | undefined
  try {
    const entry = fs.lstatSync(filePath)
    if (!entry.isFile() || entry.isSymbolicLink()) throw documentError('CONTEXT_DOCUMENT_INVALID', '上下文源必须是普通文件')
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const before = fs.fstatSync(fd)
    if (before.dev !== entry.dev || before.ino !== entry.ino || !before.isFile()) {
      throw documentError('CONTEXT_DOCUMENT_INVALID', '上下文源在读取前发生变化')
    }
    if (before.size > maxBytes) throw documentError('CONTEXT_DOCUMENT_INVALID', `文件超过 ${maxBytes} 字节限制`)
    if (privateFile && process.platform !== 'win32') fs.fchmodSync(fd, 0o600)
    // 有界读取避免外部进程持续增长文件导致无界分配。
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (!count) break
      length += count
    }
    const after = fs.fstatSync(fd)
    const current = fs.lstatSync(filePath)
    if (length > maxBytes || length !== after.size || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || after.dev !== current.dev || after.ino !== current.ino ||
        current.isSymbolicLink() || after.mtimeMs !== current.mtimeMs) {
      throw documentError('CONTEXT_DOCUMENT_INVALID', '上下文源在读取期间发生变化或超限')
    }
    const bytes = buffer.subarray(0, length)
    const content = bytes.toString('utf8')
    if (!Buffer.from(content, 'utf8').equals(bytes)) throw documentError('CONTEXT_DOCUMENT_INVALID', '文档不是有效 UTF-8')
    return { content, bytes: length, revision: hashDocument(bytes) }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** 在同目录原子替换；最后再次校验 revision，提交后的持久化异常报告结果未知。 */
export function replaceDocumentFile(root: string, relativePath: string, content: string, expectedRevision: string | null): void {
  const target = newDocumentPath(root, relativePath)
  const temporary = path.join(path.dirname(target), `.keiko-memory-${crypto.randomUUID()}.tmp`)
  let committed = false
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, content, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    assertDocumentRevision(root, relativePath, expectedRevision)
    if (newDocumentPath(root, relativePath) !== target) throw documentError('MEMORY_VERSION_CONFLICT', '文件路径在提交前发生变化')
    fs.renameSync(temporary, target)
    committed = true
    syncDocumentDirectory(path.dirname(target))
  } catch (error) {
    if (committed) throw documentError('TOOL_OUTCOME_UNKNOWN', '文件已替换，但无法确认最终持久化结果；不会自动重放')
    throw error
  } finally {
    if (!committed) {
      try { fs.unlinkSync(temporary) } catch { /* 未创建或已由系统清理的临时文件无需处理。 */ }
    }
  }
}

/** 提交前只比较当前完整字节；缺失文件用 null 表达，不复用旧摘要。 */
export function assertDocumentRevision(root: string, relativePath: string, expected: string | null): void {
  const currentPath = resolveDocumentPath(root, relativePath)
  const current = currentPath ? readDocumentFile(currentPath, 128 * 1024).revision : null
  if (current !== expected) throw documentError('MEMORY_VERSION_CONFLICT', '文件已被修改，请重新读取后再保存')
}

/** 删除后同步目录；执行结果不明确时不得自动重放。 */
export function deleteDocumentFile(root: string, relativePath: string, revision: string): void {
  assertDocumentRevision(root, relativePath, revision)
  const target = resolveDocumentPath(root, relativePath)
  if (!target) throw documentError('MEMORY_VERSION_CONFLICT', '文件已被删除')
  fs.unlinkSync(target)
  try {
    syncDocumentDirectory(path.dirname(target))
  } catch {
    throw documentError('TOOL_OUTCOME_UNKNOWN', '文件已删除，但无法确认最终持久化结果；不会自动重放')
  }
}

/** 原始字节的稳定修订标识，不将文件时间戳作为内容版本。 */
export function hashDocument(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

/** 仅稳定错误码进入上层，调用者负责避免在诊断日志复制正文。 */
export function documentError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function syncDocumentDirectory(directory: string): void {
  if (process.platform === 'win32') return
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
