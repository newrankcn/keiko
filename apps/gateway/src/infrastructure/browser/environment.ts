import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  BrowserCandidateView, BrowserEnvironmentDiagnostics,
  BrowserEnvironmentIssue, BrowserProduct, BrowserSelectionView,
} from '@keiko/protocol/gateway'
import { MANAGED_BROWSER_CANDIDATE_ID } from './catalog.js'
import { readInstalledManagedBrowser } from './installer.js'

const executeFile = promisify(execFile)
const MIN_CHROMIUM_MAJOR = 136
const LINUX_XVFB_CANDIDATES = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'] as const
const LINUX_FFMPEG_CANDIDATES = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'] as const
const LINUX_LDD_CANDIDATES = ['/usr/bin/ldd', '/bin/ldd'] as const
const LINUX_CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv'] as const
const LOCAL_X11_DISPLAY = /^:(\d{1,5})(?:\.\d{1,3})?$/
const LINUX_BROWSER_VERSION = /^(Google Chrome(?: for Testing)?|Microsoft Edge|Chromium)\s+(\d+\.\d+\.\d+\.\d+)(?:\s|$)/i
const LDD_MISSING_LINE = /^\s*([A-Za-z0-9._+-]{1,64})\s*=>\s*not found(?:\s|$)/
const MAX_REPORTED_MISSING_LIBRARIES = 32
const MAC_MANAGED_BUNDLE_ID = 'com.google.chrome.for.testing'
const MANAGED_BROWSER_DISPLAY_NAME = '内置 Chrome（托管）'

interface MacBrowserCatalogEntry {
  readonly id: 'chrome' | 'edge'
  readonly product: 'chrome' | 'edge'
  readonly name: string
  readonly appBundle: string
  readonly executableName: string
  readonly bundleIds: readonly string[]
  readonly signature: string
}

interface LinuxBrowserCatalogEntry {
  readonly id: 'chrome' | 'edge' | 'chromium'
  readonly product: 'chrome' | 'edge' | 'chromium'
  readonly name: string
  readonly executablePaths: readonly string[]
  readonly desktopIds: readonly string[]
}

const LINUX_BROWSERS: readonly LinuxBrowserCatalogEntry[] = [
  {
    id: 'chrome',
    product: 'chrome',
    name: 'Google Chrome',
    executablePaths: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'],
    desktopIds: ['google-chrome.desktop', 'google-chrome-stable.desktop'],
  },
  {
    id: 'edge',
    product: 'edge',
    name: 'Microsoft Edge',
    executablePaths: ['/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'],
    desktopIds: ['microsoft-edge.desktop', 'microsoft-edge-stable.desktop'],
  },
  {
    id: 'chromium',
    product: 'chromium',
    name: 'Chromium',
    executablePaths: ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
    desktopIds: ['chromium.desktop', 'chromium-browser.desktop'],
  },
]

const MAC_BROWSERS: readonly MacBrowserCatalogEntry[] = [
  {
    id: 'chrome',
    product: 'chrome',
    name: 'Google Chrome',
    appBundle: 'Google Chrome.app',
    executableName: 'Google Chrome',
    bundleIds: ['com.google.chrome'],
    signature: 'identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
  },
  {
    id: 'edge',
    product: 'edge',
    name: 'Microsoft Edge',
    appBundle: 'Microsoft Edge.app',
    executableName: 'Microsoft Edge',
    bundleIds: ['com.microsoft.edgemac'],
    signature: 'identifier "com.microsoft.edgemac" and anchor apple generic and certificate leaf[subject.OU] = "UBF8T346G9"',
  },
]

/** 单个已发现浏览器的内部完整元数据；executable 不经 HTTP 返回。 */
export interface DiscoveredBrowserCandidate {
  readonly view: BrowserCandidateView
  readonly executable: string
  /** Linux ldd 检测出的该候选缺失共享库名（仅在存在缺失时填充）。 */
  readonly missingLibraries?: readonly string[]
}

/** 内部探测结果：同时包含对外脱敏诊断与内部候选可执行路径。 */
export interface BrowserDiscovery {
  readonly environment: BrowserEnvironmentDiagnostics
  readonly candidates: readonly DiscoveredBrowserCandidate[]
  readonly baseIssues: readonly BrowserEnvironmentIssue[]
  readonly interactive: boolean
  /** Linux 私有 Xvfb 可用的本地 ffmpeg 绝对路径（支持 x11grab + libx264）；绝不经 HTTP 暴露。 */
  readonly ffmpegExecutable?: string
}

/** 根据当前探测结果与用户偏好解析出的生效选择与受管启动目标。 */
export interface ResolvedBrowserSelection {
  readonly selection: BrowserSelectionView
  readonly environment: BrowserEnvironmentDiagnostics
  readonly target?: {
    readonly executable: string
    readonly product: BrowserProduct
    readonly candidate: DiscoveredBrowserCandidate
  }
}

async function systemOutput(
  file: string,
  args: readonly string[],
  maxBuffer = 32 * 1024,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await executeFile(file, args, { encoding: 'utf8', timeout: 5000, maxBuffer, ...(env ? { env } : {}) })
    return stdout.trim()
  } catch {
    return undefined
  }
}

/** 解析 Linux `/etc/os-release` 中的发行版 ID 与版本号，过滤控制字符与外层引号。 */
export function parseLinuxOsRelease(content: string): { readonly id: string; readonly versionId: string } | undefined {
  let id: string | undefined
  let versionId: string | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) continue
    if (key === 'ID' && value) id = value.toLowerCase()
    else if (key === 'VERSION_ID' && value) versionId = value
  }
  return id ? { id, versionId: versionId ?? '' } : undefined
}

/** 解析 Linux 浏览器 `--version` 输出，校验受支持产品（含 Chrome for Testing）与最低主版本（136+）。 */
export function parseLinuxBrowserVersion(output: string): { readonly product: BrowserProduct; readonly version: string } | null {
  const match = LINUX_BROWSER_VERSION.exec(output.trim())
  if (!match) return null
  const label = match[1]!.toLowerCase()
  const version = match[2]!
  const major = Number(version.split('.')[0])
  if (!Number.isSafeInteger(major) || major < MIN_CHROMIUM_MAJOR) return null
  const product: BrowserProduct = label.startsWith('google chrome')
    ? 'chrome'
    : label === 'microsoft edge'
      ? 'edge'
      : 'chromium'
  return { product, version }
}

/** 从 `ldd` 输出中提取缺失的共享库名，过滤非标准字符、去重排序并限制数量。 */
export function parseLddMissingLibraries(output: string): string[] {
  const missing = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const match = LDD_MISSING_LINE.exec(line)
    if (match?.[1]) missing.add(match[1])
  }
  return [...missing].sort().slice(0, MAX_REPORTED_MISSING_LIBRARIES)
}

/** 仅接受本机 Unix 域 X11 显示号（如 `:0`、`:99`、`:0.0`），拒绝远程 X11 显示地址。 */
export function parseLocalX11DisplayNumber(display: string | undefined): number | null {
  if (!display) return null
  const match = LOCAL_X11_DISPLAY.exec(display.trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null
}

/** 从 macOS LaunchServices 读取系统默认 HTTP(S) 浏览器 Bundle ID（小写）。 */
async function detectMacSystemDefaultBundleId(): Promise<string | undefined> {
  const plistPath = path.join(homedir(), 'Library', 'Preferences', 'com.apple.LaunchServices', 'com.apple.launchservices.secure.plist')
  const raw = await systemOutput('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], 1024 * 1024)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { LSHandlers?: Array<{ LSHandlerURLScheme?: string; LSHandlerRoleAll?: string }> }
    const handlers = Array.isArray(parsed.LSHandlers) ? parsed.LSHandlers : []
    for (const scheme of ['https', 'http']) {
      const matched = handlers.find(item => item.LSHandlerURLScheme?.toLowerCase() === scheme && typeof item.LSHandlerRoleAll === 'string')
      if (matched?.LSHandlerRoleAll) return matched.LSHandlerRoleAll.toLowerCase()
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 按系统默认优先、其次依赖齐全优先，其余保持稳定目录顺序排列浏览器候选。 */
export function sortBrowserCandidates<
  T extends { readonly view: Pick<BrowserCandidateView, 'isSystemDefault'>; readonly missingLibraries?: readonly string[] },
>(
  candidates: readonly T[],
): T[] {
  return [...candidates].sort((left, right) => {
    const defaultDiff = Number(right.view.isSystemDefault) - Number(left.view.isSystemDefault)
    if (defaultDiff !== 0) return defaultDiff
    const missingDiff = Number(Boolean(left.missingLibraries?.length)) - Number(Boolean(right.missingLibraries?.length))
    return missingDiff
  })
}

/** 将探测结果与用户偏好合并为最终生效的默认浏览器选择、诊断和受管启动目标。 */
export function resolveBrowserSelection(
  discovery: BrowserDiscovery,
  preferred: {
    readonly browserId?: string
    readonly product?: BrowserProduct
  } = {},
): ResolvedBrowserSelection {
  const candidates = discovery.candidates
  const chosen = (preferred.browserId ? candidates.find(item => item.view.id === preferred.browserId) : undefined)
    ?? (preferred.product ? candidates.find(item => item.view.product === preferred.product) : undefined)
    ?? candidates.find(item => item.view.isSystemDefault)
    ?? candidates[0]

  const issues: BrowserEnvironmentIssue[] = [...discovery.baseIssues]
  if (!chosen) {
    return {
      selection: { browserId: null },
      environment: {
        ...discovery.environment,
        browser: null,
        browsers: candidates.map(item => item.view),
        missingLibraries: undefined,
        issues,
      },
    }
  }

  const missingLibraries = chosen.missingLibraries?.length ? chosen.missingLibraries : undefined
  if (missingLibraries && !issues.includes('missing-shared-libraries')) {
    issues.push('missing-shared-libraries')
  }

  const target = discovery.interactive && !missingLibraries
    ? { executable: chosen.executable, product: chosen.view.product, candidate: chosen }
    : undefined

  return {
    selection: { browserId: chosen.view.id },
    environment: {
      ...discovery.environment,
      browser: { product: chosen.view.product, version: chosen.view.version },
      browsers: candidates.map(item => item.view),
      ...(missingLibraries ? { missingLibraries } : { missingLibraries: undefined }),
      issues,
    },
    ...(target ? { target } : {}),
  }
}

async function inspectMacExecutable(
  candidate: string,
  entries: readonly MacBrowserCatalogEntry[],
): Promise<{ readonly executable: string; readonly matched?: MacBrowserCatalogEntry; readonly version?: string } | undefined> {
  if (!path.isAbsolute(candidate)) return undefined
  let executable: string
  try {
    executable = await realpath(candidate)
    if (!(await stat(executable)).isFile()) return undefined
    await access(executable, constants.X_OK)
  } catch {
    return undefined
  }
  const contents = path.dirname(path.dirname(executable))
  if (path.basename(contents) !== 'Contents' || path.basename(path.dirname(executable)) !== 'MacOS') return { executable }
  for (const entry of entries) {
    // 先核验发行者与 bundle 身份，再读签名覆盖的版本元数据；探测不执行候选程序。
    if (await systemOutput('/usr/bin/codesign', ['--verify', '--deep', `-R=${entry.signature}`, '--', executable]) === undefined) {
      continue
    }
    const version = await systemOutput('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(contents, 'Info.plist')])
    if (!version || !/^\d+\.\d+\.\d+\.\d+$/.test(version) || Number(version.split('.')[0]) < MIN_CHROMIUM_MAJOR) return { executable }
    return { executable, matched: entry, version }
  }
  return { executable }
}

/** 校验由 Keiko 自行下载并经 SHA-256 核验落盘的 macOS Chrome for Testing 安装包元数据。 */
async function inspectMacManagedExecutable(
  candidate: string,
): Promise<{ readonly executable: string; readonly version: string } | undefined> {
  if (!path.isAbsolute(candidate)) return undefined
  let executable: string
  try {
    executable = await realpath(candidate)
    if (!(await stat(executable)).isFile()) return undefined
    await access(executable, constants.X_OK)
  } catch {
    return undefined
  }
  const contents = path.dirname(path.dirname(executable))
  if (path.basename(contents) !== 'Contents' || path.basename(path.dirname(executable)) !== 'MacOS') return undefined
  const plistPath = path.join(contents, 'Info.plist')
  const [bundleId, version] = await Promise.all([
    systemOutput('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plistPath]),
    systemOutput('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plistPath]),
  ])
  if (bundleId?.toLowerCase() !== MAC_MANAGED_BUNDLE_ID) return undefined
  if (!version || !/^\d+\.\d+\.\d+\.\d+$/.test(version) || Number(version.split('.')[0]) < MIN_CHROMIUM_MAJOR) return undefined
  return { executable, version }
}

async function hasMacDesktop(): Promise<boolean> {
  const uid = process.getuid?.()
  if (!uid) return false
  try {
    return (await stat('/dev/console')).uid === uid && await systemOutput('/bin/launchctl', ['managername']) === 'Aqua'
  } catch {
    return false
  }
}

/** 探测 Linux 可用的 X11 显示来源：优先复用已存活的本机 X11 套接字，否则查找私有 Xvfb 可执行文件。 */
export async function detectLinuxDisplay(): Promise<
  | { readonly kind: 'existing'; readonly display: string }
  | { readonly kind: 'xvfb'; readonly executable: string }
  | { readonly kind: 'missing' }
> {
  const existingNum = parseLocalX11DisplayNumber(process.env.DISPLAY)
  if (existingNum !== null) {
    try {
      const socket = await stat(`/tmp/.X11-unix/X${existingNum}`)
      if (socket.isSocket()) return { kind: 'existing', display: process.env.DISPLAY!.trim() }
    } catch { /* DISPLAY 环境变量可能残留自无效会话，回退私有 Xvfb 探测。 */ }
  }
  for (const candidate of LINUX_XVFB_CANDIDATES) {
    try {
      const resolved = await realpath(candidate)
      const info = await stat(resolved)
      if (!info.isFile() || (info.mode & 0o002) !== 0) continue
      await access(resolved, constants.X_OK)
      return { kind: 'xvfb', executable: resolved }
    } catch { /* 继续查找下一个标准路径。 */ }
  }
  return { kind: 'missing' }
}

/** 探测 Linux 可用于 Xvfb 零延迟 H.264 编码的本地 ffmpeg（需同时具备 x11grab 与 libx264）。 */
export async function detectLinuxVideoEncoder(): Promise<string | undefined> {
  const cleanEnv = {
    HOME: homedir(),
    LANG: 'C',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  }
  for (const candidate of LINUX_FFMPEG_CANDIDATES) {
    let resolved: string
    try {
      resolved = await realpath(candidate)
      const info = await stat(resolved)
      if (!info.isFile() || (info.mode & 0o002) !== 0) continue
      await access(resolved, constants.X_OK)
    } catch {
      continue
    }
    const [encoders, formats] = await Promise.all([
      systemOutput(resolved, ['-hide_banner', '-encoders'], 256 * 1024, cleanEnv),
      systemOutput(resolved, ['-hide_banner', '-formats'], 256 * 1024, cleanEnv),
    ])
    if (encoders && /\blibx264\b/.test(encoders) && formats && /\bx11grab\b/.test(formats)) {
      return resolved
    }
  }
  return undefined
}

/** 通过只读 ldd 检测 Linux 浏览器可执行文件缺失的共享库；未安装 ldd 时静默返回空数组。 */
export async function detectLinuxMissingLibraries(executable: string): Promise<string[]> {
  let lddPath: string | undefined
  for (const candidate of LINUX_LDD_CANDIDATES) {
    try {
      const resolved = await realpath(candidate)
      const info = await stat(resolved)
      if (!info.isFile() || (info.mode & 0o002) !== 0) continue
      await access(resolved, constants.X_OK)
      lddPath = resolved
      break
    } catch { /* 继续尝试下一个标准路径。 */ }
  }
  if (!lddPath) return []
  const output = await systemOutput(lddPath, [executable], 256 * 1024, {
    HOME: homedir(),
    LANG: 'C',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  })
  return output ? parseLddMissingLibraries(output) : []
}

/** Linux 触发自动关闭 Chromium 沙箱的原因；用于服务端诊断日志，不暴露内部路径。 */
export type LinuxSandboxFallbackReason =
  | 'apparmor-userns-restricted'
  | 'unprivileged-userns-disabled'
  | 'container-environment'

/** Linux 宿主沙箱判定所需的只读环境事实；拆为纯输入以便跨平台单测覆盖。 */
export interface LinuxSandboxFacts {
  readonly uid: number | undefined
  readonly unprivilegedUsernsClone?: string
  readonly apparmorRestrictUserns?: string
  readonly inContainer: boolean
}

/** Linux 受管浏览器的沙箱策略结果；非 root 宿主在 userns 受限或容器环境时自动回退 `--no-sandbox`。 */
export interface LinuxSandboxPolicy {
  readonly ready: boolean
  readonly disableSandbox: boolean
  readonly reason?: LinuxSandboxFallbackReason
}

/**
 * 结合当前用户身份、内核/AppArmor userns 限制与容器环境，判定 Linux 浏览器沙箱策略。
 * 仍拒绝以 root 运行；非 root 场景在受限或容器环境下自动降级 `--no-sandbox`。
 */
export function evaluateLinuxSandboxPolicy(facts: LinuxSandboxFacts): LinuxSandboxPolicy {
  if (!facts.uid || facts.uid === 0) {
    return { ready: false, disableSandbox: false }
  }
  const reason: LinuxSandboxFallbackReason | undefined = facts.unprivilegedUsernsClone === '0'
    ? 'unprivileged-userns-disabled'
    : facts.apparmorRestrictUserns === '1'
      ? 'apparmor-userns-restricted'
      : facts.inContainer
        ? 'container-environment'
        : undefined
  return reason
    ? { ready: true, disableSandbox: true, reason }
    : { ready: true, disableSandbox: false }
}

async function readTrimmedProcFile(filePath: string): Promise<string | undefined> {
  try {
    return (await readFile(filePath, 'utf8')).trim()
  } catch {
    return undefined
  }
}

async function detectLinuxContainerMarker(): Promise<boolean> {
  for (const marker of LINUX_CONTAINER_MARKERS) {
    try {
      await access(marker, constants.F_OK)
      return true
    } catch { /* 继续检查下一容器标记文件。 */ }
  }
  return false
}

/** 探测当前 Linux 宿主的沙箱策略，供启动阶段决定是否自动追加 `--no-sandbox`。 */
export async function detectLinuxSandboxPolicy(): Promise<LinuxSandboxPolicy> {
  const uid = process.getuid?.()
  if (!uid || uid === 0) {
    return { ready: false, disableSandbox: false }
  }
  const [unprivilegedUsernsClone, apparmorRestrictUserns, inContainer] = await Promise.all([
    readTrimmedProcFile('/proc/sys/kernel/unprivileged_userns_clone'),
    readTrimmedProcFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
    detectLinuxContainerMarker(),
  ])
  return evaluateLinuxSandboxPolicy({
    uid,
    unprivilegedUsernsClone,
    apparmorRestrictUserns,
    inContainer,
  })
}

async function detectLinuxSystemDefaultDesktopId(): Promise<string | undefined> {
  if (!process.env.DISPLAY && !process.env.XDG_CURRENT_DESKTOP) return undefined
  const value = await systemOutput('/usr/bin/xdg-settings', ['get', 'default-web-browser'])
  return value ? value.toLowerCase() : undefined
}

async function inspectLinuxExecutable(
  candidate: string,
  entries: readonly LinuxBrowserCatalogEntry[],
): Promise<{ readonly executable: string; readonly matched?: LinuxBrowserCatalogEntry; readonly version?: string } | undefined> {
  if (!path.isAbsolute(candidate)) return undefined
  let executable: string
  try {
    executable = await realpath(candidate)
    const info = await stat(executable)
    if (!info.isFile() || (info.mode & 0o002) !== 0) return undefined
    await access(executable, constants.X_OK)
  } catch {
    return undefined
  }
  // 探测阶段使用最小隔离环境读取版本号，不泄漏 Gateway 变量也不打开任何窗口。
  const output = await systemOutput(executable, ['--version'], 16 * 1024, {
    HOME: homedir(),
    LANG: 'C',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  })
  if (!output) return { executable }
  const parsed = parseLinuxBrowserVersion(output)
  if (!parsed) return { executable }
  const matched = entries.find(entry => entry.product === parsed.product)
  if (!matched) return { executable }
  return { executable, matched, version: parsed.version }
}

async function discoverLinuxBrowser(
  host: Pick<BrowserEnvironmentDiagnostics, 'platform' | 'arch' | 'osVersion'>,
  executablePath?: string,
  installPath?: string,
): Promise<BrowserDiscovery> {
  const [osReleaseRaw, display, defaultDesktopId, ffmpegExecutable] = await Promise.all([
    readFile('/etc/os-release', 'utf8').catch(() => ''),
    detectLinuxDisplay(),
    detectLinuxSystemDefaultDesktopId(),
    detectLinuxVideoEncoder(),
  ])
  const distribution = parseLinuxOsRelease(osReleaseRaw)
  const baseIssues: BrowserEnvironmentIssue[] = []
  const displayReady = display.kind !== 'missing'
  if (!displayReady) baseIssues.push('virtual-display-missing')
  const videoEnabled = display.kind === 'xvfb' && ffmpegExecutable !== undefined

  const discovered: DiscoveredBrowserCandidate[] = []
  let incompatible = false

  if (executablePath !== undefined) {
    const inspected = await inspectLinuxExecutable(executablePath, LINUX_BROWSERS)
    if (inspected?.matched && inspected.version) {
      const entry = inspected.matched
      discovered.push({
        executable: inspected.executable,
        view: {
          id: 'custom',
          product: entry.product,
          name: `${entry.name}（自定义路径）`,
          version: inspected.version,
          isSystemDefault: Boolean(defaultDesktopId && entry.desktopIds.includes(defaultDesktopId)),
        },
      })
    } else {
      incompatible = inspected !== undefined
    }
  } else {
    for (const entry of LINUX_BROWSERS) {
      for (const candidatePath of entry.executablePaths) {
        const inspected = await inspectLinuxExecutable(candidatePath, [entry])
        if (inspected?.matched && inspected.version) {
          discovered.push({
            executable: inspected.executable,
            view: {
              id: entry.id,
              product: entry.product,
              name: entry.name,
              version: inspected.version,
              isSystemDefault: Boolean(defaultDesktopId && entry.desktopIds.includes(defaultDesktopId)),
            },
          })
          break
        }
        incompatible ||= inspected !== undefined
      }
    }
    const installed = installPath ? readInstalledManagedBrowser(installPath) : null
    if (installed?.record.platform === 'linux64') {
      const inspected = await inspectLinuxExecutable(installed.executable, LINUX_BROWSERS)
      if (inspected?.matched && inspected.version) {
        discovered.push({
          executable: inspected.executable,
          view: {
            id: MANAGED_BROWSER_CANDIDATE_ID,
            product: 'chrome',
            name: MANAGED_BROWSER_DISPLAY_NAME,
            version: inspected.version,
            isSystemDefault: false,
            managed: true,
          },
        })
      } else {
        incompatible ||= inspected !== undefined
      }
    }
  }

  const enriched = await Promise.all(discovered.map(async (item): Promise<DiscoveredBrowserCandidate> => {
    const missingLibraries = await detectLinuxMissingLibraries(item.executable)
    return missingLibraries.length ? { ...item, missingLibraries } : item
  }))

  const uid = process.getuid?.()
  const sandboxReady = Boolean(uid && uid !== 0)
  if (!sandboxReady) baseIssues.push('sandbox-unavailable')
  const interactive = displayReady && sandboxReady
  const finalized = sortBrowserCandidates(enriched)

  if (!finalized.length) {
    baseIssues.push(incompatible ? 'browser-incompatible' : executablePath === undefined ? 'browser-not-found' : 'executable-invalid')
  }
  const primary = finalized[0]
  const primaryMissing = primary?.missingLibraries?.length ? primary.missingLibraries : undefined
  const envIssues: BrowserEnvironmentIssue[] = [...baseIssues]
  if (primaryMissing) envIssues.push('missing-shared-libraries')
  return {
    environment: {
      ...host,
      ...(distribution ? { distribution } : {}),
      browser: primary ? { product: primary.view.product, version: primary.view.version } : null,
      browsers: finalized.map(item => item.view),
      videoCodecs: videoEnabled ? ['h264', 'jpeg'] : ['jpeg'],
      ...(primaryMissing ? { missingLibraries: primaryMissing } : {}),
      issues: envIssues,
    },
    candidates: finalized,
    baseIssues,
    interactive,
    ...(videoEnabled ? { ffmpegExecutable } : {}),
  }
}

/** 探测已支持的 macOS arm64 与 Linux x64 宿主机浏览器、内置托管浏览器、系统默认项与有头显示环境。 */
export async function discoverManagedBrowser(executablePath?: string, installPath?: string): Promise<BrowserDiscovery> {
  const platform = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32' ? process.platform : 'other'
  const host: Pick<BrowserEnvironmentDiagnostics, 'platform' | 'arch' | 'osVersion'> = { platform, arch: process.arch, osVersion: release() }
  if (platform === 'linux' && process.arch === 'x64') {
    return discoverLinuxBrowser(host, executablePath, installPath)
  }
  if (platform !== 'darwin' || process.arch !== 'arm64') {
    const baseIssues: BrowserEnvironmentIssue[] = [platform === 'other' ? 'unsupported-platform' : 'platform-unverified']
    return {
      environment: { ...host, browser: null, browsers: [], issues: baseIssues },
      candidates: [],
      baseIssues,
      interactive: false,
    }
  }

  const [interactive, osVersion, defaultBundleId] = await Promise.all([
    hasMacDesktop(),
    systemOutput('/usr/bin/sw_vers', ['-productVersion']),
    detectMacSystemDefaultBundleId(),
  ])
  const baseIssues: BrowserEnvironmentIssue[] = []
  if (!interactive) baseIssues.push('interactive-session-required')

  const discovered: DiscoveredBrowserCandidate[] = []
  let incompatible = false

  if (executablePath !== undefined) {
    const inspected = await inspectMacExecutable(executablePath, MAC_BROWSERS)
    if (inspected?.matched && inspected.version) {
      const entry = inspected.matched
      discovered.push({
        executable: inspected.executable,
        view: {
          id: 'custom',
          product: entry.product,
          name: `${entry.name}（自定义路径）`,
          version: inspected.version,
          isSystemDefault: Boolean(defaultBundleId && entry.bundleIds.includes(defaultBundleId)),
        },
      })
    } else {
      incompatible = inspected !== undefined
    }
  } else {
    for (const entry of MAC_BROWSERS) {
      const paths = [
        path.join('/Applications', entry.appBundle, 'Contents', 'MacOS', entry.executableName),
        path.join(homedir(), 'Applications', entry.appBundle, 'Contents', 'MacOS', entry.executableName),
      ]
      for (const candidatePath of paths) {
        const inspected = await inspectMacExecutable(candidatePath, [entry])
        if (inspected?.matched && inspected.version) {
          discovered.push({
            executable: inspected.executable,
            view: {
              id: entry.id,
              product: entry.product,
              name: entry.name,
              version: inspected.version,
              isSystemDefault: Boolean(defaultBundleId && entry.bundleIds.includes(defaultBundleId)),
            },
          })
          break
        }
        incompatible ||= inspected !== undefined
      }
    }
    const installed = installPath ? readInstalledManagedBrowser(installPath) : null
    if (installed?.record.platform === 'mac-arm64') {
      const inspected = await inspectMacManagedExecutable(installed.executable)
      if (inspected) {
        discovered.push({
          executable: inspected.executable,
          view: {
            id: MANAGED_BROWSER_CANDIDATE_ID,
            product: 'chrome',
            name: MANAGED_BROWSER_DISPLAY_NAME,
            version: inspected.version,
            isSystemDefault: false,
            managed: true,
          },
        })
      }
    }
  }

  const sorted = sortBrowserCandidates(discovered)
  if (!sorted.length) {
    baseIssues.push(incompatible ? 'browser-incompatible' : executablePath === undefined ? 'browser-not-found' : 'executable-invalid')
  }
  const primary = sorted[0]
  return {
    environment: {
      ...host,
      osVersion: osVersion ?? host.osVersion,
      browser: primary ? { product: primary.view.product, version: primary.view.version } : null,
      browsers: sorted.map(item => item.view),
      videoCodecs: ['jpeg'],
      issues: [...baseIssues],
    },
    candidates: sorted,
    baseIssues,
    interactive,
  }
}
