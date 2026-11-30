import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CommitMessageGenerator } from '@keiko/protocol'
import type { GitChanges, GitCommitResult, GitFileDiff, GitPushResult } from '@keiko/protocol/gateway'
import { withWorktreeRepository, worktreeRepository } from '@keiko/workspace'
import {
  collectCommitEvidence, gitEnvironment, gitError, locateRepository, optionalGit, readBranchState, readGitChanges, readGitFileDiff, readStatus, runGit,
} from './git-changes.js'
import { containsPath } from './worktree-paths.js'

const COMMIT_TIMEOUT_MS = 120_000
const PUSH_TIMEOUT_MS = 300_000
const GENERATION_TIMEOUT_MS = 60_000

/**
 * 用户在已认证 HTTP 请求中显式发起的提交、推送和提交信息生成。
 * 不是模型工具调用，不经过 allow / ask / deny；写操作只在仓库根目录执行，与同仓库工作树管理串行，
 * 目录或其上下级仍有执行器、或正在删除工作树时拒绝。不暴露任意 Git 参数。
 */
export class GitCommitService {
  constructor(
    private readonly assertDirectoryAvailable: (directory: string) => void,
    private readonly executingRoots: () => readonly string[],
    private readonly generator: CommitMessageGenerator,
    private readonly onGenerationFailure?: (code: string) => void,
  ) {}

  /** 只读改动摘要；directory 须为已按权限解析的真实目录。 */
  changes(directory: string): Promise<GitChanges> {
    return readGitChanges(directory)
  }

  /**
   * 只读单文件差异；只支持仓库根目录，不受执行器占用限制。
   * @param excludedRoots 当前访问模式下不允许读取正文的目录；Full access 传空数组。
   * @throws GIT_REPOSITORY_ROOT_REQUIRED / GIT_CHANGE_NOT_FOUND / PATH_ESCAPE / GIT_UNAVAILABLE
   */
  async diff(directory: string, file: string, excludedRoots: readonly string[]): Promise<GitFileDiff> {
    await requireRepositoryRoot(directory)
    return readGitFileDiff(directory, file, excludedRoots)
  }

  /**
   * 创建一次本地提交。使用临时索引：失败时不改变用户原有的暂存选择；
   * 成功后把真实暂存区同步到新 HEAD，不改动工作区文件。
   * @throws GIT_CONFLICTS / GIT_NOTHING_TO_COMMIT / GIT_COMMIT_FAILED / GIT_INDEX_SYNC_FAILED / GIT_OPERATION_BUSY
   */
  commit(directory: string, input: { message: string; includeUnstaged: boolean }): Promise<GitCommitResult> {
    return this.write(directory, async () => {
      const entries = await readStatus(directory)
      if (entries.some((entry) => entry.kind === 'conflicted')) throw gitError('GIT_CONFLICTS', '存在未解决的冲突，请在终端处理后重试。')
      if (!entries.some((entry) => input.includeUnstaged || entry.staged)) throw gitError('GIT_NOTHING_TO_COMMIT', '没有可提交的改动。')
      const { branch } = await readBranchState(directory)
      await commitWithTemporaryIndex(directory, input.message, input.includeUnstaged)
      const hash = (await optionalGit(directory, ['rev-parse', '--verify', 'HEAD']))?.trim()
      if (!hash) throw gitError('GIT_UNAVAILABLE', '提交命令已完成，但无法读取新提交，请刷新改动后在终端核对。')
      const shortHash = (await optionalGit(directory, ['rev-parse', '--short=12', 'HEAD']))?.trim() || hash.slice(0, 12)
      return { hash, shortHash, branch, message: input.message }
    })
  }

  /**
   * 推送当前分支：remote 为 null 时使用已配置上游，否则推送到已有远端并设置上游。
   * 不使用 force，禁止凭据交互，超时 300 秒。
   * @throws GIT_DETACHED_HEAD / GIT_REMOTE_NOT_FOUND / GIT_UPSTREAM_NOT_CONFIGURED / GIT_PUSH_FAILED / GIT_OPERATION_BUSY
   */
  push(directory: string, remote: string | null): Promise<GitPushResult> {
    return this.write(directory, async () => {
      const state = await readBranchState(directory)
      if (!state.hasHead || !state.branch) throw gitError('GIT_DETACHED_HEAD', '当前不在分支上或尚无提交，不能推送。')
      let target: string
      let args: string[]
      if (remote) {
        if (!state.remotes.includes(remote)) throw gitError('GIT_REMOTE_NOT_FOUND', `远端 ${remote} 不存在。`)
        target = remote
        args = ['push', '--porcelain', '--set-upstream', '--', remote, `HEAD:refs/heads/${state.branch}`]
      } else {
        if (!state.upstream || !state.upstreamRemote) throw gitError('GIT_UPSTREAM_NOT_CONFIGURED', '当前分支未配置上游，请选择远端后推送。')
        target = state.upstreamRemote
        args = ['push', '--porcelain', '--', target, `HEAD:refs/heads/${state.upstream.slice(target.length + 1)}`]
      }
      try {
        await runGit(directory, args, { env: gitEnvironment(), timeout: PUSH_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
      } catch (error) {
        throw gitError('GIT_PUSH_FAILED', pushFailureMessage(error))
      }
      const upstream = (await optionalGit(directory, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']))?.trim()
      return { branch: state.branch, remote: target, upstream: upstream || state.upstream || `${target}/${state.branch}` }
    })
  }

  /**
   * 使用指定模型生成 Conventional Commit 提交信息；只读，不写入仓库，60 秒超时。
   * excludedRoots 内文件只提供路径，不把内容发送给模型。
   * @throws GIT_CONFLICTS / GIT_NOTHING_TO_COMMIT / MODEL_* / TOOL_CANCELLED
   */
  async generateMessage(directory: string, input: {
    modelId: string
    includeUnstaged: boolean
    excludedRoots: readonly string[]
  }, signal: AbortSignal): Promise<string> {
    await requireRepositoryRoot(directory)
    const entries = await readStatus(directory)
    if (entries.some((entry) => entry.kind === 'conflicted')) throw gitError('GIT_CONFLICTS', '存在未解决的冲突，请在终端处理后重试。')
    const files = entries.filter((entry) => input.includeUnstaged || entry.staged)
    if (!files.length) throw gitError('GIT_NOTHING_TO_COMMIT', input.includeUnstaged ? '没有可提交的改动。' : '没有已暂存的改动。')
    const { hasHead } = await readBranchState(directory)
    const evidence = await collectCommitEvidence(directory, { files, hasHead, includeUnstaged: input.includeUnstaged, excludedRoots: input.excludedRoots })

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, GENERATION_TIMEOUT_MS)
    const forward = () => controller.abort()
    signal.addEventListener('abort', forward, { once: true })
    if (signal.aborted) controller.abort()
    try {
      return await this.generator.generate({ modelId: input.modelId, evidence }, controller.signal)
    } catch (error) {
      const failure = timedOut ? gitError('MODEL_TIMEOUT', '生成提交信息超时，请重试或手动填写。') : error
      if (timedOut || !signal.aborted) {
        const code = (failure as { code?: unknown } | null)?.code
        this.onGenerationFailure?.(typeof code === 'string' ? code : 'MODEL_ERROR')
      }
      throw failure
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', forward)
    }
  }

  /** 写操作门禁：仓库根目录 → 同仓库串行 → 工作树未在删除 → 目录无执行器。 */
  private async write<T>(directory: string, action: () => Promise<T>): Promise<T> {
    await requireRepositoryRoot(directory)
    let repository: string
    try { repository = await worktreeRepository(directory) } catch {
      throw gitError('GIT_UNAVAILABLE', '无法读取 Git 仓库，请在终端检查 Git。')
    }
    return withWorktreeRepository(repository, async () => {
      this.assertDirectoryAvailable(directory)
      const canonical = await realpath(directory)
      for (const root of this.executingRoots()) {
        const executing = await realpath(root).catch(() => resolve(root))
        if (containsPath(canonical, executing) || containsPath(executing, canonical)) {
          throw gitError('GIT_OPERATION_BUSY', '该目录仍有任务执行或执行器尚未退出，请结束后再提交或推送。')
        }
      }
      return action()
    })
  }
}

async function requireRepositoryRoot(directory: string): Promise<void> {
  const placement = await locateRepository(directory)
  if (placement === 'root') return
  throw gitError('GIT_REPOSITORY_ROOT_REQUIRED', placement === 'none'
    ? '当前目录不是 Git 仓库。'
    : '当前目录位于 Git 仓库内但不是仓库根目录；查看改动、提交和推送仅支持仓库根目录。')
}

/** 在真实索引副本上提交；临时目录在任何结果下都会删除。 */
async function commitWithTemporaryIndex(directory: string, message: string, includeUnstaged: boolean): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), 'keiko-git-index-'))
  const index = join(temporary, 'index')
  try {
    const realIndex = resolve(directory, (await runGit(directory, ['rev-parse', '--git-path', 'index'])).replace(/\r?\n$/, ''))
    try { await copyFile(realIndex, index) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw gitError('GIT_COMMIT_FAILED', '无法读取暂存区，请在终端检查 Git 状态。')
    }
    const env = gitEnvironment({ GIT_INDEX_FILE: index })
    if (includeUnstaged) {
      try { await runGit(directory, ['add', '-A', '--', '.'], { env, timeout: COMMIT_TIMEOUT_MS }) } catch {
        throw gitError('GIT_COMMIT_FAILED', '无法暂存工作区改动，请在终端检查文件权限或 Git 状态。')
      }
    }
    try {
      await runGit(directory, ['commit', '-m', message], { env, timeout: COMMIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
    } catch (error) {
      throw gitError('GIT_COMMIT_FAILED', commitFailureMessage(error))
    }
    try {
      await runGit(directory, ['reset', '--mixed', '--quiet', 'HEAD'], { env: gitEnvironment(), timeout: COMMIT_TIMEOUT_MS })
    } catch {
      throw gitError('GIT_INDEX_SYNC_FAILED', '提交已创建，但暂存区同步失败，请在终端检查 Git 状态。')
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** 只根据有限特征给出处理建议，不回传 Git 或钩子的原始输出。 */
function commitFailureMessage(error: unknown): string {
  const failure = error as { killed?: boolean; signal?: unknown; stderr?: unknown; stdout?: unknown }
  if (failure.killed || failure.signal === 'SIGTERM') return '提交超时（120 秒），可能是提交钩子或签名等待输入；请在终端核对仓库状态。'
  const output = `${typeof failure.stderr === 'string' ? failure.stderr : ''}\n${typeof failure.stdout === 'string' ? failure.stdout : ''}`
  if (/user\.(name|email)|Author identity unknown|Please tell me who you are/i.test(output)) {
    return '提交失败：未配置 Git 用户名或邮箱，请先设置 user.name 与 user.email。'
  }
  if (/gpg|signing|sign/i.test(output)) return '提交失败：提交签名未完成，请在终端检查签名配置。'
  return '提交失败，请检查提交钩子或 Git 配置后重试。'
}

function pushFailureMessage(error: unknown): string {
  const failure = error as { killed?: boolean; signal?: unknown; stderr?: unknown; stdout?: unknown }
  if (failure.killed || failure.signal === 'SIGTERM') return '推送超时（300 秒），请检查网络与远端状态。'
  const output = `${typeof failure.stderr === 'string' ? failure.stderr : ''}\n${typeof failure.stdout === 'string' ? failure.stdout : ''}`
  if (/\[rejected\]|non-fast-forward|fetch first/i.test(output)) return '推送被拒绝：远端有本地没有的提交，请先在终端拉取并合并。'
  if (/Authentication failed|Permission denied|could not read Username|terminal prompts disabled|\b403\b/i.test(output)) {
    return '推送失败：远端认证失败。Gateway 进程无法弹出凭据输入，请确认凭据助手或 SSH Agent 对该进程可用。'
  }
  if (/Could not resolve host|Connection (refused|timed out)|unable to access/i.test(output)) return '推送失败：无法连接远端，请检查网络。'
  return '推送失败，请检查网络、凭据及远端分支状态。'
}
