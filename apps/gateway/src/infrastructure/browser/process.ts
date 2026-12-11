import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BrowserProduct } from '@keiko/protocol/gateway'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import { BrowserCdpPipe, type BrowserCdpTransport } from './cdp-pipe.js'
import { detectLinuxDisplay, detectLinuxVideoEncoder } from './environment.js'
import type { BrowserVideoSource } from './video-stream.js'

const SUPPORTED_PRODUCT = /^(?:Chrome|Edg|Chromium)\/(\d+)(?:\.\d+){3}$/
const XVFB_STARTUP_TIMEOUT_MS = 5000
const XVFB_VIEWPORT_WIDTH = 1280
const XVFB_VIEWPORT_HEIGHT = 800
const XAUTH_PROTOCOL_NAME = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii')

/** 托管进程所有者；确认整组退出后释放持久 Profile 占用。 */
export interface OwnedBrowserProcess {
  readonly cdp: BrowserCdpTransport
  /** 仅在 Linux 私有 Xvfb 且具备 ffmpeg 时提供，供按需 H.264 视频推流使用。 */
  readonly videoSource?: BrowserVideoSource
  verify(): Promise<void>
  close(): Promise<void>
}

export interface LaunchManagedBrowserOptions {
  /** 可选预探测的 ffmpeg 绝对路径；省略且启用私有 Xvfb 时自动按需探测一次。 */
  readonly ffmpegExecutable?: string
}

interface PrivateDisplayOwner {
  readonly display: string
  readonly xauthPath: string
  readonly pid: number | undefined
  readonly exited: () => boolean
  readonly onExit: (listener: () => void) => void
  readonly close: () => Promise<void>
}

function processFailed(): BrowserAccessError {
  return new BrowserAccessError('BROWSER_PROCESS_FAILED')
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff
}

/** 构造 FamilyWild + 空显示号的 MIT-MAGIC-COOKIE-1 二进制 Xauthority 条目，供私有 Xvfb 与同账号 Chrome 独占认证。 */
export function buildWildcardXauthorityBuffer(cookie: Buffer = randomBytes(16)): Buffer {
  if (cookie.length !== 16) throw new RangeError('MIT-MAGIC-COOKIE-1 requires 16 bytes')
  const buffer = Buffer.allocUnsafe(10 + XAUTH_PROTOCOL_NAME.length + cookie.length)
  let offset = 0
  buffer.writeUInt16BE(0xffff, offset); offset += 2 // FamilyWild
  buffer.writeUInt16BE(0, offset); offset += 2      // address_length = 0
  buffer.writeUInt16BE(0, offset); offset += 2      // number_length = 0（通配 -displayfd 动态分配的显示号）
  buffer.writeUInt16BE(XAUTH_PROTOCOL_NAME.length, offset); offset += 2
  XAUTH_PROTOCOL_NAME.copy(buffer, offset); offset += XAUTH_PROTOCOL_NAME.length
  buffer.writeUInt16BE(cookie.length, offset); offset += 2
  cookie.copy(buffer, offset)
  return buffer
}

/** 解析 Xvfb 通过 `-displayfd` 写入的非负显示号（含尾部换行）。 */
export function parseXvfbDisplayFdOutput(output: string): number | null {
  const trimmed = output.trim()
  if (!/^\d{1,5}$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null
}

/** 拒绝非本账号目录和符号链接；路径异常时不修改原有权限，也不接触链接目标。 */
function requirePrivateDirectory(directory: string, create = false): void {
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const status = lstatSync(directory)
  if (!status.isDirectory() || status.uid !== process.getuid?.() || (status.mode & 0o077) !== 0) throw processFailed()
}

function groupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

/** 异常退出后的占用记录只用于复核，不从磁盘恢复进程控制权，不向其中的 PID 发信号。 */
function claimProfile(marker: string): void {
  try {
    const status = lstatSync(marker)
    if (!status.isFile() || status.uid !== process.getuid?.() || (status.mode & 0o077) || status.nlink !== 1 || status.size > 256) {
      throw processFailed()
    }
    const claim = JSON.parse(readFileSync(marker, 'utf8')) as { groupId?: number; displayGroupId?: number } | null
    const pid = claim?.groupId
    const displayPid = claim?.displayGroupId
    if (!isValidPid(pid) || groupExists(pid)) throw processFailed()
    if (displayPid !== undefined && (!isValidPid(displayPid) || groupExists(displayPid))) throw processFailed()
    unlinkSync(marker)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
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
  xauthPath: string
} {
  if (product === 'edge') {
    return {
      profilePath: path.join(path.dirname(paths.browserProfilePath), 'profile-edge'),
      markerPath: path.join(paths.browserRuntimePath, 'edge.json'),
      xauthPath: path.join(paths.browserRuntimePath, 'edge-xvfb.auth'),
    }
  }
  return {
    profilePath: paths.browserProfilePath,
    markerPath: path.join(paths.browserRuntimePath, 'chrome.json'),
    xauthPath: path.join(paths.browserRuntimePath, 'chrome-xvfb.auth'),
  }
}

async function terminateProcessGroup(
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

/** 在 Linux 无图形会话时启动 Gateway 独占的私有 Xvfb（1280x800x24，禁用 TCP 并绑定 0600 Xauthority）。 */
async function startPrivateXvfb(
  xvfbExecutable: string,
  runtimeDir: string,
  xauthPath: string,
): Promise<PrivateDisplayOwner> {
  rmSync(xauthPath, { force: true })
  writeFileSync(xauthPath, buildWildcardXauthorityBuffer(), { flag: 'wx', mode: 0o600, flush: true })
  const xvfb: ChildProcess = spawn(xvfbExecutable, [
    '-displayfd', '3',
    '-screen', '0', '1280x800x24',
    '-nolisten', 'tcp',
    '-noreset',
    '-auth', xauthPath,
  ], {
    cwd: runtimeDir,
    shell: false,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
  })

  let rootExited = false
  let closed = false
  const pid = xvfb.pid
  const exitListeners = new Set<() => void>()
  const notifyExit = () => {
    for (const listener of exitListeners) listener()
  }
  xvfb.once('exit', () => { rootExited = true; notifyExit() })
  xvfb.on('error', () => { if (pid === undefined) rootExited = true; notifyExit() })
  const exited = () => rootExited && (pid === undefined || !groupExists(pid))

  const close = async () => {
    if (closed) return
    try {
      if (!exited()) {
        const stopped = await terminateProcessGroup(xvfb, () => rootExited, exited, 1500, 2500)
        if (!stopped) throw processFailed()
      }
      closed = true
    } finally {
      rmSync(xauthPath, { force: true })
    }
  }

  const fdStream = xvfb.stdio[3] as Readable | null
  if (!fdStream) {
    await close().catch(() => undefined)
    throw processFailed()
  }

  let displayNum: number | null
  let startupCleanupConfirmed = false
  const abortStartup = async () => {
    try {
      await close()
      startupCleanupConfirmed = exited()
    } catch {
      startupCleanupConfirmed = false
    }
  }
  try {
    displayNum = await new Promise<number | null>((resolve, reject) => {
      let settled = false
      let raw = ''
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(processFailed())
      }, XVFB_STARTUP_TIMEOUT_MS)
      timer.unref()
      const finish = (value: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cleanup()
        resolve(value)
      }
      const onData = (chunk: Buffer | string) => {
        raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (raw.length > 32) { finish(null); return }
        if (raw.includes('\n')) finish(parseXvfbDisplayFdOutput(raw))
      }
      const onEnd = () => finish(parseXvfbDisplayFdOutput(raw))
      const onExit = () => finish(null)
      const cleanup = () => {
        fdStream.off('data', onData)
        fdStream.off('end', onEnd)
        fdStream.off('error', onExit)
        xvfb.off('exit', onExit)
        xvfb.off('error', onExit)
      }
      fdStream.on('data', onData)
      fdStream.once('end', onEnd)
      fdStream.once('error', onExit)
      xvfb.once('exit', onExit)
      xvfb.once('error', onExit)
    })
  } catch (error) {
    await abortStartup()
    throw Object.assign(error instanceof Error ? error : processFailed(), { xvfbExited: startupCleanupConfirmed })
  } finally {
    fdStream.destroy()
  }

  if (displayNum === null || rootExited || pid === undefined) {
    await abortStartup()
    throw Object.assign(processFailed(), { xvfbExited: startupCleanupConfirmed })
  }

  return {
    display: `:${displayNum}`,
    xauthPath,
    pid,
    exited,
    onExit: (listener) => { exitListeners.add(listener) },
    close,
  }
}

/**
 * 在已支持的 macOS arm64 或 Linux x64 宿主上以独立进程组启动有头浏览器。
 * 保留浏览器沙箱与默认持久 Profile，Linux 无图形会话时自动创建并托管私有 Xvfb；须持有 Keiko 实例锁。
 */
export async function launchManagedBrowser(
  paths: StoragePaths,
  executable: string,
  product: BrowserProduct = 'chrome',
  options?: LaunchManagedBrowserOptions,
): Promise<OwnedBrowserProcess> {
  const supported = (process.platform === 'darwin' && process.arch === 'arm64')
    || (process.platform === 'linux' && process.arch === 'x64')
  if (!supported || !process.getuid?.() || !path.isAbsolute(executable)) {
    throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
  }
  const { profilePath, markerPath, xauthPath } = resolveManagedProfileLayout(paths, product)
  requirePrivateDirectory(paths.dataRoot)
  requirePrivateDirectory(paths.runtimePath)
  requirePrivateDirectory(paths.browserRuntimePath, true)
  requirePrivateDirectory(path.dirname(profilePath), true)
  requirePrivateDirectory(profilePath, true)
  claimProfile(markerPath)

  let privateDisplay: PrivateDisplayOwner | undefined
  let videoSource: BrowserVideoSource | undefined
  const env: NodeJS.ProcessEnv = {
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: process.env.LANG || 'C.UTF-8',
    PATH: process.platform === 'linux' ? '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' : '/usr/bin:/bin:/usr/sbin:/sbin',
  }

  try {
    if (process.platform === 'linux') {
      const display = await detectLinuxDisplay()
      if (display.kind === 'missing') {
        unlinkSync(markerPath)
        throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
      }
      if (display.kind === 'existing') {
        env.DISPLAY = display.display
        if (process.env.XAUTHORITY && path.isAbsolute(process.env.XAUTHORITY)) {
          env.XAUTHORITY = process.env.XAUTHORITY
        }
      } else {
        privateDisplay = await startPrivateXvfb(display.executable, paths.browserRuntimePath, xauthPath)
        env.DISPLAY = privateDisplay.display
        env.XAUTHORITY = privateDisplay.xauthPath
        const ffmpegExecutable = options?.ffmpegExecutable ?? await detectLinuxVideoEncoder()
        if (ffmpegExecutable) {
          videoSource = {
            display: privateDisplay.display,
            xauthPath: privateDisplay.xauthPath,
            width: XVFB_VIEWPORT_WIDTH,
            height: XVFB_VIEWPORT_HEIGHT,
            ffmpegExecutable,
          }
        }
      }
    }
  } catch (error) {
    if (privateDisplay) {
      await privateDisplay.close().catch(() => undefined)
      if (privateDisplay.exited()) rmSync(markerPath, { force: true })
    } else if ((error as { xvfbExited?: boolean } | undefined)?.xvfbExited === true) {
      rmSync(markerPath, { force: true })
    }
    throw error
  }

  const args = [
    `--user-data-dir=${profilePath}`, '--remote-debugging-pipe', '--no-first-run',
    '--no-default-browser-check', '--disable-sync', '--disable-breakpad', '--disable-background-mode',
    // 防止有头窗口被遮挡或非聚焦时降频，保证滚轮/动画与合成器维持稳定帧率。
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--disable-ipc-flooding-protection',
    `--window-size=${XVFB_VIEWPORT_WIDTH},${XVFB_VIEWPORT_HEIGHT}`,
    ...(process.platform === 'linux'
      // Linux 无桌面/LXC 下固定窗口位置、规避 64 MiB /dev/shm 限制并直接持久化 Cookie，绝不关闭沙箱或切换无头。
      ? [
          '--window-position=0,0', '--ozone-platform=x11', '--disable-dev-shm-usage', '--password-store=basic',
          // 启用 Xvfb H.264 抓屏时隐藏浏览器原生顶栏，使 1280×800 X11 帧缓冲与网页 CSS 视口 1:1 对齐。
          ...(videoSource ? ['--kiosk'] : []),
        ]
      : []),
    'about:blank',
  ]

  let child: ChildProcess
  try {
    child = spawn(executable, args, {
      cwd: paths.browserRuntimePath, shell: false, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      // 不把 Gateway 环境中的 Bearer、密钥、代理和加载器变量交给网页子进程。
      env,
    })
  } catch (error) {
    if (privateDisplay) {
      await privateDisplay.close().catch(() => undefined)
      if (privateDisplay.exited()) rmSync(markerPath, { force: true })
    } else {
      rmSync(markerPath, { force: true })
    }
    throw error
  }

  const cdp = new BrowserCdpPipe(child.stdio[3] as Writable, child.stdio[4] as Readable)
  let rootExited = false
  let released = false
  const pid = child.pid
  child.once('exit', () => { rootExited = true; cdp.close() })
  child.on('error', () => { if (pid === undefined) rootExited = true; cdp.close() })
  privateDisplay?.onExit(() => { cdp.close() })
  const exited = () => rootExited && (pid === undefined || !groupExists(pid))

  return {
    cdp,
    ...(videoSource ? { videoSource } : {}),
    async verify() {
      if (pid === undefined || privateDisplay?.exited()) throw processFailed()
      const claim = privateDisplay?.pid !== undefined
        ? { groupId: pid, displayGroupId: privateDisplay.pid }
        : { groupId: pid }
      writeFileSync(markerPath, JSON.stringify(claim) + '\n', { flag: 'r+', flush: true })
      const info = await cdp.send<{ product?: string }>('Browser.getVersion')
      const match = info.product ? SUPPORTED_PRODUCT.exec(info.product) : null
      if (!match || Number(match[1]) < 136) {
        throw processFailed()
      }
    },
    async close() {
      if (released) return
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
      if (privateDisplay) await privateDisplay.close()
      unlinkSync(markerPath)
      released = true
    },
  }
}

/** 兼容旧导出名；默认以 Chrome 受管模式启动。 */
export function launchManagedChrome(paths: StoragePaths, executable: string): Promise<OwnedBrowserProcess> {
  return launchManagedBrowser(paths, executable, 'chrome')
}
