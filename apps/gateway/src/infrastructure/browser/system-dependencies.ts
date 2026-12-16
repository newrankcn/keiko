import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs, { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveLinuxBrowserAptPackages } from '@keiko/protocol/gateway'
import { BrowserAccessError } from './access.js'
import {
  STANDARD_CHROME_COMPANION_PACKAGES,
  STANDARD_SELKIES_EXECUTABLE,
} from './catalog.js'
import type { BrowserDiagnosticLogger } from './process.js'

const executeFile = promisify(execFile)

const SUDO_CANDIDATES = ['/usr/bin/sudo', '/bin/sudo'] as const
const APT_GET_CANDIDATES = ['/usr/bin/apt-get', '/bin/apt-get'] as const
const DPKG_QUERY_CANDIDATES = ['/usr/bin/dpkg-query', '/bin/dpkg-query'] as const
const ENV_CANDIDATES = ['/usr/bin/env', '/bin/env'] as const
const INSTALL_CANDIDATES = ['/usr/bin/install', '/bin/install'] as const
const MV_CANDIDATES = ['/usr/bin/mv', '/bin/mv'] as const
const RM_CANDIDATES = ['/usr/bin/rm', '/bin/rm'] as const
const GOOGLE_CHROME_DEFAULTS_PATH = '/etc/default/google-chrome'
const GOOGLE_CHROME_DEFAULTS_CONTENT = 'repo_add_once="false"\nrepo_reenable_on_distupgrade="false"\n'
const GOOGLE_CHROME_PACKAGE_NAME = 'google-chrome-stable'
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,63}$/
const MAX_OUTPUT_TAIL_CHARS = 4096
const UPDATE_TIMEOUT_MS = 120_000
const INSTALL_TIMEOUT_MS = 300_000
const FILE_OP_TIMEOUT_MS = 30_000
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
const APT_DPKG_NONINTERACTIVE_OPTIONS = [
  '-o', 'Dpkg::Options::=--force-confdef',
  '-o', 'Dpkg::Options::=--force-confold',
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

/** 已确认具备非交互 `sudo -n` 授权的 Linux 标准系统安装执行目标（Chrome APT 安装 + Selkies 标准目录安装）。 */
export interface LinuxStandardInstallerTarget {
  readonly sudoPath: string
  readonly aptGetPath: string
  readonly installPath: string
  readonly mvPath: string
  readonly rmPath: string
  readonly envPath?: string
}

/** 单次系统命令子进程执行结果，便于单测注入确定性替身。 */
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

export type ProbeCommandRunner = (
  file: string,
  args: readonly string[],
  maxBuffer?: number,
) => Promise<{ readonly ok: boolean; readonly stdout: string }>

export interface ProbeLinuxAptDependenciesOptions {
  readonly distribution?: { readonly id: string; readonly versionId: string }
  /** 仅跳过已通过其他方式满足的非阻塞项（如已有中文字体、已有可用 bwrap 或可读 CA 包）。 */
  readonly skipPackages?: ReadonlySet<string>
  /** 仅用于单测覆盖探测命令。 */
  readonly runProbe?: ProbeCommandRunner
  readonly resolveExecutables?: () => Promise<{
    readonly sudoPath?: string
    readonly aptGetPath?: string
    readonly dpkgQueryPath?: string
    readonly envPath?: string
  }>
}

export interface ProbeLinuxStandardInstallerOptions {
  readonly runProbe?: ProbeCommandRunner
  readonly resolveExecutables?: () => Promise<{
    readonly sudoPath?: string
    readonly aptGetPath?: string
    readonly installPath?: string
    readonly mvPath?: string
    readonly rmPath?: string
    readonly envPath?: string
  }>
}

export interface InstallLinuxAptDependenciesOptions {
  readonly signal?: AbortSignal
  readonly logger?: BrowserDiagnosticLogger
  readonly runCommand?: AptCommandRunner
}

export interface StandardChromeInstallOptions extends InstallLinuxAptDependenciesOptions {
  /** 可选覆盖 `/etc/default/google-chrome` 路径检查，仅供单测隔离宿主机状态。 */
  readonly defaultsFilePath?: string
  /** 可选覆盖中转临时根目录，仅供单测使用。 */
  readonly stagingBaseDir?: string
}

export interface StandardSelkiesInstallOptions extends InstallLinuxAptDependenciesOptions {
  /** 标准目标路径，默认 `/usr/local/bin/selkies`。 */
  readonly targetExecutable?: string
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
    ...APT_DPKG_NONINTERACTIVE_OPTIONS,
    'install',
    '--no-install-recommends',
    ...packages,
  ]
}

/** 构造标准安装本地 Chrome `.deb` 与配套系统包的 `apt-get install` 参数；支持版本降级切换。 */
export function buildStandardChromeAptInstallArgs(debPath: string): string[] {
  return [
    '-y',
    '-q',
    ...APT_COMMON_OPTIONS,
    ...APT_DPKG_NONINTERACTIVE_OPTIONS,
    'install',
    '--no-install-recommends',
    '--allow-downgrades',
    debPath,
    ...STANDARD_CHROME_COMPANION_PACKAGES,
  ]
}

/** 构造卸载标准安装 `google-chrome-stable` 的 `apt-get remove` 参数，保留公共依赖与用户 Profile。 */
export function buildStandardChromeAptRemoveArgs(): string[] {
  return [
    '-y',
    '-q',
    ...APT_COMMON_OPTIONS,
    ...APT_DPKG_NONINTERACTIVE_OPTIONS,
    'remove',
    GOOGLE_CHROME_PACKAGE_NAME,
  ]
}

/** 构造非交互 `sudo -n` 调用 `apt-get` 的参数列表，始终禁用 shell 解析。 */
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

async function defaultResolveAptExecutables() {
  const [sudoPath, aptGetPath, dpkgQueryPath, envPath] = await Promise.all([
    trustedRootExecutable(SUDO_CANDIDATES),
    trustedRootExecutable(APT_GET_CANDIDATES),
    trustedRootExecutable(DPKG_QUERY_CANDIDATES),
    trustedRootExecutable(ENV_CANDIDATES),
  ])
  return { sudoPath, aptGetPath, dpkgQueryPath, envPath }
}

async function defaultResolveStandardExecutables() {
  const [sudoPath, aptGetPath, installPath, mvPath, rmPath, envPath] = await Promise.all([
    trustedRootExecutable(SUDO_CANDIDATES),
    trustedRootExecutable(APT_GET_CANDIDATES),
    trustedRootExecutable(INSTALL_CANDIDATES),
    trustedRootExecutable(MV_CANDIDATES),
    trustedRootExecutable(RM_CANDIDATES),
    trustedRootExecutable(ENV_CANDIDATES),
  ])
  return { sudoPath, aptGetPath, installPath, mvPath, rmPath, envPath }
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

async function canRunSudoTool(
  sudoPath: string,
  command: readonly string[],
  versionCheck: readonly string[],
  runProbe: ProbeCommandRunner,
): Promise<boolean> {
  if ((await runProbe(sudoPath, ['-n', '-l', '--', ...command])).ok) return true
  return (await runProbe(sudoPath, ['-n', '--', ...versionCheck])).ok
}

async function resolveSudoAptMode(
  sudoPath: string,
  aptGetPath: string,
  envPath: string | undefined,
  updateArgs: readonly string[],
  installArgs: readonly string[],
  runProbe: ProbeCommandRunner,
): Promise<{ readonly authorized: boolean; readonly envPath?: string }> {
  if (envPath) {
    const canListEnv = (await runProbe(sudoPath, ['-n', '-l', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, ...updateArgs])).ok
      && (await runProbe(sudoPath, ['-n', '-l', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, ...installArgs])).ok
    if (canListEnv) return { authorized: true, envPath }
  }
  const canListDirect = (await runProbe(sudoPath, ['-n', '-l', '--', aptGetPath, ...updateArgs])).ok
    && (await runProbe(sudoPath, ['-n', '-l', '--', aptGetPath, ...installArgs])).ok
  if (canListDirect) return { authorized: true }
  if (envPath && (await runProbe(sudoPath, ['-n', '--', envPath, 'DEBIAN_FRONTEND=noninteractive', aptGetPath, '--version'])).ok) {
    return { authorized: true, envPath }
  }
  if ((await runProbe(sudoPath, ['-n', '--', aptGetPath, '--version'])).ok) {
    return { authorized: true }
  }
  return { authorized: false }
}

/**
 * 探测当前 Linux APT 宿主机是否具备标准安装所需的非交互 `sudo -n` 权限。
 * 覆盖 `apt-get`（Chrome DEB 及依赖）与 `install`/`mv`/`rm`（Selkies 标准路径安装与卸载）。
 */
export async function probeLinuxStandardInstaller(
  options: ProbeLinuxStandardInstallerOptions = {},
): Promise<LinuxStandardInstallerTarget | undefined> {
  const resolveExecutables = options.resolveExecutables ?? defaultResolveStandardExecutables
  const runProbe = options.runProbe ?? defaultRunProbe
  const { sudoPath, aptGetPath, installPath, mvPath, rmPath, envPath } = await resolveExecutables()
  if (!sudoPath || !aptGetPath || !installPath || !mvPath || !rmPath) return undefined

  const aptMode = await resolveSudoAptMode(
    sudoPath,
    aptGetPath,
    envPath,
    buildAptUpdateArgs(),
    buildStandardChromeAptInstallArgs('/tmp/google-chrome-stable.deb'),
    runProbe,
  )
  if (!aptMode.authorized) return undefined

  const [canInstall, canMove, canRemove] = await Promise.all([
    canRunSudoTool(sudoPath, [installPath, '--version'], [installPath, '--version'], runProbe),
    canRunSudoTool(sudoPath, [mvPath, '--version'], [mvPath, '--version'], runProbe),
    canRunSudoTool(sudoPath, [rmPath, '--version'], [rmPath, '--version'], runProbe),
  ])
  if (!canInstall || !canMove || !canRemove) return undefined

  return {
    sudoPath,
    aptGetPath,
    installPath,
    mvPath,
    rmPath,
    ...(aptMode.envPath ? { envPath: aptMode.envPath } : {}),
  }
}

/**
 * 探测 APT 宿主机缺失的浏览器系统依赖，并在存在缺失项时检查非交互 `sudo -n` 授权。
 * 无缺失包时不触碰 `sudo`；无免密授权或非 APT 发行版返回 `undefined` 以回退手动命令引导。
 */
export async function probeLinuxAptDependencies(
  options: ProbeLinuxAptDependenciesOptions = {},
): Promise<LinuxAptDependencyTarget | undefined> {
  const resolveExecutables = options.resolveExecutables ?? defaultResolveAptExecutables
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

  const aptMode = await resolveSudoAptMode(
    sudoPath,
    aptGetPath,
    envPath,
    buildAptUpdateArgs(),
    buildAptInstallArgs(missing),
    runProbe,
  )
  if (!aptMode.authorized) return undefined

  return {
    sudoPath,
    aptGetPath,
    ...(aptMode.envPath ? { envPath: aptMode.envPath } : {}),
    packages: missing,
  }
}

function defaultRunCommand(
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
        reject(new Error(`System command timed out after ${options.timeoutMs}ms`))
        return
      }
      resolve({ code, signal, output: tail.trim() })
    })
  })
}

async function runCheckedCommand(
  file: string,
  args: readonly string[],
  stage: string,
  timeoutMs: number,
  options: InstallLinuxAptDependenciesOptions,
  extra?: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { signal, logger } = options
  const runCommand = options.runCommand ?? defaultRunCommand
  signal?.throwIfAborted()
  let result: AptCommandResult
  try {
    result = await runCommand(file, args, { signal, timeoutMs })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    logger?.log('error', 'ManagedBrowser', '执行 Linux 浏览器标准安装命令异常', {
      stage,
      ...extra,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  if (result.code !== 0) {
    logger?.log('error', 'ManagedBrowser', '执行 Linux 浏览器标准安装命令失败', {
      stage,
      ...extra,
      exitCode: result.code,
      signal: result.signal,
      ...(result.output ? { output: result.output } : {}),
    })
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }
}

function assertValidInstallerTarget(
  installer: LinuxStandardInstallerTarget,
  logger?: BrowserDiagnosticLogger,
): void {
  if (!path.isAbsolute(installer.sudoPath) || !path.isAbsolute(installer.aptGetPath)
    || !path.isAbsolute(installer.installPath) || !path.isAbsolute(installer.mvPath)
    || !path.isAbsolute(installer.rmPath)
    || (installer.envPath !== undefined && !path.isAbsolute(installer.envPath))) {
    logger?.log('error', 'ManagedBrowser', 'Linux 浏览器标准安装器路径校验失败')
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }
}

/**
 * 通过标准 APT 方式安装已校验大小与 SHA-256 的 Chrome `.deb` 到 `/opt/google/chrome`，
 * 自动解决全部动态共享库并一并补齐 `bubblewrap`、中文字体与证书。
 * 首次安装前若 `/etc/default/google-chrome` 不存在，预置关闭自动写入 Google 仓库源，避免国内网络下破坏后续 `apt-get update`。
 */
export async function installStandardChromeDeb(
  installer: LinuxStandardInstallerTarget,
  verifiedDebPath: string,
  options: StandardChromeInstallOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted()
  assertValidInstallerTarget(installer, options.logger)
  if (!path.isAbsolute(verifiedDebPath) || !verifiedDebPath.endsWith('.deb')) {
    options.logger?.log('error', 'ManagedBrowser', 'Chrome DEB 安装包路径校验失败')
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }

  // APT 沙箱 `_apt` 账号不能穿透 0700 私有目录，将已校验的 DEB 复制到 0755 临时目录（0644 权限）后安装并立即清理。
  const stagingBase = options.stagingBaseDir ?? os.tmpdir()
  const publicDir = fs.mkdtempSync(path.join(stagingBase, 'keiko-browser-deb-'))
  fs.chmodSync(publicDir, 0o755)
  const debName = path.basename(verifiedDebPath)
  const publicDebPath = path.join(publicDir, debName)
  const defaultsFilePath = options.defaultsFilePath ?? GOOGLE_CHROME_DEFAULTS_PATH

  try {
    fs.copyFileSync(verifiedDebPath, publicDebPath)
    fs.chmodSync(publicDebPath, 0o644)

    if (!fs.existsSync(defaultsFilePath)) {
      const stagedDefaults = path.join(publicDir, 'google-chrome.defaults')
      fs.writeFileSync(stagedDefaults, GOOGLE_CHROME_DEFAULTS_CONTENT, { mode: 0o644, flush: true })
      const defaultsDir = path.dirname(defaultsFilePath)
      await runCheckedCommand(
        installer.sudoPath,
        ['-n', '--', installer.installPath, '-d', '-o', 'root', '-g', 'root', '-m', '0755', defaultsDir],
        'chrome-defaults-dir',
        FILE_OP_TIMEOUT_MS,
        options,
      )
      await runCheckedCommand(
        installer.sudoPath,
        ['-n', '--', installer.installPath, '-o', 'root', '-g', 'root', '-m', '0644', stagedDefaults, defaultsFilePath],
        'chrome-defaults-file',
        FILE_OP_TIMEOUT_MS,
        options,
      )
    }

    await runCheckedCommand(
      installer.sudoPath,
      buildAptSudoArgs(installer, buildAptUpdateArgs()),
      'chrome-apt-update',
      UPDATE_TIMEOUT_MS,
      options,
    )
    await runCheckedCommand(
      installer.sudoPath,
      buildAptSudoArgs(installer, buildStandardChromeAptInstallArgs(publicDebPath)),
      'chrome-apt-install',
      INSTALL_TIMEOUT_MS,
      options,
    )
  } finally {
    fs.rmSync(publicDir, { recursive: true, force: true })
  }
}

/**
 * 将已通过 SHA-256 与 `--version` 核验的 Selkies 原子安装到标准路径 `/usr/local/bin/selkies`（`root:root 0755`）。
 */
export async function installStandardSelkiesBinary(
  installer: LinuxStandardInstallerTarget,
  stagedExecutable: string,
  options: StandardSelkiesInstallOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted()
  assertValidInstallerTarget(installer, options.logger)
  const targetExecutable = options.targetExecutable ?? STANDARD_SELKIES_EXECUTABLE
  if (!path.isAbsolute(stagedExecutable) || !path.isAbsolute(targetExecutable)) {
    options.logger?.log('error', 'ManagedBrowser', 'Selkies 标准安装路径校验失败')
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }

  const targetDir = path.dirname(targetExecutable)
  const tempTarget = path.join(targetDir, `.selkies-${crypto.randomUUID()}.tmp`)
  let stagedOnSystem = false

  try {
    await runCheckedCommand(
      installer.sudoPath,
      ['-n', '--', installer.installPath, '-d', '-o', 'root', '-g', 'root', '-m', '0755', targetDir],
      'selkies-install-dir',
      FILE_OP_TIMEOUT_MS,
      options,
    )
    await runCheckedCommand(
      installer.sudoPath,
      ['-n', '--', installer.installPath, '-o', 'root', '-g', 'root', '-m', '0755', stagedExecutable, tempTarget],
      'selkies-install-stage',
      FILE_OP_TIMEOUT_MS,
      options,
    )
    stagedOnSystem = true
    await runCheckedCommand(
      installer.sudoPath,
      ['-n', '--', installer.mvPath, '-f', '--', tempTarget, targetExecutable],
      'selkies-install-activate',
      FILE_OP_TIMEOUT_MS,
      options,
    )
    stagedOnSystem = false
  } finally {
    if (stagedOnSystem) {
      const cleanupRunner = options.runCommand ?? defaultRunCommand
      await cleanupRunner(installer.sudoPath, ['-n', '--', installer.rmPath, '-f', '--', tempTarget], {
        timeoutMs: FILE_OP_TIMEOUT_MS,
      }).catch(() => undefined)
    }
  }
}

/** 卸载由 Keiko 标准安装的 `google-chrome-stable` 系统包，保留公共系统库与用户 Profile。 */
export async function uninstallStandardChromePackage(
  installer: LinuxStandardInstallerTarget,
  options: InstallLinuxAptDependenciesOptions = {},
): Promise<void> {
  assertValidInstallerTarget(installer, options.logger)
  await runCheckedCommand(
    installer.sudoPath,
    buildAptSudoArgs(installer, buildStandardChromeAptRemoveArgs()),
    'chrome-apt-remove',
    INSTALL_TIMEOUT_MS,
    options,
  )
}

/** 删除由 Keiko 标准安装的 `/usr/local/bin/selkies`。 */
export async function uninstallStandardSelkiesBinary(
  installer: LinuxStandardInstallerTarget,
  options: StandardSelkiesInstallOptions = {},
): Promise<void> {
  assertValidInstallerTarget(installer, options.logger)
  const targetExecutable = options.targetExecutable ?? STANDARD_SELKIES_EXECUTABLE
  if (!path.isAbsolute(targetExecutable)) {
    options.logger?.log('error', 'ManagedBrowser', 'Selkies 卸载路径校验失败')
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }
  await runCheckedCommand(
    installer.sudoPath,
    ['-n', '--', installer.rmPath, '-f', '--', targetExecutable],
    'selkies-remove',
    FILE_OP_TIMEOUT_MS,
    options,
  )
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
  options.signal?.throwIfAborted()

  const packages = [...new Set(target.packages)]
  if (!path.isAbsolute(target.sudoPath) || !path.isAbsolute(target.aptGetPath)
    || (target.envPath !== undefined && !path.isAbsolute(target.envPath))
    || !packages.length || !packages.every(pkg => PACKAGE_NAME.test(pkg) && ALLOWED_APT_PACKAGES.has(pkg))) {
    options.logger?.log('error', 'ManagedBrowser', 'Linux 浏览器系统依赖安装参数校验失败', {
      packagesCount: packages.length,
    })
    throw new BrowserAccessError('BROWSER_INSTALL_FAILED')
  }

  await runCheckedCommand(
    target.sudoPath,
    buildAptSudoArgs(target, buildAptUpdateArgs()),
    'update',
    UPDATE_TIMEOUT_MS,
    options,
    { packagesCount: packages.length },
  )
  await runCheckedCommand(
    target.sudoPath,
    buildAptSudoArgs(target, buildAptInstallArgs(packages)),
    'install',
    INSTALL_TIMEOUT_MS,
    options,
    { packagesCount: packages.length },
  )
}
