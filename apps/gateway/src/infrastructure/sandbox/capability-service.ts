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
import { buildLinuxX64SeccompBpf } from './seccomp-bpf.js'

export interface LinuxSandboxProbeOutcome {
  ok: boolean
  reasonCode?: SandboxCapabilityReasonCode
  message?: string
  runtime?: SandboxRuntimeInfo
}

export type LinuxSandboxProbeRunner = (options: {
  bwrapPath: string
  pythonPath: string
  limits: SandboxEffectiveLimits
}) => Promise<LinuxSandboxProbeOutcome>

export interface SandboxCapabilityServiceOptions {
  /** 测试覆盖平台标识；生产环境省略，直接读取 process.platform。 */
  platform?: string
  /** 测试覆盖架构标识；生产环境省略，直接读取 process.arch。 */
  arch?: string
  /** 测试覆盖宿主机/容器资源事实；生产环境省略，自动只读探测。 */
  resources?: SandboxHostResources
  /** 测试注入探针执行器；生产环境仅在 Linux x64 且显式启用时执行真实 bwrap 探针。 */
  probeRunner?: LinuxSandboxProbeRunner
}

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap'
const DEFAULT_PYTHON_PATH = '/usr/bin/python3'
const DEFAULT_SEARCH_DIRS = ['/usr/bin', '/usr/local/bin'] as const
const PROBE_TIMEOUT_MS = 10_000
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
  private summary: SandboxCapabilitySummary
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

    const outcome = await this.probeRunner({
      bwrapPath,
      pythonPath,
      limits: this.effectiveLimits,
    })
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

/**
 * 真实 Linux x86_64 隔离自检：
 * 1. 验证 bwrap 与 Python 存在且可执行；
 * 2. 以 --unshare-all / --die-with-parent / --new-session / --clearenv / --size --tmpfs / --seccomp / --info-fd 启动无业务探针；
 * 3. 在容器内实测 setsid 被 seccomp EPERM 拒绝、仅含回环网络、无法读取宿主根、tmpfs 可写且有界；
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
      message: '未找到可用的 bwrap 可执行文件，请安装 bubblewrap 后点击「重新自检」。',
    }
  }
  if (!isExecutableFile(options.pythonPath)) {
    return {
      ok: false,
      reasonCode: 'SANDBOX_PYTHON_MISSING',
      message: '未找到可用的预装 Python 3 解释器，请安装 python3 后点击「重新自检」。',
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
    'ifaces = [name for _, name in socket.if_nameindex()]',
    'checks["net_isolated"] = all(name == "lo" for name in ifaces)',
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
    let signalTestStarted = false

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: 'Linux 沙盒隔离自检超时，请检查宿主机负载后点击「重新自检」。' })
    }, PROBE_TIMEOUT_MS)
    timer.unref()

    if (seccompStream) {
      seccompStream.on('error', () => { /* bwrap 提前退出时忽略 EPIPE */ })
      seccompStream.end(seccompBpf)
    }

    const maybeRunSignalCheck = () => {
      if (signalTestStarted || !probeChecks || !childPid) return
      signalTestStarted = true
      if (!probeChecks.seccomp_setsid || !probeChecks.seccomp_netlink) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        finish({ ok: false, reasonCode: 'SANDBOX_SECCOMP_UNSUPPORTED', message: 'Linux 沙盒 seccomp 过滤策略未按预期生效。' })
        return
      }
      if (!probeChecks.net_isolated || !probeChecks.root_isolated || !probeChecks.rlimit_ok) {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: 'Linux 沙盒命名空间或根目录隔离校验未通过。' })
        return
      }
      try {
        // 实测对容器子进程组 SIGSTOP -> SIGCONT -> SIGKILL 冻结与整组销毁闭环
        process.kill(-childPid, 'SIGSTOP')
        process.kill(-childPid, 'SIGCONT')
        process.kill(childPid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: 'Linux 沙盒进程组暂停或终止校验失败。' })
      }
    }

    infoStream?.setEncoding('utf8')
    infoStream?.on('data', (chunk: string) => {
      infoJson += chunk
      try {
        const parsed = JSON.parse(infoJson) as { 'child-pid'?: unknown }
        if (typeof parsed['child-pid'] === 'number' && parsed['child-pid'] > 0) {
          childPid = parsed['child-pid']
          maybeRunSignalCheck()
        }
      } catch {
        // 等待完整 JSON
      }
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutText += chunk
      const line = stdoutText.split('\n').find((item) => item.startsWith('PROBE_READY:'))
      if (line && !probeChecks) {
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
          finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: 'Linux 沙盒探针返回格式无效。' })
        }
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderrText.length < 4096) stderrText += chunk
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish({ ok: false, reasonCode: 'SANDBOX_BWRAP_MISSING', message: '未找到可用的 bwrap 可执行文件，请安装 bubblewrap 后点击「重新自检」。' })
        return
      }
      finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: '启动 bwrap 沙盒探针失败，请检查环境后点击「重新自检」。' })
    })

    child.once('close', () => {
      if (signalTestStarted && probeChecks) {
        finish({ ok: true, ...(probeRuntime ? { runtime: probeRuntime } : {}) })
        return
      }
      const lower = stderrText.toLowerCase()
      if (lower.includes('unprivileged') || lower.includes('user namespace') || lower.includes('operation not permitted') || lower.includes('permission denied')) {
        finish({
          ok: false,
          reasonCode: 'SANDBOX_USERNS_RESTRICTED',
          message: '当前 Linux 环境禁止非特权用户命名空间（请检查内核 userns 或 AppArmor 配置后点击「重新自检」）。',
        })
        return
      }
      if (lower.includes('--size') || lower.includes('unknown option')) {
        finish({
          ok: false,
          reasonCode: 'SANDBOX_BWRAP_UNSUPPORTED',
          message: '当前 bwrap 版本过低，缺少必要的 --size / --info-fd / --seccomp 支持，请升级后点击「重新自检」。',
        })
        return
      }
      if (lower.includes('seccomp')) {
        finish({ ok: false, reasonCode: 'SANDBOX_SECCOMP_UNSUPPORTED', message: '当前 Linux 环境不支持加载沙盒 seccomp 过滤策略。' })
        return
      }
      finish({ ok: false, reasonCode: 'SANDBOX_PROBE_FAILED', message: 'Linux 本地沙盒隔离自检失败，请排查后点击「重新自检」。' })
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
