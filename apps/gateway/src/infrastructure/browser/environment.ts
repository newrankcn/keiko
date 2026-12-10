import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir, release } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  BrowserCandidateView, BrowserConnectionMode, BrowserEnvironmentDiagnostics,
  BrowserEnvironmentIssue, BrowserProduct, BrowserSelectionView,
} from '@keiko/protocol/gateway'
import type { LocalBrowserAttachEndpoint } from './attach.js'

const executeFile = promisify(execFile)
const DEVTOOLS_WS_PATH = /^\/devtools\/browser\/[A-Za-z0-9_-]{1,128}$/
const MAX_ACTIVE_PORT_BYTES = 512
const PORT_PROBE_TIMEOUT_MS = 250
const MIN_CHROMIUM_MAJOR = 136
const LINUX_XVFB_CANDIDATES = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'] as const
const LOCAL_X11_DISPLAY = /^:(\d{1,5})(?:\.\d{1,3})?$/
const LINUX_BROWSER_VERSION = /^(Google Chrome|Microsoft Edge|Chromium)\s+(\d+\.\d+\.\d+\.\d+)(?:\s|$)/i

interface MacBrowserCatalogEntry {
  readonly id: 'chrome' | 'edge'
  readonly product: 'chrome' | 'edge'
  readonly name: string
  readonly appBundle: string
  readonly executableName: string
  readonly bundleIds: readonly string[]
  readonly signature: string
  readonly userDataRelativePath: string
}

interface LinuxBrowserCatalogEntry {
  readonly id: 'chrome' | 'edge' | 'chromium'
  readonly product: 'chrome' | 'edge' | 'chromium'
  readonly name: string
  readonly executablePaths: readonly string[]
  readonly desktopIds: readonly string[]
  readonly userDataRelativePath: string
}

const LINUX_BROWSERS: readonly LinuxBrowserCatalogEntry[] = [
  {
    id: 'chrome',
    product: 'chrome',
    name: 'Google Chrome',
    executablePaths: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'],
    desktopIds: ['google-chrome.desktop', 'google-chrome-stable.desktop'],
    userDataRelativePath: path.join('.config', 'google-chrome'),
  },
  {
    id: 'edge',
    product: 'edge',
    name: 'Microsoft Edge',
    executablePaths: ['/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'],
    desktopIds: ['microsoft-edge.desktop', 'microsoft-edge-stable.desktop'],
    userDataRelativePath: path.join('.config', 'microsoft-edge'),
  },
  {
    id: 'chromium',
    product: 'chromium',
    name: 'Chromium',
    executablePaths: ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
    desktopIds: ['chromium.desktop', 'chromium-browser.desktop'],
    userDataRelativePath: path.join('.config', 'chromium'),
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
    userDataRelativePath: path.join('Google', 'Chrome'),
  },
  {
    id: 'edge',
    product: 'edge',
    name: 'Microsoft Edge',
    appBundle: 'Microsoft Edge.app',
    executableName: 'Microsoft Edge',
    bundleIds: ['com.microsoft.edgemac'],
    signature: 'identifier "com.microsoft.edgemac" and anchor apple generic and certificate leaf[subject.OU] = "UBF8T346G9"',
    userDataRelativePath: 'Microsoft Edge',
  },
]

/** 单个已发现浏览器的内部完整元数据；executable 与 attachEndpoint 不经 HTTP 返回。 */
export interface DiscoveredBrowserCandidate {
  readonly view: BrowserCandidateView
  readonly executable: string
  readonly attachEndpoint?: LocalBrowserAttachEndpoint
}

/** 内部探测结果：同时包含对外脱敏诊断与内部候选可执行/直连端点。 */
export interface BrowserDiscovery {
  readonly environment: BrowserEnvironmentDiagnostics
  readonly candidates: readonly DiscoveredBrowserCandidate[]
  readonly baseIssues: readonly BrowserEnvironmentIssue[]
  readonly interactive: boolean
}

/** 根据当前探测结果与用户偏好解析出的生效选择与可执行目标。 */
export interface ResolvedBrowserSelection {
  readonly selection: BrowserSelectionView
  readonly environment: BrowserEnvironmentDiagnostics
  readonly target?:
    | { readonly mode: 'attach'; readonly endpoint: LocalBrowserAttachEndpoint; readonly candidate: DiscoveredBrowserCandidate }
    | { readonly mode: 'managed'; readonly executable: string; readonly product: BrowserProduct; readonly candidate: DiscoveredBrowserCandidate }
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

/** 解析 Linux 浏览器 `--version` 输出，校验受支持产品与最低主版本（136+）。 */
export function parseLinuxBrowserVersion(output: string): { readonly product: BrowserProduct; readonly version: string } | null {
  const match = LINUX_BROWSER_VERSION.exec(output.trim())
  if (!match) return null
  const label = match[1]!.toLowerCase()
  const version = match[2]!
  const major = Number(version.split('.')[0])
  if (!Number.isSafeInteger(major) || major < MIN_CHROMIUM_MAJOR) return null
  const product: BrowserProduct = label === 'google chrome'
    ? 'chrome'
    : label === 'microsoft edge'
      ? 'edge'
      : 'chromium'
  return { product, version }
}

/** 仅接受本机 Unix 域 X11 显示号（如 `:0`、`:99`、`:0.0`），拒绝远程 X11 显示地址。 */
export function parseLocalX11DisplayNumber(display: string | undefined): number | null {
  if (!display) return null
  const match = LOCAL_X11_DISPLAY.exec(display.trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null
}

/** 解析 Chromium 写入的 DevToolsActivePort 两行文本，拒绝非法端口与路径。 */
export function parseDevToolsActivePort(content: string): { readonly port: number; readonly wsPath: string } | null {
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length < 2) return null
  const portText = lines[0]!
  const wsPath = lines[1]!
  if (!/^\d{1,5}$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !DEVTOOLS_WS_PATH.test(wsPath)) return null
  return { port, wsPath }
}

/** 仅向 127.0.0.1 发起短时 TCP 探活，确认端口处于监听且不触发 WebSocket 授权弹窗。 */
async function isLoopbackPortListening(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** 单个用户目录 DevToolsActivePort 探活结果：明确区分未开启与操作系统拒绝读取（如 macOS EPERM）。 */
export type DevToolsActivePortProbeResult =
  | { readonly status: 'ready'; readonly endpoint: LocalBrowserAttachEndpoint }
  | { readonly status: 'permission-denied' }
  | { readonly status: 'not-enabled' }

/** 解析 Chromium 在用户目录创建的 SingletonLock 符号链接（格式 <hostname>-<pid>）。 */
export function parseSingletonLockPid(target: string): number | null {
  const match = /-(\d+)$/.exec(target.trim())
  if (!match) return null
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff ? pid : null
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 校验指定浏览器主进程 PID 确实正在 127.0.0.1:<port> 监听，避免不同浏览器的过期 DevToolsActivePort 撞端口误判。 */
async function isBrowserPidListeningOnPort(userDataDir: string, port: number): Promise<boolean> {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    let lockTarget: string
    try {
      lockTarget = await readlink(path.join(userDataDir, 'SingletonLock'))
    } catch {
      return false
    }
    const pid = parseSingletonLockPid(lockTarget)
    if (!pid || !isProcessAlive(pid)) return false
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await executeFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN'], {
          encoding: 'utf8', timeout: 3000, maxBuffer: 32 * 1024,
        })
        return stdout.includes(`127.0.0.1:${port}`) || stdout.includes(`[::1]:${port}`) || stdout.includes(`*:${port}`)
      } catch (error) {
        // lsof 在目标进程未监听该端口时以退出码 1 结束；仅在命令不存在时才退回通用回环探测。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
    }
  }
  return isLoopbackPortListening(port)
}

/** 读取并校验当前用户目录中的 DevToolsActivePort；不接触任何业务 Cookie 或 Profile 数据。 */
export async function probeDevToolsActivePort(
  userDataDir: string,
  product: BrowserProduct,
  checkPort: (port: number, dir: string) => Promise<boolean> = (port, dir) => isBrowserPidListeningOnPort(dir, port),
): Promise<DevToolsActivePortProbeResult> {
  const portFile = path.join(userDataDir, 'DevToolsActivePort')
  try {
    const status = await lstat(portFile)
    const uid = process.getuid?.()
    if (!status.isFile() || (uid !== undefined && status.uid !== uid) || status.size <= 0 || status.size > MAX_ACTIVE_PORT_BYTES) {
      return { status: 'not-enabled' }
    }
    const parsed = parseDevToolsActivePort(await readFile(portFile, 'utf8'))
    if (!parsed) return { status: 'not-enabled' }
    if (!await checkPort(parsed.port, userDataDir)) return { status: 'not-enabled' }
    return { status: 'ready', endpoint: { product, port: parsed.port, wsPath: parsed.wsPath } }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') return { status: 'permission-denied' }
    return { status: 'not-enabled' }
  }
}

/** 从 macOS LaunchServices 读取系统默认 HTTP(S) 浏览器 Bundle ID（小写）。 */
export async function detectMacSystemDefaultBundleId(): Promise<string | undefined> {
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

/** 按系统默认优先、其余保持稳定目录顺序排列浏览器候选。 */
export function sortBrowserCandidates<T extends { readonly view: Pick<BrowserCandidateView, 'isSystemDefault'> }>(
  candidates: readonly T[],
): T[] {
  return [...candidates].sort((left, right) => Number(right.view.isSystemDefault) - Number(left.view.isSystemDefault))
}

/** 将探测结果与用户偏好合并为最终生效的浏览器选择、诊断和启动/直连目标。 */
export function resolveBrowserSelection(
  discovery: BrowserDiscovery,
  preferred: {
    readonly browserId?: string
    readonly product?: BrowserProduct
    readonly mode: BrowserConnectionMode
  },
): ResolvedBrowserSelection {
  const candidates = discovery.candidates
  const chosen = (preferred.browserId ? candidates.find(item => item.view.id === preferred.browserId) : undefined)
    ?? (preferred.product ? candidates.find(item => item.view.product === preferred.product) : undefined)
    ?? candidates.find(item => item.view.isSystemDefault)
    ?? candidates[0]

  const issues: BrowserEnvironmentIssue[] = [...discovery.baseIssues]
  if (!chosen) {
    return {
      selection: { browserId: null, mode: preferred.mode },
      environment: {
        ...discovery.environment,
        browser: null,
        browsers: candidates.map(item => item.view),
        issues,
      },
    }
  }

  const effectiveMode: BrowserConnectionMode = chosen.view.id === 'custom' ? 'managed' : preferred.mode
  let target: ResolvedBrowserSelection['target']
  if (effectiveMode === 'attach') {
    if (chosen.attachEndpoint) {
      target = { mode: 'attach', endpoint: chosen.attachEndpoint, candidate: chosen }
    } else {
      const attachIssue: BrowserEnvironmentIssue = chosen.view.attachIssue === 'permission-denied'
        ? 'remote-debugging-permission-denied'
        : 'remote-debugging-not-enabled'
      if (!issues.includes(attachIssue)) issues.push(attachIssue)
    }
  } else if (chosen.view.managedReady) {
    target = { mode: 'managed', executable: chosen.executable, product: chosen.view.product, candidate: chosen }
  }

  return {
    selection: { browserId: chosen.view.id, mode: effectiveMode },
    environment: {
      ...discovery.environment,
      browser: { product: chosen.view.product, version: chosen.view.version },
      browsers: candidates.map(item => item.view),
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

async function hasSetuidChromeSandbox(executable: string): Promise<boolean> {
  try {
    const info = await stat(path.join(path.dirname(executable), 'chrome-sandbox'))
    return info.isFile() && info.uid === 0 && (info.mode & 0o4000) !== 0 && (info.mode & 0o111) !== 0
  } catch {
    return false
  }
}

async function isLinuxSandboxReady(executables: readonly string[]): Promise<boolean> {
  const uid = process.getuid?.()
  if (!uid || uid === 0) return false
  if (!executables.length) return true
  try {
    const cloneFlag = (await readFile('/proc/sys/kernel/unprivileged_userns_clone', 'utf8')).trim()
    if (cloneFlag === '0') {
      for (const executable of executables) {
        if (await hasSetuidChromeSandbox(executable)) return true
      }
      return false
    }
  } catch { /* 该 sysctl 仅在部分 Debian/Ubuntu 内核暴露，缺失视为未显式禁用。 */ }
  return true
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
): Promise<BrowserDiscovery> {
  const [osReleaseRaw, display, defaultDesktopId] = await Promise.all([
    readFile('/etc/os-release', 'utf8').catch(() => ''),
    detectLinuxDisplay(),
    detectLinuxSystemDefaultDesktopId(),
  ])
  const distribution = parseLinuxOsRelease(osReleaseRaw)
  const baseIssues: BrowserEnvironmentIssue[] = []
  const displayReady = display.kind !== 'missing'
  if (!displayReady) baseIssues.push('virtual-display-missing')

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
          attachReady: false,
          managedReady: false,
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
          const probe = await probeDevToolsActivePort(path.join(homedir(), entry.userDataRelativePath), entry.product)
          discovered.push({
            executable: inspected.executable,
            ...(probe.status === 'ready' ? { attachEndpoint: probe.endpoint } : {}),
            view: {
              id: entry.id,
              product: entry.product,
              name: entry.name,
              version: inspected.version,
              isSystemDefault: Boolean(defaultDesktopId && entry.desktopIds.includes(defaultDesktopId)),
              attachReady: probe.status === 'ready',
              ...(probe.status !== 'ready' ? { attachIssue: probe.status } : {}),
              managedReady: false,
            },
          })
          break
        }
        incompatible ||= inspected !== undefined
      }
    }
  }

  const sandboxReady = await isLinuxSandboxReady(discovered.map(item => item.executable))
  if (!sandboxReady) baseIssues.push('sandbox-unavailable')
  const managedReady = displayReady && sandboxReady
  const finalized = sortBrowserCandidates(discovered.map(item => ({
    ...item,
    view: { ...item.view, managedReady },
  })))

  if (!finalized.length) {
    baseIssues.push(incompatible ? 'browser-incompatible' : executablePath === undefined ? 'browser-not-found' : 'executable-invalid')
  }
  const primary = finalized[0]
  return {
    environment: {
      ...host,
      ...(distribution ? { distribution } : {}),
      browser: primary ? { product: primary.view.product, version: primary.view.version } : null,
      browsers: finalized.map(item => item.view),
      issues: [...baseIssues],
    },
    candidates: finalized,
    baseIssues,
    interactive: managedReady,
  }
}

/** 探测已支持的 macOS arm64 与 Linux x64 宿主机浏览器、系统默认项、有头显示与远程调试状态。 */
export async function discoverManagedBrowser(executablePath?: string): Promise<BrowserDiscovery> {
  const platform = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32' ? process.platform : 'other'
  const host: Pick<BrowserEnvironmentDiagnostics, 'platform' | 'arch' | 'osVersion'> = { platform, arch: process.arch, osVersion: release() }
  if (platform === 'linux' && process.arch === 'x64') {
    return discoverLinuxBrowser(host, executablePath)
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
  const appSupport = path.join(homedir(), 'Library', 'Application Support')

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
          attachReady: false,
          managedReady: interactive,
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
          const probe = await probeDevToolsActivePort(path.join(appSupport, entry.userDataRelativePath), entry.product)
          discovered.push({
            executable: inspected.executable,
            ...(probe.status === 'ready' ? { attachEndpoint: probe.endpoint } : {}),
            view: {
              id: entry.id,
              product: entry.product,
              name: entry.name,
              version: inspected.version,
              isSystemDefault: Boolean(defaultBundleId && entry.bundleIds.includes(defaultBundleId)),
              attachReady: probe.status === 'ready',
              ...(probe.status !== 'ready' ? { attachIssue: probe.status } : {}),
              managedReady: interactive,
            },
          })
          break
        }
        incompatible ||= inspected !== undefined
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
      issues: [...baseIssues],
    },
    candidates: sorted,
    baseIssues,
    interactive,
  }
}
