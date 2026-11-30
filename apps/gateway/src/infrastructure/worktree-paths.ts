import { lstat, realpath, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { worktreeError } from '@keiko/workspace'

/** 按平台路径分隔符判断目录包含关系，不将同名前缀视为子目录。 */
export function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '' || path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(path)
}

/** 从最近的已存在祖先规范化未创建路径；不会创建目录。 */
export async function canonicalFuturePath(path: string): Promise<string> {
  try { return await realpath(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    return join(await canonicalFuturePath(dirname(path)), basename(path))
  }
}

/** 目标必须为空目录或新目录，不能是符号链接，也不能与已登记资源重叠。 */
export async function validateWorktreeTarget(path: string, roots: readonly string[], protectedRoots: readonly string[]): Promise<string> {
  if (!isAbsolute(path) || path.includes('\0')) throw worktreeError('目标必须是完整的绝对路径。')
  const target = await canonicalFuturePath(resolve(path))
  if ([...roots, ...protectedRoots].some((root) => containsPath(root, target) || containsPath(target, root))) {
    throw worktreeError('目标不能覆盖或嵌套现有项目、工作树或应用运行数据。')
  }
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory() || (await readdir(path)).length) {
      throw worktreeError('目标必须是新目录或空目录，不能是符号链接。')
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return target
}

/** 对忽略项及其后代的元数据做有界指纹，不读取正文，不跟随符号链接。 */
export async function ignoredFileSignatures(root: string, paths: readonly string[]): Promise<string[]> {
  const signatures: string[] = []
  async function visit(path: string): Promise<void> {
    const info = await lstat(join(root, path))
    signatures.push(`${path}\0${info.mode}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}`)
    if (signatures.length > 100_000) throw worktreeError('忽略文件过多，无法完整预览，请自行清理后重试。')
    if (info.isDirectory()) for (const name of (await readdir(join(root, path))).sort()) await visit(join(path, name))
  }
  for (const path of [...paths].sort()) await visit(path)
  return signatures
}
