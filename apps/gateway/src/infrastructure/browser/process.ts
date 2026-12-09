import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StoragePaths } from '../storage-path.js'
import { BrowserAccessError } from './access.js'
import { BrowserCdpPipe } from './cdp-pipe.js'

/** 私有管道的进程所有者；只有确认整组退出后才能释放持久 Profile 的占用。 */
export interface OwnedBrowserProcess {
  readonly cdp: BrowserCdpPipe
  verify(): Promise<void>
  close(): Promise<void>
}

function processFailed(): BrowserAccessError {
  return new BrowserAccessError('BROWSER_PROCESS_FAILED')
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
    if (!status.isFile() || status.uid !== process.getuid?.() || (status.mode & 0o077) || status.nlink !== 1 || status.size > 128) {
      throw processFailed()
    }
    const claim = JSON.parse(readFileSync(marker, 'utf8')) as { groupId?: number } | null
    const pid = claim?.groupId
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || groupExists(pid)) throw processFailed()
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

/** 已通过探测的 Mac 使用独立进程组；保留 Chrome 沙箱，不接触日常浏览器。须持有 Keiko 实例锁。 */
export function launchManagedChrome(paths: StoragePaths, executable: string): OwnedBrowserProcess {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !process.getuid?.() || !path.isAbsolute(executable)) {
    throw new BrowserAccessError('BROWSER_NOT_AVAILABLE')
  }
  requirePrivateDirectory(paths.dataRoot)
  requirePrivateDirectory(paths.runtimePath)
  requirePrivateDirectory(paths.browserRuntimePath, true)
  requirePrivateDirectory(path.dirname(paths.browserProfilePath), true)
  requirePrivateDirectory(paths.browserProfilePath, true)
  const marker = path.join(paths.browserRuntimePath, 'chrome.json')
  claimProfile(marker)
  const child: ChildProcess = spawn(executable, [
    `--user-data-dir=${paths.browserProfilePath}`, '--remote-debugging-pipe', '--no-first-run',
    '--no-default-browser-check', '--disable-sync', '--disable-breakpad', '--disable-background-mode',
    // 滚轮派发需要合成器更新，即使受管窗口被宿主上的其他窗口遮挡。
    '--disable-backgrounding-occluded-windows', '--window-size=1280,800', 'about:blank',
  ], {
    cwd: paths.browserRuntimePath, shell: false, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    // 不把 Gateway 环境中的 Bearer、密钥、代理和加载器变量交给网页子进程。
    env: { HOME: homedir(), TMPDIR: tmpdir(), LANG: process.env.LANG, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  const cdp = new BrowserCdpPipe(child.stdio[3] as Writable, child.stdio[4] as Readable)
  let rootExited = false
  let released = false
  const pid = child.pid
  child.once('exit', () => { rootExited = true; cdp.close() })
  child.on('error', () => { if (pid === undefined) rootExited = true; cdp.close() })
  const exited = () => rootExited && (pid === undefined || !groupExists(pid))
  const terminate = (signal: NodeJS.Signals) => {
    // 只对仍由本次 spawn 拥有根进程的组发信号；根已退出时不因组号仍存在补发。
    if (pid === undefined || rootExited || child.exitCode !== null || child.signalCode !== null) return
    try { process.kill(-pid, signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  return {
    cdp,
    async verify() {
      if (pid === undefined) throw processFailed()
      writeFileSync(marker, JSON.stringify({ groupId: pid }) + '\n', { flag: 'r+', flush: true })
      const info = await cdp.send<{ product?: string }>('Browser.getVersion')
      if (!info.product || !/^Chrome\/\d+(?:\.\d+){3}$/.test(info.product) || Number(info.product.split('/')[1]?.split('.')[0]) < 136) {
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
        terminate('SIGTERM')
        if (!await waitForExit(exited, 1000)) {
          terminate('SIGKILL')
          if (!await waitForExit(exited, 2500)) throw processFailed()
        }
      }
      unlinkSync(marker)
      released = true
    },
  }
}
