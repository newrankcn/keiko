import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { BrowserEnvironmentDiagnostics, BrowserEnvironmentIssue } from '@keiko/protocol/gateway'

const executeFile = promisify(execFile)
const CHROME_EXECUTABLE = path.join('Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
const CHROME_SIGNATURE = 'identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"'

/** 内部探测结果：只传出诊断，实际可执行路径不经 HTTP 状态返回。 */
export interface BrowserDiscovery {
  readonly environment: BrowserEnvironmentDiagnostics
  readonly executable?: string
}

async function systemOutput(file: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await executeFile(file, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 })
    return stdout.trim()
  } catch {
    return undefined
  }
}

async function inspectChrome(candidate: string): Promise<{ executable: string; version?: string } | undefined> {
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
  // 先核验发行者与 bundle 身份，再读签名覆盖的元数据；探测不执行候选程序。
  if (await systemOutput('/usr/bin/codesign', ['--verify', '--deep', `-R=${CHROME_SIGNATURE}`, '--', executable]) === undefined) return { executable }
  const version = await systemOutput('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(contents, 'Info.plist')])
  if (!version || !/^\d+\.\d+\.\d+\.\d+$/.test(version) || Number(version.split('.')[0]) < 136) return { executable }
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

/** 已验证的 macOS 路径采用可见 Chrome；其他平台在专项验证前不能进入启动链路。 */
export async function discoverManagedBrowser(executablePath?: string): Promise<BrowserDiscovery> {
  const platform = process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32' ? process.platform : 'other'
  const host: Pick<BrowserEnvironmentDiagnostics, 'platform' | 'arch' | 'osVersion'> = { platform, arch: process.arch, osVersion: release() }
  if (platform !== 'darwin' || process.arch !== 'arm64') {
    return { environment: { ...host, browser: null, issues: [platform === 'other' ? 'unsupported-platform' : 'platform-unverified'] } }
  }
  const candidates = executablePath === undefined
    ? [path.join('/Applications', CHROME_EXECUTABLE), path.join(homedir(), 'Applications', CHROME_EXECUTABLE)]
    : [executablePath]
  const [interactive, osVersion] = await Promise.all([hasMacDesktop(), systemOutput('/usr/bin/sw_vers', ['-productVersion'])])
  const issues: BrowserEnvironmentIssue[] = []
  if (!interactive) issues.push('interactive-session-required')
  let incompatible = false
  for (const candidate of candidates) {
    const chrome = await inspectChrome(candidate)
    if (chrome?.version) {
      return {
        environment: { ...host, osVersion: osVersion ?? host.osVersion, browser: { product: 'chrome', version: chrome.version }, issues },
        ...(interactive ? { executable: chrome.executable } : {}),
      }
    }
    incompatible ||= chrome !== undefined
  }
  issues.push(incompatible ? 'browser-incompatible' : executablePath === undefined ? 'browser-not-found' : 'executable-invalid')
  return { environment: { ...host, osVersion: osVersion ?? host.osVersion, browser: null, issues } }
}
