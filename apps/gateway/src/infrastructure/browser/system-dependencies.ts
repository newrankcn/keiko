import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveLinuxBrowserAptPackages } from '@keiko/protocol/gateway'
import { BrowserAccessError } from './access.js'
import type { BrowserDiagnosticLogger } from './process.js'

const executeFile = promisify(execFile)

const SUDO_CANDIDATES = ['/usr/bin/sudo', '/bin/sudo'] as const
const APT_GET_CANDIDATES = ['/usr/bin/apt-get', '/bin/apt-get'] as const
const DPKG_QUERY_CANDIDATES = ['/usr/bin/dpkg-query', '/bin/dpkg-query'] as const
const ENV_CANDIDATES = ['/usr/bin/env', '/bin/env'] as const
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,63}$/
const MAX_OUTPUT_TAIL_CHARS = 4096
const UPDATE_TIMEOUT_MS = 120_000
const INSTALL_TIMEOUT_MS = 300_000
const CLEAN_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C.UTF-8',
  DEBIAN_FRONTEND: 'noninteractive',
}
const APT_COMMON_OPTIONS = [
  '-o', 'Acquire::http::Timeout=30',
  '-o', 'Acquire::https::Timeout=30',
  '-o', 'Acquire::Retries=2',
  '-o', 'DPkg::Lock::Timeout=60',
] as const

const ALLOWED_APT_PACKAGES = new Set<string>([
  ...resolveLinuxBrowserAptPackages({ id: 'ubuntu', versionId: '24.04' }),
  ...resolveLinuxBrowserAptPackages({ id: 'debian', versionId: '12' }),
])

/** 已确认可通过非交互 `sudo -n apt-get` 自动补齐的 Linux 依赖计划；路径仅限服务端内部使用。 */
export interface LinuxAptDependencyTarget {
  readonly sudoPath: string
  readonly aptGetPath: string
  /** 通过 `/usr/bin/env` 透传 `DEBIAN_FRONTEND=noninteractive`；仅放行 `apt-get` 的 sudoers 时省略。 */
  readonly envPath?: string
  readonly packages: readonly string[]
}

/** 单次 APT 子进程执行结果，便于单测注入确定性替身。 */
export interface AptCommandResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly output: string
}

export type AptCommandRunner = (
  file: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
) => Promise<AptCommandResult>

export interface ProbeLinuxAptDependenciesOptions {
  readonly distribution?: { readonly id: string; readonly versionId: string }
  /** 仅跳过已通过其他方式满足的非阻塞项（如已有中文字体、已有可用 bwrap 或可读 CA 包）。 */
  readonly skipPackages?: ReadonlySet<string>
  /** 仅用于单测覆盖探测命令。 */
  readonly runProbe?: (file: string, args: readonly string[], maxBuffer?: number) => Promise<{ readonly ok: boolean; readonly stdout: string }>
  readonly resolveExecutables?: () => Promise<{
    readonly sudoPath?: string
    readonly aptGetPath?: string
    readonly dpkgQueryPath?: string
    readonly envPath?: string
  }>
}

export interface InstallLinuxAptDependenciesOptions {
  readonly signal?: AbortSignal
  readonly logger?: BrowserDiagnosticLogger
  readonly runCommand?: AptCommandRunner
}

/** 构造 `apt-get update` 参数，限定网络与 dpkg 锁等待超时，避免后台 apt 锁冲突或永久挂起。 */
export function buildAptUpdateArgs(): string[] {
  return [...APT_COMMON_OPTIONS, 'update']
}

/** 构造非交互 `apt-get install` 参数，仅安装固定白名单包并抑制 conffile 交互提示。 */
export function buildAptInstallArgs(packages: readonly string[]): string[] {
  return [
    '-y',
    '-q',
    ...APT_COMMON_OPTIONS,
    '-o', 'Dpkg::Options::=--force-confdef',
    '-o', 'Dpkg::Options::=--force-confold',
    'install',
    '--no-install-recommends',
    ...packages,
  ]
}

/** 构造非交互 `sudo -n` 参数列表，始终禁用 shell 解析。 */
export function buildAptSudoArgs(
  target: Pick<LinuxAptDependencyTarget, 'aptGetPath' | 'envPath'>,
  aptArgs: readonly string[],
): string[] {
  return target.envPath
    ? ['-n', '--', target.envPath, 'DEBIAN_FRONTEND=noninteractive', target.aptGetPath, ...aptArgs]
    : ['-n', '--', target.aptGetPath, ...aptArgs]
}

/**
 * 解析 `dpkg-query -W -f=${Package}\t${db:Status-Status}\t${Provides}\n` 输出，
 * 提取已安装的实际包名与虚拟提供名（用于兼容 t64 过渡包）。
 */
export function parseDpkgInstalledPackages(output: string): Set<string> {
  const installed = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue
    const [pkg, status, provides = ''] = line.split('\t')
    if (!pkg || status?.trim() !== 'installed') continue
    const normalizedPkg = pkg.trim().toLowerCase()
    if (PACKAGE_NAME.test(normalizedPkg)) installed.add(normalizedPkg)
    if (!provides.trim()) continue
    for (const entry of provides.split(',')) {
      const provided = entry.trim().split(/[\s(:]/, 1)[0]?.toLowerCase()
      if (provided && PACKAGE_NAME.test(provided)) installed.add(provided)
    }
  }
  return installed
}

async function trustedRootExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate)
      const info = await stat(resolved)
      if (!info.isFile() || info.uid !== 0 || (info.mode & 0o002) !== 0) continue
      await access(resolved, constants.X_OK)
      return resolved
    } catch { /* 继续尝试下一个标准系统路径。 */ }
  }
  return undefined
}

async function defaultResolveExecutables() {
  const [sudoPath, aptGetPath, dpkgQueryPath, envPath] = await Promise.all([
    trustedRootExecutable(SUDO_CANDIDATES),
    trustedRootExecutable(APT_GET_CANDIDATES),
    trustedRootExecutable(DPKG_QUERY_CANDIDATES),
    trustedRootExecutable(ENV_CANDIDATES),
  ])
  return { sudoPath, aptGetPath, dpkgQueryPath, envPath }
}

async function defaultRunProbe(file: string, args: readonly string[], maxBuffer = 64 * 1024): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  try {
    const { stdout } = await executeFile(file, args, {
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer,
      env: CLEAN_ENV,
    })
    return { ok: true, stdout }
  } catch {
    return { ok: false, stdout: '' }
  }
}

/**
 * 探测 APT 宿主机缺失的浏览器系统依赖，并在存在缺失项时检查非交互 `sudo -n` 授权。
 * 无缺失包时不触碰 `sudo`；无免密授权或非 APT 发行版返回 `undefined` 以回退手动命令引导。
 */
export async function probeLinuxAptDependencies(
  options: ProbeLinuxAptDependenciesOptions = {},
): Promise<LinuxAptDependencyTarget | undefined> {
  const resolveExecutables = options.resolveExecutables ?? defaultResolveExecutables
  const runProbe = options.runProbe ?? defaultRunProbe
  const { sudoPath, aptGetPath, dpkgQueryPath, envPath } = await resolveExecutables()
  if (!aptGetPath || !dpkgQueryPath) return undefined

  const required = resolveLinuxBrowserAptPackages(options.distribution)
    .filter(pkg => !options.skipPackages?.has(pkg))
  if (!required.length) return undefined

  const dpkgResult = await runProbe(dpkgQueryPath, ['-W', '-f=${Package}\t${db:Status-Status}\t${Provides}\n'], 2 * 1024 * 1024)
  if (!dpkgResult.ok) return undefined
  const installed = parseDpkgInstalledPackages(dpkgResult.stdout)
  const missing = required.filter(pkg => !installed.has(pkg))
  if (!missing.length || !sudoPath) return undefined

  const updateArgs = buildAptUpdateArgs()
  const installArgs = buildAptInstallArgs(missing)

  // 优先通过 env 显式注入 DEBIAN_FRONTEND=noninteractive，避免 sudo env_reset 清除。
  if (envPath) {
    const canListEnv = (await runProbe(sudoPath, ['-n', '-l', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, ...updateArgs])).ok
      && (await runProbe(sudoPath, ['-n', '-l', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, ...installArgs])).ok
    if (canListEnv) {
      return { sudoPath, aptGetPath, envPath, packages: missing }
    }
  }

  // 兼容仅放行 /usr/bin/apt-get 的收敛 sudoers 规则。
  const canListDirect = (await runProbe(sudoPath, ['-n', '-l', '--', aptGetPath, ...updateArgs])).ok
    && (await runProbe(sudoPath, ['-n', '-l', '--', aptGetPath, ...installArgs])).ok
  if (canListDirect) {
    return { sudoPath, aptGetPath, packages: missing }
  }

  // 兼容配置了 listpw=always 但具备 NOPASSWD 的主机，用只读 --version 复核免密执行能力。
  if (envPath && (await runProbe(sudoPath, ['-n', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, '--version'])).ok) {
    return { sudoPath, aptGetPath, envPath, packages: missing }
  }
  if ((await runProbe(sudoPath, ['-n', '--', aptGetPath, '--version'])).ok) {
    return { sudoPath, aptGetPath, packages: missing }
  }

  return undefined
}

function defaultRunAptCommand(
  file: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
): Promise<AptCommandResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    const child = spawn(file, [...args], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: CLEAN_ENV,
    })
    let tail = ''
    let timedOut = false
    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      tail += text
      if (tail.length > MAX_OUTPUT_TAIL_CHARS) tail = tail.slice(-MAX_OUTPUT_TAIL_CHARS)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    const tryTerminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      // setuid root 的 sudo 无法被非 root 进程发信号，忽略 EPERM 并等待 dpkg 安全收口。
      try { child.kill('SIGTERM') } catch { /* 忽略 EPERM/ESRCH。 */ }
    }
    const onAbort = () => tryTerminate()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      tryTerminate()
    }, options.timeoutMs)
    timer.unref()

    child.once('error', (error) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (timedOut) {
        reject(new Error(`APT command timed out after ${options.timeoutMs}ms`))
        return
      }
      resolve({ code, signal, output: tail.trim() })
    })
  })
}

/**
 * 通过非交互 `sudo -n apt-get` 安装固定白名单内的浏览器系统依赖。
 * 拒绝任何白名单外的包名，原始命令输出仅写服务端诊断日志，对外抛出稳定错误码 `BROWSER_INSTALL_FAILED`。
 *
 * @throws {BrowserAccessError} 包名非法、授权失效或 APT 执行失败时抛出 `BROWSER_INSTALL_FAILED`
 */
export async function installLinuxAptDependencies(
  target: LinuxAptDependencyTarget,
  options: InstallLinuxAptDependenciesOptions = {},
): Promise<void> {
  const { signal, logger } = options
  const runCommand = options.runCommand ?? defaultRunAptCommand
  signal?.throwIfAborted()

  const packages = [...new Set(target.packages)]
  if (!path.isAbsolute(target.sudoPath) || !path.isAbsolute(target.aptGetPath)
    || (target.envPath !== undefined && !path.isAbsolute(target.envPath))
    || !packages.length || !packages.every(pkg => PACKAGE_NAME.test(pkg) && ALLOWED_APT_PACKAGES.has(pkg))) {
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }

  const runStage = async (stage: 'update' | 'install', aptArgs: readonly string[], timeoutMs: number) => {
    signal?.throwIfAborted()
    const result = await runCommand(target.sudoPath, buildAptSudoArgs(target, aptArgs), { signal, timeoutMs })
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (result.code !== 0) {
      logger?.log('error', 'ManagedBrowser', '安装 Linux 浏览器系统依赖失败', {
        stage,
        packagesCount: packages.length,
        exitCode: result.code,
        signal: result.signal,
        ...(result.output ? { output: result.output } : {}),
      })
      throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
    }
  }

  try {
    await runStage('update', buildAptUpdateArgs(), UPDATE_TIMEOUT_MS)
    await runStage('install', buildAptInstallArgs(packages), INSTALL_TIMEOUT_MS)
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (error instanceof BrowserAccessError) throw error
    logger?.log('error', 'ManagedBrowser', '执行 Linux 浏览器系统依赖安装命令异常', {
      error: error instanceof Error ? error.message : String(error),
    })
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }
}
