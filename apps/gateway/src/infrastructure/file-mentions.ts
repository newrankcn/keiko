import { opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { FileMentionList } from '@keiko/protocol/gateway'

const skippedDirectories = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', '.cache', '.turbo'])

/** 按路径段判断排除范围，避免相似前缀误判。 */
function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * 在已授权的真实目录下列出文件引用候选；不读取正文、不跟随符号链接。
 * 搜索最多返回 80 项、扫描 5000 条目和 200 个目录，耗时预算 1500ms；跳过依赖与常见产物目录。
 */
export async function listFileMentions(directory: string, query: string, excludedRoots: readonly string[]): Promise<FileMentionList> {
  const result: FileMentionList = { directory, entries: [], truncated: false }
  const search = query.trim().replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
  const queue = [directory]
  const deadline = Date.now() + 1500
  let scanned = 0

  for (let index = 0; index < queue.length; index++) {
    if (Date.now() >= deadline) { result.truncated = true; break }
    const current = queue[index]!
    try {
      // 重新核对排队目录，避免扫描期间子目录被替换为指向范围外的符号链接。
      if (await realpath(current) !== current) { result.truncated = true; continue }
      const handle = await opendir(current)
      for await (const entry of handle) {
        if (++scanned > 5000 || Date.now() >= deadline) { result.truncated = true; break }
        if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue
        if (entry.isDirectory() && skippedDirectories.has(entry.name)) continue
        const fullPath = path.join(current, entry.name)
        if (excludedRoots.some((root) => isWithin(root, fullPath))) continue
        const relativePath = path.relative(directory, fullPath).split(path.sep).join('/')
        if (!search || relativePath.toLowerCase().includes(search)) {
          result.entries.push({ name: entry.name, path: fullPath, relativePath, kind: entry.isDirectory() ? 'directory' : 'file' })
          if (result.entries.length >= 80) { result.truncated = true; break }
        }
        if (search && entry.isDirectory()) {
          if (queue.length < 200) queue.push(fullPath)
          else result.truncated = true
        }
      }
    } catch (cause) {
      if (index === 0) throw Object.assign(new Error('无法读取目录，请检查路径与系统权限'), { code: 'INVALID_PATH', cause })
      // 搜索期间被移除或无系统读取权限的子目录不阻断其他候选。
      result.truncated = true
    }
    if (scanned > 5000 || result.entries.length >= 80 || !search) break
  }
  result.entries.sort((left, right) => Number(right.kind === 'directory') - Number(left.kind === 'directory') || left.relativePath.localeCompare(right.relativePath))
  return result
}
