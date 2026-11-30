import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GitStatus } from '@keiko/protocol/gateway'

const execFileAsync = promisify(execFile)

/**
 * 读取已授权真实目录的分支或 detached HEAD；兼容仓库子目录、worktree 和尚无提交的分支。
 * 仅执行固定的只读 Git 命令，失败返回状态，不向客户端暴露命令输出或宿主错误。
 */
export async function readGitStatus(directory: string): Promise<GitStatus> {
  // 避免 Gateway 继承的 Git 环境变量将查询重定向至另一个仓库。
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  )
  const runGit = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
      env: { ...env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANGUAGE: 'C' },
    })
    return stdout.trim()
  }

  try {
    const branch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    return branch ? { status: 'branch', branch } : { status: 'unavailable' }
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: string }
    if (failure.code === 128 && failure.stderr?.includes('not a git repository')) {
      return { status: 'not_repository' }
    }
    if (failure.code !== 1) return { status: 'unavailable' }
  }

  try {
    const commit = await runGit(['rev-parse', '--short', 'HEAD'])
    return commit ? { status: 'detached', commit } : { status: 'unavailable' }
  } catch {
    return { status: 'unavailable' }
  }
}
