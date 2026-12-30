import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  normalizeSandboxPlatform,
  resolveSandboxRuntimeLimits,
  type SandboxCapabilityPort,
  type SandboxCapabilityReasonCode,
  type SandboxCapabilitySummary,
  type SandboxEffectiveLimits,
  type SandboxHostResources,
  type SandboxPlatform,
  type SandboxRuntimeInfo,
  type SandboxSettings,
} from '@keiko/protocol'
import { redactSensitiveText, type FileLogger } from '../file-logger.js'
import { buildLinuxX64SeccompBpf } from './seccomp-bpf.js'

/** 探针内部结果；diagnostic 只用于服务端日志，不进入对外能力摘要。 */
export interface LinuxSandboxProbeOutcome {
  ok: boolean
  reasonCode?: SandboxCapabilityReasonCode
  message?: string
  runtime?: SandboxRuntimeInfo
  diagnostic?: {
    stage: string
    exitCode?: number | null
    signal?: NodeJS.Signals | null
    errorCode?: string
    stderr?: string
  }
}

export type LinuxSandboxProbeRunner = (options: {
  bwrapPath: string
  pythonPath: string
  limits: SandboxEffectiveLimits
}) => Promise<LinuxSandboxProbeOutcome>

/** 实例级自检依赖；启动和手动重检共用同一日志出口。 */
export interface SandboxCapabilityServiceOptions {
  logger?: Pick<FileLogger, 'log'>
  /** 测试覆盖平台标识；生产环境省略，直接读取 process.platform。 */
  platform?: string
  /** 测试覆盖架构标识；生产环境省略，直接读取 process.arch。 */
  arch?: string
  /** 测试覆盖宿主机/容器资源事实；生产环境省略，自动只读探测。 */
  resources?: SandboxHostResources
  /** 测试注入探针执行器；生产环境仅在未显式禁用的 Linux x64 上执行真实 bwrap 探针。 */
  probeRunner?: LinuxSandboxProbeRunner
}

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap'
const DEFAULT_PYTHON_PATH = '/usr/bin/python3'
const DEFAULT_SEARCH_DIRS = ['/usr/bin', '/usr/local/bin'] as const
const PROBE_TIMEOUT_MS = 10_000
const MAX_PROBE_STDERR_CHARS = 4096
const SANDBOX_DISABLED_MESSAGE = '沙盒模式已在服务端配置中显式关闭（sandbox.enabled = false）。'

/**
 * 解析沙盒依赖可执行文件（bwrap / python3）绝对路径。
 * 显式配置了路径时严格使用配置值（不回退 PATH）；省略时依次扫描 PATH 与标准系统目录。
 */
export function resolveSandboxExecutablePath(
  configured: string | undefined,
  binaryName: string,
  fallbackPath: string,
  envPath: string | undefined = process.env.PATH,
): string {
  if (configured) return configured
  const seenDirs = new Set<string>()
  const searchDirs: string[] = []
  for (const rawDir of (envPath ?? '').split(path.delimiter)) {
    const trimmed = rawDir.trim()
    if (!trimmed || !path.isAbsolute(trimmed) || seenDirs.has(trimmed)) continue
    seenDirs.add(trimmed)
    searchDirs.push(trimmed)
  }
  for (const dir of DEFAULT_SEARCH_DIRS) {
    if (!seenDirs.has(dir)) {
      seenDirs.add(dir)
      searchDirs.push(dir)
    }
  }
  for (const dir of searchDirs) {
    const candidate = path.join(dir, binaryName)
    if (isExecutableFile(candidate)) return candidate
  }
  return fallbackPath
}

/** 平台不支持文案：严格只显示当前 Gateway 所在系统名称。 */
export function formatPlatformUnsupportedMessage(platform: SandboxPlatform): string {
  if (platform === 'darwin') return '沙盒仅支持 Linux，当前服务运行在 macOS。'
  if (platform === 'win32') return '沙盒仅支持 Linux，当前服务运行在 Windows。'
  return '沙盒仅支持 Linux。'
}

/** 只读读取 Linux cgroup v2/v1 配额以感知容器有效 CPU 与内存上限，无需写权限或委派。 */
export function detectSandboxHostResources(platform: string = process.platform): SandboxHostResources {
  const hostCpus = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 1)
  const hostMemoryBytes = Math.max(256 * 1024 * 1024, os.totalmem())
  if (platform !== 'linux') {
    return { effectiveCpus: hostCpus, effectiveMemoryBytes: hostMemoryBytes }
  }

  let effectiveCpus = hostCpus
  let effectiveMemoryBytes = hostMemoryBytes

  // cgroup v2 CPU 配额："<quota> <period>" 或 "max <period>"
  const cpuMax = readSmallText('/sys/fs/cgroup/cpu.max')
  if (cpuMax) {
    const [quotaRaw, periodRaw] = cpuMax.trim().split(/\s+/)
    const quota = quotaRaw && quotaRaw !== 'max' ? Number(quotaRaw) : NaN
    const period = periodRaw ? Number(periodRaw) : NaN
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      effectiveCpus = Math.max(1, Math.min(effectiveCpus, Math.ceil(quota / period)))
    }
  } else {
    // cgroup v1 CPU 配额兜底
    const quota = Number(readSmallText('/sys/fs/cgroup/cpu/cpu.cfs_quota_us')?.trim())
    const period = Number(readSmallText('/sys/fs/cgroup/cpu/cpu.cfs_period_us')?.trim())
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      effectiveCpus = Math.max(1, Math.min(effectiveCpus, Math.ceil(quota / period)))
    }
  }

  // cgroup v2 / v1 内存上限
  const memMaxRaw = readSmallText('/sys/fs/cgroup/memory.max')?.trim()
    ?? readSmallText('/sys/fs/cgroup/memory/memory.limit_in_bytes')?.trim()
  if (memMaxRaw && memMaxRaw !== 'max') {
    const parsed = Number(memMaxRaw)
    if (Number.isFinite(parsed) && parsed >= 256 * 1024 * 1024 && parsed < hostMemoryBytes) {
      effectiveMemoryBytes = Math.floor(parsed)
    }
  }

  return { effectiveCpus, effectiveMemoryBytes }
}

/**
 * 实例级本地沙盒能力服务。
 * 非 Linux 平台直接判定不支持且绝不执行任何 bwrap/Python 探针；
 * Linux x86_64 默认启用（仅显式配置 sandbox.enabled = false 时关闭），通过固定无业务数据的受限探针
 * 验证命名空间、seccomp、tmpfs --size 与进程组暂停/终止闭环，并收集非敏感 Python 版本与预装分析库清单。
 */
export class SandboxCapabilityService implements SandboxCapabilityPort {
  private readonly platform: SandboxPlatform
  private readonly arch: string
  private readonly settings?: SandboxSettings
  private readonly effectiveLimits: SandboxEffectiveLimits
  private readonly probeRunner: LinuxSandboxProbeRunner
  private readonly logger?: Pick<FileLogger, 'log'>
  private summary: SandboxCapabilitySummary
  private runtimeCheck?: () => void
  private probeInFlight?: Promise<SandboxCapabilitySummary>
  private resolvedBwrapPath?: string
  private resolvedPythonPath?: string

  constructor(settings?: SandboxSettings, options: SandboxCapabilityServiceOptions = {}) {
    this.platform = normalizeSandboxPlatform(options.platform ?? process.platform)
    this.arch = options.arch ?? process.arch
    this.settings = settings
    const resources = options.resources ?? detectSandboxHostResources(this.platform)
    this.effectiveLimits = resolveSandboxRuntimeLimits(resources, settings)
    this.probeRunner = options.probeRunner ?? runRealLinuxSandboxProbe
    this.logger = options.logger
    this.summary = this.computeInitialSummary()
  }

  getBwrapPath(): string {
    return this.resolvedBwrapPath ?? resolveSandboxExecutablePath(
      this.settings?.bwrapPath,
      'bwrap',
      DEFAULT_BWRAP_PATH,
    )
  }

  getPythonPath(): string {
    return this.resolvedPythonPath ?? resolveSandboxExecutablePath(
      this.settings?.pythonPath,
      'python3',
      DEFAULT_PYTHON_PATH,
    )
  }

  getEffectiveLimits(): SandboxEffectiveLimits {
    return { ...this.effectiveLimits }
  }

  getSummary(): SandboxCapabilitySummary {
    return {
      ...this.summary,
      ...(this.summary.effectiveLimits ? { effectiveLimits: { ...this.summary.effectiveLimits } } : {}),
      ...(this.summary.runtime
        ? {
            runtime: {
              pythonVersion: this.summary.runtime.pythonVersion,
              packages: [...this.summary.runtime.packages],
            },
          }
        : {}),
    }
  }

  /** Gateway 装配后，启动与在线重检都须通过实际运行目录和脚本校验。 */
  installRuntimeCheck(check: () => void): void {
    this.runtimeCheck = check
  }

  /** 启动期执行真实 Linux 隔离自检；非 Linux / 显式关闭 / 不支持架构直接返回，不触发探针。 */
  async initialize(): Promise<SandboxCapabilitySummary> {
    return this.runProbeSerialized()
  }

  /** 重新执行实例级沙盒自检并热刷新缓存摘要；并发调用串行合并，避免竞态覆盖。 */
  async reprobe(): Promise<SandboxCapabilitySummary> {
    return this.runProbeSerialized()
  }

  private async runProbeSerialized(): Promise<SandboxCapabilitySummary> {
    if (this.probeInFlight) return this.probeInFlight
    const task = this.executeProbe().finally(() => {
      if (this.probeInFlight === task) this.probeInFlight = undefined
    })
    this.probeInFlight = task
    return task
  }

  private async executeProbe(): Promise<SandboxCapabilitySummary> {
    if (this.platform !== 'linux') {
      this.summary = this.computeInitialSummary()
      return this.getSummary()
    }
    if (this.settings?.enabled === false) {
      this.summary = {
        available: false,
        status: 'disabled',
        platform: this.platform,
        arch: this.arch,
        reasonCode: 'SANDBOX_DISABLED',
        message: SANDBOX_DISABLED_MESSAGE,
        effectiveLimits: this.effectiveLimits,
        checkedAt: new Date().toISOString(),
      }
      return this.getSummary()
    }
    if (this.arch !== 'x64') {
      this.summary = {
        available: false,
        status: 'arch_unsupported',
        platform: this.platform,
        arch: this.arch,
        reasonCode: 'SANDBOX_ARCH_UNSUPPORTED',
        message: `当前沙盒仅支持 Linux x86_64 架构，当前服务架构为 ${this.arch}。`,
        effectiveLimits: this.effectiveLimits,
        checkedAt: new Date().toISOString(),
      }
      return this.getSummary()
    }

    const bwrapPath = resolveSandboxExecutablePath(this.settings?.bwrapPath, 'bwrap', DEFAULT_BWRAP_PATH)
    const pythonPath = resolveSandboxExecutablePath(this.settings?.pythonPath, 'python3', DEFAULT_PYTHON_PATH)
    this.resolvedBwrapPath = bwrapPath
    this.resolvedPythonPath = pythonPath

    let outcome = await this.probeRunner({
      bwrapPath,
      pythonPath,
      limits: this.effectiveLimits,
    })
    if (outcome.ok) {
      try { this.runtimeCheck?.() } catch (error) {
        outcome = {
          ok: false, reasonCode: 'SANDBOX_PROBE_FAILED',
          message: '无法准备沙盒工作目录，请检查运行账号的目录权限和可用空间后重新自检。',
          diagnostic: { stage: 'runtime-directory', errorCode: (error as { systemCode?: string } | null)?.systemCode },
        }
      }
    }
    this.summary = outcome.ok
      ? {
          available: true,
          status: 'available',
          platform: this.platform,
          arch: this.arch,
          effectiveLimits: this.effectiveLimits,
          ...(outcome.runtime
            ? {
                runtime: {
                  pythonVersion: outcome.runtime.pythonVersion,
                  packages: [...outcome.runtime.packages],
                },
              }
            : {}),
          checkedAt: new Date().toISOString(),
        }
      : {
          available: false,
          status: 'probe_failed',
          platform: this.platform,
          arch: this.arch,
          reasonCode: outcome.reasonCode ?? 'SANDBOX_PROBE_FAILED',
          message: outcome.message ?? 'Linux 本地沙盒隔离自检未通过，已禁用沙盒执行。',
          effectiveLimits: this.effectiveLimits,
          checkedAt: new Date().toISOString(),
        }
    if (!outcome.ok) {
      this.logger?.log('warn', 'Sandbox', `Linux sandbox self-check failed (${this.summary.reasonCode}): ${this.summary.message}`, outcome.diagnostic)
    }
    return this.getSummary()
  }

  /** 保存沙盒配置或发起沙盒执行前复核当前可用性；不信任客户端历史缓存。 */
  assertAvailable(): void {
    if (this.platform !== 'linux') {
      throw Object.assign(new Error(formatPlatformUnsupportedMessage(this.platform)), {
        code: 'SANDBOX_PLATFORM_UNSUPPORTED',
      })
    }
    if (!this.summary.available) {
      throw Object.assign(
        new Error(this.summary.message ?? '沙盒执行环境当前不可用'),
        { code: 'SANDBOX_UNAVAILABLE', reasonCode: this.summary.reasonCode },
      )
    }
  }

  private computeInitialSummary(): SandboxCapabilitySummary {
    const checkedAt = new Date().toISOString()
    if (this.platform !== 'linux') {
      return {
        available: false,
        status: 'platform_unsupported',
        platform: this.platform,
        arch: this.arch,
        reasonCode: 'SANDBOX_PLATFORM_UNSUPPORTED',
        message: formatPlatformUnsupportedMessage(this.platform),
        checkedAt,
      }
    }
    if (this.settings?.enabled === false) {
      return {
        available: false,
        status: 'disabled',
        platform: this.platform,
        arch: this.arch,
        reasonCode: 'SANDBOX_DISABLED',
        message: SANDBOX_DISABLED_MESSAGE,
        effectiveLimits: this.effectiveLimits,
        checkedAt,
      }
    }
    if (this.arch !== 'x64') {
      return {
        available: false,
        status: 'arch_unsupported',
        platform: this.platform,
        arch: this.arch,
        reasonCode: 'SANDBOX_ARCH_UNSUPPORTED',
        message: `当前沙盒仅支持 Linux x86_64 架构，当前服务架构为 ${this.arch}。`,
        effectiveLimits: this.effectiveLimits,
        checkedAt,
      }
    }
    return {
      available: false,
      status: 'probe_failed',
      platform: this.platform,
      arch: this.arch,
      reasonCode: 'SANDBOX_PROBE_FAILED',
      message: 'Linux 本地沙盒尚未完成隔离自检，请稍候或点击「重新自检」。',
      effectiveLimits: this.effectiveLimits,
      checkedAt,
    }
  }
}

/** 构造在只读根视图中安全暴露 Python 运行时所需的只读挂载参数（仅挂载存在的标准系统目录及 Python 所在前缀）。 */
export function buildLinuxReadOnlySystemMounts(pythonPath: string): string[] {
  const args: string[] = []
  const mounted = new Set<string>()
  const addRoBind = (target: string) => {
    if (!fs.existsSync(target) || mounted.has(target)) return
    mounted.add(target)
    args.push('--ro-bind', target, target)
  }
  const addSymlinkOrRoBind = (target: string) => {
    if (!fs.existsSync(target) || mounted.has(target)) return
    try {
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(target)
        mounted.add(target)
        args.push('--symlink', linkTarget, target)
        return
      }
    } catch {
      return
    }
    addRoBind(target)
  }

  addRoBind('/usr')
  addSymlinkOrRoBind('/lib')
  addSymlinkOrRoBind('/lib64')
  addRoBind('/etc/alternatives')
  addRoBind('/etc/ld.so.cache')
  addRoBind('/etc/ld.so.conf')
  addRoBind('/etc/ld.so.conf.d')
  addRoBind('/etc/fonts')
  addRoBind('/etc/ssl/certs')
  addRoBind('/etc/localtime')

  // 若部署者使用独立预装 venv（例如 /opt/keiko-python/bin/python3），只读挂载该 venv 根目录。
  const normalizedPython = path.resolve(pythonPath)
  const resolvedPython = safeRealpath(normalizedPython)
  for (const candidate of [normalizedPython, resolvedPython]) {
    if (!candidate) continue
    if (candidate.startsWith('/usr/') || candidate.startsWith('/lib/')) continue
    const prefix = path.dirname(path.dirname(candidate))
    if (prefix && prefix !== '/' && prefix !== '/opt' && prefix !== '/home' && prefix !== '/root') {
      addRoBind(prefix)
    } else if (path.dirname(candidate) !== '/') {
      addRoBind(path.dirname(candidate))
    }
  }
  return args
}

/** 从 stderr 提取有界的单行诊断，去除凭据和路径，避免将文件名误作失败原因。 */
function sanitizeProbeStderr(stderr: string): string {
  return redactSensitiveText(stderr)
    .replace(/(["'])\/[^\r\n]*?\1|\/[^\s"']+/g, '[path]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim().slice(0, 1024)
}

/**
 * 真实 Linux x86_64 隔离自检：
 * 1. 验证 bwrap 与 Python 存在且可执行；
 * 2. 以 --unshare-all / --die-with-parent / --new-session / --clearenv / --size --tmpfs / --seccomp / --info-fd 启动无业务探针；
 * 3. 在沙盒内确认 setsid 与 NETLINK 受限、仅有回环接口、宿主根不可见且能读取资源限额；
 * 4. 在宿主侧实测对 child-pid 进程组发送 SIGSTOP -> SIGCONT -> SIGKILL 后干净退出。
 */
async function runRealLinuxSandboxProbe(options: {
  bwrapPath: string
  pythonPath: string
  limits: SandboxEffectiveLimits
}): Promise<LinuxSandboxProbeOutcome> {
  if (!isExecutableFile(options.bwrapPath)) {
    return {
      ok: false,
      reasonCode: 'SANDBOX_BWRAP_MISSING',
      message: '未找到可执行的 bwrap，请检查 bubblewrap 是否已安装及其执行权限。',
      diagnostic: { stage: 'dependencies' },
    }
  }
  if (!isExecutableFile(options.pythonPath)) {
    return {
      ok: false,
      reasonCode: 'SANDBOX_PYTHON_MISSING',
      message: '未找到可执行的 Python 3，请检查 python3 是否已安装及其执行权限。',
      diagnostic: { stage: 'dependencies' },
    }
  }

  const probeScript = [
    'import errno, importlib.util, json, os, platform, resource, socket, sys, time',
    'checks = {}',
    'try:',
    '  os.setsid()',
    '  checks["seccomp_setsid"] = False',
    'except OSError as e:',
    '  checks["seccomp_setsid"] = (e.errno == errno.EPERM)',
    'try:',
    '  socket.socket(socket.AF_NETLINK, socket.SOCK_RAW)',
    '  checks["seccomp_netlink"] = False',
    'except OSError as e:',
    '  checks["seccomp_netlink"] = (e.errno == errno.EPERM)',
    // glibc 枚举接口依赖已被 seccomp 禁用的 NETLINK。只读当前网络命名空间的 procfs，
    // 要求两行表头后恰有一条有效的 lo 记录；缺失、不可读或多出任何接口都不能通过。
    'try:',
    '  with open("/proc/net/dev", "rb") as netdev:',
    '    header = netdev.readline().startswith(b"Inter-|") and netdev.readline().lstrip().startswith(b"face |")',
    '    name, _, data = netdev.readline().rpartition(b":")',
    '    counters = data.split()',
    '    checks["net_isolated"] = (header and name.strip() == b"lo" and len(counters) == 16',
    '                              and all(n.isdigit() for n in counters) and not netdev.readline())',
    'except OSError as e:',
    '  checks["net_isolated"] = False',
    '  print("netdev read failed: errno=%s" % e.errno, file=sys.stderr, flush=True)',
    'checks["root_isolated"] = not os.path.exists("/etc/passwd") and os.path.isdir("/tmp")',
    'checks["rlimit_ok"] = isinstance(resource.getrlimit(resource.RLIMIT_AS), tuple)',
    'pkg_specs = [("numpy","numpy"),("pandas","pandas"),("matplotlib","matplotlib"),("scipy","scipy"),("openpyxl","openpyxl"),("seaborn","seaborn"),("pillow","PIL"),("tabulate","tabulate"),("pypdf","pypdf"),("docx","docx")]',
    'packages = []',
    'for label, mod in pkg_specs:',
    '  try:',
    '    if importlib.util.find_spec(mod) is not None:',
    '      packages.append(label)',
    '  except Exception:',
    '    pass',
    'payload = {"checks": checks, "runtime": {"pythonVersion": platform.python_version(), "packages": packages}}',
    'print("PROBE_READY:" + json.dumps(payload), flush=True)',
    'time.sleep(30)',
  ].join('\n')

  const seccompBpf = buildLinuxX64SeccompBpf()
  const systemMounts = buildLinuxReadOnlySystemMounts(options.pythonPath)

  return new Promise<LinuxSandboxProbeOutcome>((resolve) => {
    let settled = false
    const finish = (outcome: LinuxSandboxProbeOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }

    const args = [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      ...systemMounts,
      '--dev', '/dev',
      '--proc', '/proc',
      '--size', String(16 * 1024 * 1024),
      '--tmpfs', '/tmp',
      '--chdir', '/tmp',
      '--info-fd', '3',
      '--seccomp', '4',
      '--',
      options.pythonPath,
      '-I',
      '-c',
      probeScript,
    ]

    const child = spawn(options.bwrapPath, args, {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    })

    const infoStream = child.stdio[3] as NodeJS.ReadableStream | null
    const seccompStream = child.stdio[4] as NodeJS.WritableStream | null
    let infoJson = ''
    let stdoutText = ''
    let stderrText = ''
    let childPid: number | undefined
    let probeChecks: Record<string, boolean> | undefined
    let probeRuntime: SandboxRuntimeInfo | undefined
    let signalCheckPassed = false

    /** 失败时仅保留服务端诊断，并终止尚未退出的探针。 */
    const fail = (
      stage: string,
      message: string,
      reasonCode: SandboxCapabilityReasonCode = 'SANDBOX_PROBE_FAILED',
      errorCode?: string,
    ) => {
      if (settled) return
      finish({
        ok: false, reasonCode, message,
        diagnostic: {
          stage, exitCode: child.exitCode, signal: child.signalCode,
          ...(errorCode ? { errorCode } : {}),
          ...(stderrText ? { stderr: sanitizeProbeStderr(stderrText) } : {}),
        },
      })
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch { /* 进程可能已退出 */ }
      }
    }
    const timer = setTimeout(() => {
      fail('timeout', 'Linux 沙盒隔离自检超时，请检查宿主机负载后点击「重新自检」。')
    }, PROBE_TIMEOUT_MS)
    timer.unref()

    if (seccompStream) {
      seccompStream.on('error', () => { /* bwrap 提前退出时忽略 EPIPE */ })
      seccompStream.end(seccompBpf)
    }

    const maybeRunSignalCheck = () => {
      if (settled || signalCheckPassed || !probeChecks || !childPid) return
      if (probeChecks.seccomp_setsid !== true || probeChecks.seccomp_netlink !== true) {
        return fail('seccomp', 'Linux 沙盒 seccomp 过滤策略未按预期生效。', 'SANDBOX_SECCOMP_UNSUPPORTED')
      }
      if (probeChecks.net_isolated !== true) {
        return fail('network', '网络隔离自检未通过，无法确认沙盒内仅有回环接口（lo）。')
      }
      if (probeChecks.root_isolated !== true) return fail('root', '沙盒根目录隔离校验未通过。')
      if (probeChecks.rlimit_ok !== true) return fail('rlimit', '沙盒无法读取进程资源限额。')
      try {
        // 实测对容器子进程组 SIGSTOP -> SIGCONT -> SIGKILL 冻结与整组销毁闭环
        process.kill(-childPid, 'SIGSTOP')
        process.kill(-childPid, 'SIGCONT')
        process.kill(childPid, 'SIGKILL')
        signalCheckPassed = true
      } catch (error) {
        fail('signals', 'Linux 沙盒进程组暂停或终止校验失败。', 'SANDBOX_PROBE_FAILED', (error as NodeJS.ErrnoException).code)
      }
    }

    infoStream?.setEncoding('utf8')
    infoStream?.on('data', (chunk: string) => {
      infoJson += chunk
      try {
        const parsed = JSON.parse(infoJson) as { 'child-pid'?: unknown }
        if (typeof parsed['child-pid'] === 'number' && Number.isSafeInteger(parsed['child-pid']) && parsed['child-pid'] > 1) {
          childPid = parsed['child-pid']
          maybeRunSignalCheck()
        }
      } catch {
        // 等待完整 JSON
      }
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (settled || probeChecks) return
      // 只解析已收到换行符的完整帧，避免管道分片被误判为 JSON 错误。
      const lines = (stdoutText + chunk).split('\n')
      stdoutText = lines.pop() ?? ''
      const line = lines.find((item) => item.startsWith('PROBE_READY:'))
      if (line) {
        try {
          const parsed = JSON.parse(line.slice('PROBE_READY:'.length)) as {
            checks?: Record<string, boolean>
            runtime?: { pythonVersion?: unknown; packages?: unknown }
          }
          probeChecks = parsed.checks ?? (parsed as unknown as Record<string, boolean>)
          if (parsed.runtime && typeof parsed.runtime.pythonVersion === 'string') {
            const packages = Array.isArray(parsed.runtime.packages)
              ? parsed.runtime.packages.filter((pkg): pkg is string => typeof pkg === 'string')
              : []
            probeRuntime = {
              pythonVersion: parsed.runtime.pythonVersion,
              packages,
            }
          }
          maybeRunSignalCheck()
        } catch {
          fail('protocol', 'Linux 沙盒探针返回格式无效。')
        }
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrText += chunk.slice(0, MAX_PROBE_STDERR_CHARS - stderrText.length)
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return fail('spawn', '无法启动 bwrap，请检查 bubblewrap 是否已安装。', 'SANDBOX_BWRAP_MISSING', error.code)
      }
      const denied = error.code === 'EACCES' || error.code === 'EPERM'
      fail('spawn', denied ? '无法启动 bwrap，请检查执行权限。' : '启动 bwrap 沙盒探针失败。', 'SANDBOX_PROBE_FAILED', error.code)
    })

    child.once('close', () => {
      if (settled) return
      if (signalCheckPassed) {
        finish({ ok: true, ...(probeRuntime ? { runtime: probeRuntime } : {}) })
        return
      }
      // Python 异常和挂载等操作也会返回 EPERM，不能仅凭权限错误断定 userns 受限。
      if (/^(?:Traceback \(most recent call last\):|Fatal Python error:|\w+Error:)/m.test(stderrText)) {
        return fail('python', '沙盒内的 Python 自检脚本执行失败。')
      }
      const bwrapLine = stderrText.split('\n').findLast((line) => /^bwrap:(?!\s*warning:)/i.test(line))
      if (!bwrapLine) return fail('probe', 'Linux 沙盒探针未完成隔离自检。')
      const bwrap = sanitizeProbeStderr(bwrapLine)
      if (/\b(?:unknown|unrecognized|unsupported|invalid) option\b/i.test(bwrap)) {
        return fail('bwrap', '当前 bwrap 不支持自检所需的参数，请升级 bubblewrap。', 'SANDBOX_BWRAP_UNSUPPORTED')
      }
      if (/\bseccomp\b|PR_SET_SECCOMP|CONFIG_SECCOMP/i.test(bwrap)) {
        return fail('seccomp', '沙盒无法加载 seccomp 过滤策略。', 'SANDBOX_SECCOMP_UNSUPPORTED')
      }
      if (/\b(?:user namespaces?|userns|[ug]id[ _]map)\b|no permissions? to create new namespace|creating new namespace failed: (?:operation not permitted|permission denied)/i.test(bwrap)) {
        return fail('userns', 'bwrap 创建命名空间受限，请检查用户命名空间、AppArmor 或容器策略。', 'SANDBOX_USERNS_RESTRICTED')
      }
      fail('bwrap', 'bwrap 未能启动沙盒隔离环境。')
    })
  })
}

function readSmallText(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function isExecutableFile(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.X_OK)
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

function safeRealpath(target: string): string | undefined {
  try {
    return fs.realpathSync(target)
  } catch {
    return undefined
  }
}
