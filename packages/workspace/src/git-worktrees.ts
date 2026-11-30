import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { GitWorktree } from '@keiko/protocol'

const execute = promisify(execFile)
const tails = new Map<string, Promise<void>>()

/** 有界、非交互执行 Git；不经过 Shell，不继承目录和索引覆盖。 */
export async function runWorktreeGit(root: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_OPTIONAL_LOCKS: '0' }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && !['GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS'].includes(key)) delete env[key]
  }
  const { stdout } = await execute('git', ['-C', root, ...args], {
    encoding: 'utf8', env, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

/** 仅接受非裸仓库的工作树根目录，返回规范化的共享 Git 目录用于互斥。 */
export async function worktreeRepository(root: string): Promise<string> {
  try {
    const top = await realpath((await runWorktreeGit(root, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''))
    if (top !== await realpath(root)) throw new Error('not a working-tree root')
    return await realpath(resolve(root, (await runWorktreeGit(root, ['rev-parse', '--git-common-dir'])).replace(/\r?\n$/, '')))
  } catch {
    throw worktreeError('工作树管理需要可用的 Git 工作树根目录，请检查 Git 和项目目录。')
  }
}

/** 使用 NUL 分隔读取登记；不可用条目保留展示，但不能选为执行目录。 */
export async function readGitWorktrees(root: string): Promise<GitWorktree[]> {
  const repository = await worktreeRepository(root)
  const output = await runWorktreeGit(root, ['worktree', 'list', '--porcelain', '-z'])
  return Promise.all(output.split('\0\0').filter(Boolean).map(async (record, index) => {
    const fields = record.split('\0')
    const field = fields.find((item) => item.startsWith('worktree '))
    if (!field) throw worktreeError('无法识别 Git 工作树列表。')
    const listed = resolve(field.slice(9))
    const path = await realpath(listed).catch(() => listed)
    let available = false
    try { available = (await stat(path)).isDirectory() && await worktreeRepository(path) === repository } catch { /* 保留失效登记。 */ }
    return {
      path, branch: fields.find((item) => item.startsWith('branch refs/heads/'))?.slice(18) ?? null,
      head: fields.find((item) => item.startsWith('HEAD '))?.slice(5) ?? '', isMain: index === 0,
      detached: fields.includes('detached'), locked: fields.some((item) => item === 'locked' || item.startsWith('locked ')),
      prunable: fields.some((item) => item === 'prunable' || item.startsWith('prunable ')), available,
    }
  }))
}

/** 精确核对 Git 登记和仓库身份；任意绝对路径不能冒充项目工作树。 */
export async function resolveGitWorktree(root: string, selected: string): Promise<string> {
  if (!isAbsolute(selected) || selected.includes('\0') || selected.length > 4096) throw worktreeError('工作树目录必须是完整的绝对路径。')
  const path = await realpath(selected).catch(() => { throw worktreeError('所选工作树目录不可用，请重新选择。') })
  const entry = (await readGitWorktrees(root)).find((item) => item.path === path)
  if (!entry?.available || entry.prunable) throw worktreeError('所选目录不是该项目的可用工作树，请重新选择。')
  return path
}

/** 同一共享仓库的应用内创建、删除串行执行，失败也释放队列。 */
export async function withWorktreeRepository<T>(repository: string, action: () => Promise<T>): Promise<T> {
  const previous = tails.get(repository) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((done) => { release = done })
  const tail = previous.catch(() => undefined).then(() => current)
  tails.set(repository, tail)
  await previous.catch(() => undefined)
  try { return await action() } finally {
    release()
    if (tails.get(repository) === tail) tails.delete(repository)
  }
}

/** 工作树输入或 Git 状态错误沿用 Gateway 的稳定参数错误码。 */
export function worktreeError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
