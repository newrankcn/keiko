import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { JobDirectoryIdentity } from '@keiko/protocol'

/** 路径必须由宿主派生；逐层拒绝链接，禁止跨数据根或身份替换后继续递归删除。 */
export function directoryIdentity(root: string, directory: string): JobDirectoryIdentity | null {
  const relative = path.relative(root, directory)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw identityError()
  let candidate = root
  for (const part of ['', ...relative.split(path.sep)]) {
    if (part) candidate = path.join(candidate, part)
    let stat: fs.Stats
    try { stat = fs.lstatSync(candidate) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw identityError()
  }
  const stat = fs.lstatSync(directory, { bigint: true })
  return { dev: String(stat.dev), ino: String(stat.ino) }
}

/** 不跟随树内链接；不存在可以核验为已完成，现存目录必须匹配原确认身份。 */
export async function removeOwnedDirectory(root: string, directory: string, expected: JobDirectoryIdentity | null): Promise<void> {
  const actual = directoryIdentity(root, directory)
  if (!actual) return
  if (!expected || actual.dev !== expected.dev || actual.ino !== expected.ino) throw identityError()
  await fsp.rm(directory, { recursive: true, force: true })
}

function identityError(): Error & { code: string } {
  return Object.assign(new Error('清理目录的归属或身份无法核验'), { code: 'JOB_FACTS_CONFLICT' })
}
