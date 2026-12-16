import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { BROWSER_VIEWPORT_DEFAULT, type BrowserProduct, type BrowserRuntimeDiagnostics, type BrowserViewport } from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import { BrowserCdpPipe } from './cdp-pipe.js'
import { resolveManagedBrowserCatalogTarget, STANDARD_CHROME_EXECUTABLE } from './catalog.js'
import { BWRAP, CHROME_POLICY, checkChromeIsolation, isolatedChromeArgs, verifyChromePolicy } from './chrome-restrictions.js'
import { browserLanguageLabel, detectLinuxSandboxPolicy } from './environment.js'
import type { WaylandBrowserDisplay } from './selkies-stream.js'

const SUPPORTED_PRODUCT = /^(?:Chrome|Edg|Chromium)\/((\d{1,6})(?:\.\d{1,6}){3})$/
const MAX_STDERR_DIAGNOSTIC_CHARS = 4096

/** 面向 Gateway 本地日志的最小诊断写入接口，避免浏览器模块耦合具体日志实现。 */
export interface BrowserDiagnosticLogger {
  log(level: 'debug' | 'info' | 'warn' | 'error', component: string, message: string, extra?: unknown): void
}

/** 托管进程所有者；通过内部管道确认启动与优雅退出，确认整组退出后释放持久 Profile 占用。 */
export interface OwnedBrowserProcess {
  /** 进程退出或内部控制通道中断时触发。 */
  readonly signal: AbortSignal
  /** 内部通道异常时的可选脱敏诊断详情，仅写服务端日志。 */
  readonly failureDetail?: Readonly<Record<string, unknown>>
  /** 复用启动握手，不向外传递完整产品字符串、命令行或原始设备资料。 */
  verify(): Promise<Pick<BrowserRuntimeDiagnostics, 'version' | 'language' | 'profile' | 'sandbox'>>
  /** 私有策略与实际页面验证必须属于同一进程，信号随其失效。 */
  verifyChromePolicy?(): Promise<AbortSignal | undefined>
  readCompositing?(): Promise<BrowserRuntimeDiagnostics['compositing']>
  close(): Promise<void>
}

/** 启动受管浏览器时的运行时上下文；Linux 下挂载 Selkies 提供的原生 Wayland 显示。 */
export interface LaunchManagedBrowserOptions {
  readonly waylandDisplay: WaylandBrowserDisplay
  /** 可选 Gateway 本地诊断日志器；仅记录服务端排查信息，不透传给前端响应。 */
  readonly logger?: BrowserDiagnosticLogger
}

/** 构造受管浏览器命令行参数时的输入选项。 */
export interface BuildBrowserLaunchArgsOptions {
  readonly platform: NodeJS.Platform
  readonly profilePath: string
  readonly viewport?: BrowserViewport
  readonly disableSandbox?: boolean
}

interface BoundedStderrCapture {
  readonly read: () => string
  readonly waitForEnd: (timeoutMs: number) => Promise<void>
  readonly close: () => void
}

function processFailed(): BrowserAccessError {
  return new BrowserAccessError('BROWSER_PROCESS_FAILED')
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff
}

/** 持续消费子进程 stderr 并仅保留尾部有界摘要，既避免管道写满阻塞子进程，又保留崩溃诊断。 */
function attachBoundedStderr(stream: Readable | null | undefined): BoundedStderrCapture {
  let collected = ''
  let ended = !stream
  const waiters = new Set<() => void>()
  const finish = () => {
    if (ended) return
    ended = true
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (!text) return
    collected += text
    if (collected.length > MAX_STDERR_DIAGNOSTIC_CHARS) {
      collected = collected.slice(-MAX_STDERR_DIAGNOSTIC_CHARS)
    }
  }
  if (stream) {
    stream.on('data', onData)
    stream.once('end', finish)
    stream.once('close', finish)
    stream.on('error', finish)
  }
  return {
    read: () => collected.trim(),
    waitForEnd: async (timeoutMs: number) => {
      if (ended) return
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          waiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        timer.unref()
        waiters.add(done)
      })
    },
    close: () => {
      if (!stream) return
      stream.off('data', onData)
      finish()
      stream.destroy()
    },
  }
}

/** 无法确认旧实例已释放占用时，交由管理员核实，不能直接移除记录。 */
export class BrowserProfileBlockedError extends Error {}

/** 只解释 Chrome 的页面合成状态。软件实现也可暴露 GPU 接口，未知设备不推断硬件加速。 */
export function browserCompositing(gpu?: {
  readonly featureStatus?: { readonly gpu_compositing?: string }
  readonly auxAttributes?: { readonly glRenderer?: string }
}): BrowserRuntimeDiagnostics['compositing'] {
  const status = gpu?.featureStatus?.gpu_compositing
  if (status === 'disabled_software' || status === 'unavailable_software') return 'software'
  const renderer = gpu?.auxAttributes?.glRenderer
  if (status !== 'enabled' || !renderer) return 'unknown'
  if (/swiftshader|llvmpipe|softpipe|software|lavapipe/i.test(renderer)) return 'software'
  return /\b(?:NVIDIA|AMD|Intel|Radeon)\b/i.test(renderer) ? 'hardware' : 'unknown'
}

/** 构造受管浏览器命令行参数；Linux 使用原生 Wayland 后端以最大化原生界面运行（保留标签栏与地址栏），沙箱受限时按策略回退 `--no-sandbox`。 */
export function buildManagedBrowserLaunchArgs(options: BuildBrowserLaunchArgsOptions): string[] {
  const viewport = options.viewport ?? BROWSER_VIEWPORT_DEFAULT
  const linuxArgs = options.platform === 'linux'
    ? [
        '--ozone-platform=wayland', '--disable-dev-shm-usage', '--password-store=basic', '--start-maximized',
        // 在 Profile 初始化前阻止用户扩展运行；安装和管理入口另由强制策略限制。
        '--disable-extensions',
        ...(options.disableSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
      ]
    : []
  return [
    `--user-data-dir=${options.profilePath}`, '--remote-debugging-pipe', '--no-first-run',
    '--no-default-browser-check', '--disable-sync', '--disable-breakpad', '--disable-background-mode',
    // 消除 Chrome for Testing 与 --no-sandbox 顶部提示条，避免干扰原生界面展示。
    '--disable-infobars', '--test-type=gpu',
    // 防止有头窗口被遮挡或非聚焦时降频，保证滚轮/动画与合成器维持稳定帧率。
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--disable-ipc-flooding-protection',
    `--window-size=${viewport.width},${viewport.height}`,
    ...linuxArgs,
    'about:blank',
  ]
}

/** 拒绝非本账号目录和符号链接；路径异常时不修改原有权限，也不接触链接目标。 */
function requirePrivateDirectory(directory: string, create = false, logger?: BrowserDiagnosticLogger): boolean {
  let created = false
  if (create) {
    try {
      mkdirSync(directory, { mode: 0o700 })
      created = true
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const status = lstatSync(directory)
  if (!status.isDirectory() || status.uid !== process.getuid?.() || (status.mode & 0o077) !== 0) {
    logger?.log('error', 'ManagedBrowser', '托管浏览器私有目录权限或类型校验失败', {
      directory,
      isDirectory: status.isDirectory(),
      isSymbolicLink: status.isSymbolicLink(),
      uid: status.uid,
      expectedUid: process.getuid?.(),
      mode: (status.mode & 0o777).toString(8),
    })
    throw processFailed()
  }
  return created
}

/** 回收时仍须确认本次启动的整组进程已退出。 */
export function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

/** 异常退出后的占用记录只用于复核，不从磁盘恢复进程控制权，不向其中的 PID 发信号。 */
function inspectProfileMarker(marker: string, logger?: BrowserDiagnosticLogger): boolean {
  try {
    const status = lstatSync(marker)
    if (!status.isFile() || status.uid !== process.getuid?.() || (status.mode & 0o077) || status.nlink !== 1 || status.size > 256) {
      logger?.log('error', 'ManagedBrowser', '托管浏览器占用记录文件元数据校验失败', {
        marker,
        isFile: status.isFile(),
        uid: status.uid,
        mode: (status.mode & 0o777).toString(8),
        nlink: status.nlink,
        size: status.size,
      })
      throw processFailed()
    }
    const claim = JSON.parse(readFileSync(marker, 'utf8')) as { groupId?: number } | null
    const pid = claim?.groupId
    if (!isValidPid(pid) || groupExists(pid)) {
      logger?.log('error', 'ManagedBrowser', '托管浏览器存在未回收或未完成的占用记录', { marker, groupId: pid })
      throw processFailed()
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new BrowserProfileBlockedError()
  }
}

/** 重新检测只复核占用，不创建、删除文件或向记录中的进程发信号。切换产品也须遵守全局单实例。 */
export function managedProfileBlocked(paths: StoragePaths): boolean {
  try {
    for (const directory of [paths.dataRoot, paths.runtimePath, paths.browserRuntimePath]) requirePrivateDirectory(directory)
    for (const product of ['chrome', 'edge'] as const) inspectProfileMarker(resolveManagedProfileLayout(paths, product).markerPath)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

function claimProfile(marker: string, logger?: BrowserDiagnosticLogger): void {
  if (inspectProfileMarker(marker, logger)) unlinkSync(marker)
  // 在 spawn 前持久化意图；启动身份未知（包括崩溃留下的未完成记录）时禁止重用 Profile。
  writeFileSync(marker, '{}\n', { flag: 'wx', mode: 0o600, flush: true })
}

async function waitForExit(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  while (!ready()) {
    if (performance.now() >= deadline) return false
    await sleep(35)
  }
  return true
}

function resolveManagedProfileLayout(paths: StoragePaths, product: BrowserProduct): {
  profilePath: string
  markerPath: string
} {
  if (product === 'edge') {
    return {
      profilePath: path.join(path.dirname(paths.browserProfilePath), 'profile-edge'),
      markerPath: path.join(paths.browserRuntimePath, 'edge.json'),
    }
  }
  return {
    profilePath: paths.browserProfilePath,
    markerPath: path.join(paths.browserRuntimePath, 'chrome.json'),
  }
}

/** 只终止仍由当前子进程持有的进程组，返回是否已确认退出。 */
export async function terminateProcessGroup(
  child: ChildProcess,
  rootExited: () => boolean,
  exited: () => boolean,
  termTimeoutMs: number,
  killTimeoutMs: number,
): Promise<boolean> {
  const pid = child.pid
  const sendSignal = (signal: NodeJS.Signals) => {
    // 只对仍由本次 spawn 拥有根进程的组发信号；根已退出时不因组号仍存在补发。
    if (pid === undefined || rootExited() || child.exitCode !== null || child.signalCode !== null) return
    try { process.kill(-pid, signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  sendSignal('SIGTERM')
  if (await waitForExit(exited, termTimeoutMs)) return true
  sendSignal('SIGKILL')
  return waitForExit(exited, killTimeoutMs)
}

/**
 * 在 Linux x64 宿主上以独立进程组启动有头浏览器并接入 Selkies 原生 Wayland 合成器。
 * 使用默认持久 Profile，优先保留浏览器沙箱，Linux userns 受限或容器环境时自动回退 `--no-sandbox`。须持有 Keiko 实例锁。
 */
export async function launchManagedBrowser(
  paths: StoragePaths,
  executable: string,
  product: BrowserProduct,
  options: LaunchManagedBrowserOptions,
): Promise<OwnedBrowserProcess> {
  const logger = options.logger
  const supported = process.platform === 'linux' && process.arch === 'x64'
  if (!supported || !process.getuid?.() || !path.isAbsolute(executable)) {
    throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
  }
  const target = resolveManagedBrowserCatalogTarget()
  let trustedStandardChrome = false
  if (executable === STANDARD_CHROME_EXECUTABLE) {
    try {
      const resolved = realpathSync(executable)
      const info = statSync(resolved)
      accessSync(resolved, constants.X_OK)
      trustedStandardChrome = resolved === STANDARD_CHROME_EXECUTABLE && info.isFile() && info.uid === 0 && (info.mode & 0o002) === 0
    } catch { trustedStandardChrome = false }
  }
  if (product !== 'chrome' || !target || !trustedStandardChrome || await checkChromeIsolation()) {
    throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
  }
  const { profilePath, markerPath } = resolveManagedProfileLayout(paths, product)
  requirePrivateDirectory(paths.dataRoot, false, logger)
  requirePrivateDirectory(paths.runtimePath, false, logger)
  requirePrivateDirectory(paths.browserRuntimePath, true, logger)
  requirePrivateDirectory(path.dirname(profilePath), true, logger)
  if (managedProfileBlocked(paths)) throw new BrowserProfileBlockedError()
  const created = requirePrivateDirectory(profilePath, true, logger)
  try { claimProfile(markerPath, logger) }
  catch { throw new BrowserProfileBlockedError() }

  let disableSandbox = false
  try {
    const sandboxPolicy = await detectLinuxSandboxPolicy()
    if (!sandboxPolicy.ready) {
      unlinkSync(markerPath)
      throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
    }
    disableSandbox = sandboxPolicy.disableSandbox
    if (disableSandbox) {
      logger?.log('warn', 'ManagedBrowser', 'Linux 沙箱环境受限，已自动回退为 --no-sandbox 启动受管浏览器', {
        product,
        reason: sandboxPolicy.reason,
      })
    }
  } catch (error) {
    rmSync(markerPath, { force: true })
    throw error
  }

  const { waylandDisplay } = options
  const env: NodeJS.ProcessEnv = {
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: process.env.LANG || 'C.UTF-8',
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    XDG_RUNTIME_DIR: waylandDisplay.runtimeDir,
    WAYLAND_DISPLAY: waylandDisplay.waylandDisplay,
  }

  const args = buildManagedBrowserLaunchArgs({
    platform: process.platform,
    profilePath,
    viewport: { width: waylandDisplay.width, height: waylandDisplay.height },
    disableSandbox,
  })

  let child: ChildProcess
  try {
    child = spawn(BWRAP, isolatedChromeArgs(executable, args), {
      cwd: paths.browserRuntimePath, shell: false, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      // 不把 Gateway 环境中的 Bearer、密钥、代理和加载器变量交给网页子进程。
      env,
    })
  } catch (error) {
    logger?.log('error', 'ManagedBrowser', '拉起托管浏览器子进程失败', { product, disableSandbox, error })
    rmSync(markerPath, { force: true })
    throw error
  }

  // 隔离工具提前退出时管道可能已关闭，由进程握手统一判定启动失败，禁止回退到裸启动。
  const policyPipe = child.stdio.at(5) as Writable | undefined
  policyPipe?.on('error', () => undefined)
  policyPipe?.end(CHROME_POLICY)
  const stderrCapture = attachBoundedStderr(child.stderr)
  const cdp = new BrowserCdpPipe(child.stdio[3] as Writable, child.stdio[4] as Readable)
  let rootExited = false
  let released = false
  let closing = false
  let verified = false
  let unexpectedExit = false
  let loggedUnexpectedExit = false
  let exitCode: number | null = null
  let signalCode: NodeJS.Signals | null = null
  let spawnError: Error | undefined
  const pid = child.pid
  const logUnexpectedBrowserExit = () => {
    if (!unexpectedExit || loggedUnexpectedExit) return
    loggedUnexpectedExit = true
    const stderr = stderrCapture.read()
    logger?.log('error', 'ManagedBrowser', '托管浏览器进程运行中异常退出', {
      product,
      pid,
      disableSandbox,
      exitCode,
      signal: signalCode,
      ...(stderr ? { stderr } : {}),
    })
  }
  child.once('exit', (code, signal) => {
    exitCode = code
    signalCode = signal
    rootExited = true
    if (verified && !closing) unexpectedExit = true
    cdp.close()
  })
  child.once('close', () => {
    logUnexpectedBrowserExit()
  })
  child.on('error', (error) => {
    spawnError = error
    if (pid === undefined) rootExited = true
    cdp.close()
  })
  const exited = () => rootExited && (pid === undefined || !groupExists(pid))

  return {
    signal: cdp.signal,
    get failureDetail() { return cdp.failureDetail },
    async verify() {
      try {
        if (pid === undefined) throw processFailed()
        writeFileSync(markerPath, JSON.stringify({ groupId: pid }) + '\n', { flag: 'r+', flush: true })
        const info = await cdp.send<{ product?: string }>('Browser.getVersion')
        const match = info.product ? SUPPORTED_PRODUCT.exec(info.product) : null
        if (!match || Number(match[2]) < 136 || info.product !== 'Chrome/' + target.version) throw processFailed()
        verified = true
        return {
          version: match[1]!, language: browserLanguageLabel(env.LANG),
          profile: created ? 'created' : 'reused', sandbox: disableSandbox ? 'disabled' : 'unconfirmed',
        }
      } catch (error) {
        if (rootExited) await stderrCapture.waitForEnd(50)
        const stderr = stderrCapture.read()
        logger?.log('error', 'ManagedBrowser', '托管浏览器启动校验失败', {
          product,
          pid,
          disableSandbox,
          exitCode,
          signal: signalCode,
          error: spawnError?.message ?? (error instanceof Error ? error.message : String(error)),
          ...(stderr ? { stderr } : {}),
        })
        throw error
      }
    },
    verifyChromePolicy: () => verified && !closing && !cdp.signal.aborted ? verifyChromePolicy(cdp, logger) : Promise.resolve(undefined),
    async readCompositing() {
      const info = await cdp.send<{ gpu?: Parameters<typeof browserCompositing>[0] }>(
        'SystemInfo.getInfo', undefined, undefined, { softTimeout: true, timeoutMs: 1000 },
      )
      return browserCompositing(info.gpu)
    },
    async close() {
      if (released) return
      closing = true
      try {
        if (unexpectedExit) await stderrCapture.waitForEnd(50)
        logUnexpectedBrowserExit()
        if (!cdp.signal.aborted) {
          const deadline = new AbortController()
          try {
            await Promise.race([cdp.send('Browser.close').catch(() => undefined), sleep(1500, undefined, { signal: deadline.signal })])
          } finally { deadline.abort() }
        }
        cdp.close()
        if (!await waitForExit(exited, 2000)) {
          if (!await terminateProcessGroup(child, () => rootExited, exited, 1000, 2500)) throw processFailed()
        }
        unlinkSync(markerPath)
        released = true
      } finally {
        stderrCapture.close()
      }
    },
  }
}
