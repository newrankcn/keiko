import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import type { BrowserInstallStatus } from '@keiko/protocol/gateway'
import { BrowserAccessError } from './access.js'
import { extractBrowserDeb, extractBrowserZip } from './archive.js'
import { SELKIES_ARTIFACT, type ManagedBrowserArtifact } from './catalog.js'
import type { BrowserDiagnosticLogger } from './process.js'
import {
  installStandardChromeDeb,
  installStandardSelkiesBinary,
  probeLinuxStandardInstaller,
  uninstallStandardChromePackage,
  uninstallStandardSelkiesBinary,
} from './system-dependencies.js'
import type { AptCommandRunner, LinuxStandardInstallerTarget } from './system-dependencies.js'

const DEFAULT_STALL_TIMEOUT_MS = 30_000
const CURRENT_RECORD_FILENAME = 'current.json'
const STANDARD_RECORD_FILENAME = 'standard.json'
const VERSION_PATTERN = /^\d+\.\d+\.\d+\.\d+$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/

/** 持久化在 `<dataRoot>/browser/installed/current.json` 中的内置托管浏览器安装清单。 */
export interface InstalledManagedBrowserRecord {
  readonly version: 1
  readonly product: 'chrome'
  readonly browserVersion: string
  readonly platform: 'linux64' | 'mac-arm64'
  readonly relativeExecutable: string
  readonly sha256: string
  readonly installedAt: string
}

/** 持久化在 `<dataRoot>/browser/installed/standard.json` 中由 Keiko 执行的标准系统安装记录。 */
export interface StandardBrowserInstallRecord {
  readonly version: 2
  readonly chrome?: {
    readonly browserVersion: string
    readonly sha256: string
    readonly installedAt: string
  }
  readonly selkies?: {
    readonly version: string
    readonly sha256: string
    readonly installedAt: string
  }
}

/** 安装器上报的阶段性进度快照，供 ManagedBrowser 节流后通过 SSE 推送给前端。 */
export interface BrowserInstallProgressEvent {
  readonly status: Extract<BrowserInstallStatus, 'downloading' | 'verifying' | 'extracting' | 'installing'>
  readonly downloadedBytes: number | null
  readonly totalBytes: number | null
  readonly progress: number | null
}

interface DownloadOptions {
  readonly installPath: string
  readonly artifact: Pick<ManagedBrowserArtifact, 'size' | 'sha256'>
  readonly url: string
  readonly onProgress?: (event: BrowserInstallProgressEvent) => void
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly stallTimeoutMs?: number
  readonly logger?: BrowserDiagnosticLogger
}

/** 浏览器安装还需要归档布局，用于解包和写入版本清单。 */
export interface InstallManagedBrowserOptions extends DownloadOptions {
  readonly artifact: ManagedBrowserArtifact
}

/** 标准安装 Chrome `.deb` 到系统目录 `/opt/google/chrome` 的输入参数。 */
export interface InstallStandardChromeOptions extends InstallManagedBrowserOptions {
  readonly installer: LinuxStandardInstallerTarget
  readonly runCommand?: AptCommandRunner
}

/** 标准安装 Selkies 到系统目录 `/usr/local/bin/selkies` 的输入参数。 */
export interface InstallStandardSelkiesOptions extends Omit<DownloadOptions, 'artifact'> {
  readonly installer: LinuxStandardInstallerTarget
  readonly verify: (executable: string) => Promise<boolean>
  readonly runCommand?: AptCommandRunner
}

export interface UninstallStandardBrowserOptions {
  readonly installPath: string
  readonly cachePath: string
  readonly installer?: LinuxStandardInstallerTarget
  readonly logger?: BrowserDiagnosticLogger
  readonly runCommand?: AptCommandRunner
}

export interface InstalledManagedBrowserInfo {
  readonly record: InstalledManagedBrowserRecord
  readonly executable: string
}

function installFailed(): BrowserAccessError {
  return new BrowserAccessError('BROWSER_INSTALL_FAILED')
}

function requireOwnedDirectory(
  directory: string,
  create = false,
  logger?: BrowserDiagnosticLogger,
): void {
  if (create) {
    try { fs.mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const status = fs.lstatSync(directory)
  if (!status.isDirectory() || status.isSymbolicLink()
    || (process.getuid && (status.uid !== process.getuid() || (status.mode & 0o077) !== 0))) {
    logger?.log('error', 'ManagedBrowser', '托管浏览器安装目录权限或类型校验失败', {
      directory,
      isDirectory: status.isDirectory(),
      isSymbolicLink: status.isSymbolicLink(),
      uid: status.uid,
      expectedUid: process.getuid?.(),
      mode: (status.mode & 0o777).toString(8),
    })
    throw installFailed()
  }
}

function isSafeRelativeExecutable(value: string): boolean {
  if (!value || value.length > 512 || value.includes('\0') || value.includes('\\') || value.startsWith('/')) {
    return false
  }
  return value.split('/').every(segment => Boolean(segment) && segment !== '.' && segment !== '..')
}

function isInstalledRecord(value: unknown): value is InstalledManagedBrowserRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.version === 1
    && record.product === 'chrome'
    && typeof record.browserVersion === 'string' && VERSION_PATTERN.test(record.browserVersion)
    && (record.platform === 'linux64' || record.platform === 'mac-arm64')
    && typeof record.relativeExecutable === 'string' && isSafeRelativeExecutable(record.relativeExecutable)
    && typeof record.sha256 === 'string' && SHA256_PATTERN.test(record.sha256)
    && typeof record.installedAt === 'string' && record.installedAt.length > 0 && record.installedAt.length <= 64
}

function writeJsonAtomic(installPath: string, filename: string, value: unknown): void {
  const target = path.join(installPath, filename)
  const temp = path.join(installPath, `.${filename}-${crypto.randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true })
    fs.renameSync(temp, target)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}

function writeCurrentRecordAtomic(installPath: string, record: InstalledManagedBrowserRecord): void {
  writeJsonAtomic(installPath, CURRENT_RECORD_FILENAME, record)
}

function isStandardRecord(value: unknown): value is StandardBrowserInstallRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.version !== 2) return false
  if (record.chrome !== undefined) {
    if (!record.chrome || typeof record.chrome !== 'object' || Array.isArray(record.chrome)) return false
    const chrome = record.chrome as Record<string, unknown>
    if (typeof chrome.browserVersion !== 'string' || !VERSION_PATTERN.test(chrome.browserVersion)
      || typeof chrome.sha256 !== 'string' || !SHA256_PATTERN.test(chrome.sha256)
      || typeof chrome.installedAt !== 'string' || !chrome.installedAt.length || chrome.installedAt.length > 64) {
      return false
    }
  }
  if (record.selkies !== undefined) {
    if (!record.selkies || typeof record.selkies !== 'object' || Array.isArray(record.selkies)) return false
    const selkies = record.selkies as Record<string, unknown>
    if (typeof selkies.version !== 'string' || !SEMVER_PATTERN.test(selkies.version)
      || typeof selkies.sha256 !== 'string' || !SHA256_PATTERN.test(selkies.sha256)
      || typeof selkies.installedAt !== 'string' || !selkies.installedAt.length || selkies.installedAt.length > 64) {
      return false
    }
  }
  return Boolean(record.chrome || record.selkies)
}

/** 读取由 Keiko 标准安装的浏览器与显示组件登记记录；损坏或缺失返回 null。 */
export function readStandardBrowserRecord(installPath: string): StandardBrowserInstallRecord | null {
  try {
    requireOwnedDirectory(installPath, false)
    const rootReal = fs.realpathSync(installPath)
    const recordPath = path.join(rootReal, STANDARD_RECORD_FILENAME)
    const recordStat = fs.lstatSync(recordPath)
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || recordStat.size > 16 * 1024) return null
    const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as unknown
    return isStandardRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 检查是否存在旧版私有目录安装的浏览器或显示组件残留（供兼容卸载）。 */
export function hasLegacyManagedBrowserFiles(installPath: string): boolean {
  try {
    requireOwnedDirectory(installPath, false)
    return fs.existsSync(path.join(installPath, CURRENT_RECORD_FILENAME))
      || fs.existsSync(path.join(installPath, 'chrome'))
      || fs.existsSync(path.join(installPath, 'selkies'))
  } catch {
    return false
  }
}

function updateStandardRecord(
  installPath: string,
  patch: Partial<Pick<StandardBrowserInstallRecord, 'chrome' | 'selkies'>>,
): StandardBrowserInstallRecord {
  const existing = readStandardBrowserRecord(installPath)
  const next: StandardBrowserInstallRecord = {
    version: 2,
    ...(existing?.chrome ? { chrome: existing.chrome } : {}),
    ...(existing?.selkies ? { selkies: existing.selkies } : {}),
    ...patch,
  }
  writeJsonAtomic(installPath, STANDARD_RECORD_FILENAME, next)
  return next
}

/**
 * 读取并校验当前已安装的内置托管浏览器记录及可执行文件路径。
 * 任何目录越界、符号链接逃逸、元数据损坏或文件缺失均返回 null，不阻塞宿主探测。
 */
export function readInstalledManagedBrowser(installPath: string): InstalledManagedBrowserInfo | null {
  try {
    requireOwnedDirectory(installPath, false)
    const rootReal = fs.realpathSync(installPath)
    const recordPath = path.join(rootReal, CURRENT_RECORD_FILENAME)
    const recordStat = fs.lstatSync(recordPath)
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || recordStat.size > 16 * 1024) return null
    const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as unknown
    if (!isInstalledRecord(parsed)) return null

    const versionDir = path.join(rootReal, 'chrome', parsed.browserVersion)
    const candidate = path.join(versionDir, ...parsed.relativeExecutable.split('/'))
    const executable = fs.realpathSync(candidate)
    if (executable !== rootReal && !executable.startsWith(rootReal + path.sep)) return null
    const exeStat = fs.statSync(executable)
    if (!exeStat.isFile()) return null
    fs.accessSync(executable, fs.constants.X_OK)
    return { record: parsed, executable }
  } catch {
    return null
  }
}

/** 下载时限制字节数与停滞时间，只有大小及摘要均匹配后才允许解包或执行。 */
async function downloadVerified(archivePath: string, options: DownloadOptions): Promise<string> {
  const { artifact, url, onProgress, signal, logger } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
  signal?.throwIfAborted()
  onProgress?.({ status: 'downloading', downloadedBytes: 0, totalBytes: artifact.size, progress: 0 })

  const stallController = new AbortController()
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const resetStallTimer = () => {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      stallController.abort(installFailed())
    }, stallTimeoutMs)
    stallTimer.unref()
  }
  const combinedSignal = signal ? AbortSignal.any([signal, stallController.signal]) : stallController.signal
  resetStallTimer()

  let downloadedBytes = 0
  let loggedFailure = false
  const hash = crypto.createHash('sha256')
  try {
    const response = await fetchImpl(url, { signal: combinedSignal, redirect: 'follow' })
    if (!response.ok || !response.body) {
      loggedFailure = true
      logger?.log('error', 'ManagedBrowser', '托管浏览器安装包下载响应异常', {
        url,
        status: response.status,
        hasBody: Boolean(response.body),
      })
      throw installFailed()
    }
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader)
      if (!Number.isSafeInteger(declared) || declared !== artifact.size) {
        loggedFailure = true
        logger?.log('error', 'ManagedBrowser', '托管浏览器安装包响应大小与预期不符', {
          url,
          declaredBytes: contentLengthHeader,
          expectedBytes: artifact.size,
        })
        await response.body.cancel().catch(() => undefined)
        throw installFailed()
      }
    }

    const fd = fs.openSync(archivePath, 'wx', 0o600)
    const output = fs.createWriteStream(archivePath, { fd, autoClose: true })
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (chunk.length > 0) resetStallTimer()
        downloadedBytes += chunk.length
        if (downloadedBytes > artifact.size) {
          loggedFailure = true
          logger?.log('error', 'ManagedBrowser', '托管浏览器安装包下载字节数超出预期上限', {
            url,
            downloadedBytes,
            expectedBytes: artifact.size,
          })
          callback(installFailed())
          return
        }
        hash.update(chunk)
        const progress = artifact.size > 0
          ? Math.min(100, Math.floor((downloadedBytes * 100) / artifact.size))
          : 100
        onProgress?.({
          status: 'downloading',
          downloadedBytes,
          totalBytes: artifact.size,
          progress,
        })
        callback(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), counter, output, {
      signal: combinedSignal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (!loggedFailure) {
      if (stallController.signal.aborted) {
        logger?.log('error', 'ManagedBrowser', '托管浏览器安装包下载停滞超时', {
          url,
          stallTimeoutMs,
          downloadedBytes,
          expectedBytes: artifact.size,
        })
      } else {
        logger?.log('error', 'ManagedBrowser', '托管浏览器安装包下载传输失败', {
          url,
          downloadedBytes,
          expectedBytes: artifact.size,
          error,
        })
      }
    }
    throw error instanceof BrowserAccessError ? error : installFailed()
  } finally {
    clearTimeout(stallTimer)
  }

  signal?.throwIfAborted()
  onProgress?.({ status: 'verifying', downloadedBytes: artifact.size, totalBytes: artifact.size, progress: 100 })
  const actualSha256 = hash.digest('hex')
  if (downloadedBytes !== artifact.size || actualSha256 !== artifact.sha256) {
    logger?.log('error', 'ManagedBrowser', '托管浏览器安装包完整性校验失败', {
      url,
      downloadedBytes,
      expectedBytes: artifact.size,
      actualSha256,
      expectedSha256: artifact.sha256,
    })
    throw installFailed()
  }
  return actualSha256
}

/** 仅从 Gateway 私有目录读取本版 Selkies；版本兼容性由宿主探测复核。 */
export function readInstalledSelkies(installPath: string): string | undefined {
  try {
    requireOwnedDirectory(installPath)
    const directory = path.join(installPath, 'selkies')
    requireOwnedDirectory(directory)
    const executable = path.join(directory, SELKIES_ARTIFACT.archiveName)
    const file = fs.lstatSync(executable)
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o7777) !== 0o700) return undefined
    return executable
  } catch {
    return undefined
  }
}

/** 安装官方单文件版；验证通过前不替换生效文件，也不触碰 Chrome 的清单或 Profile。 */
export async function installManagedSelkies(options: Omit<DownloadOptions, 'artifact'> & {
  readonly verify: (executable: string) => Promise<boolean>
}): Promise<void> {
  const { installPath, signal, verify } = options
  const directory = path.join(installPath, 'selkies')
  requireOwnedDirectory(path.dirname(installPath), true)
  requireOwnedDirectory(installPath, true)
  requireOwnedDirectory(directory, true)
  const staged = path.join(directory, '.download-' + crypto.randomUUID())
  try {
    await downloadVerified(staged, { ...options, artifact: SELKIES_ARTIFACT })
    signal?.throwIfAborted()
    fs.chmodSync(staged, 0o700)
    if (!await verify(staged)) throw installFailed()
    signal?.throwIfAborted()
    fs.renameSync(staged, path.join(directory, SELKIES_ARTIFACT.archiveName))
  } finally {
    fs.rmSync(staged, { force: true })
  }
}

/**
 * 流式下载、SHA-256 核验、安全解压并原子切换内置托管浏览器。
 * 失败或中止时自动清理全部暂存文件，保留已有生效版本不受影响。
 *
 * @throws {BrowserAccessError} 下载失败、摘要不符、归档损坏或目录校验失败时抛出 `BROWSER_INSTALL_FAILED`
 */
export async function installManagedBrowserArchive(
  options: InstallManagedBrowserOptions,
): Promise<InstalledManagedBrowserRecord> {
  const { installPath, artifact, onProgress, signal } = options

  requireOwnedDirectory(path.dirname(installPath), true)
  requireOwnedDirectory(installPath, true)
  const stagingDir = fs.mkdtempSync(path.join(installPath, '.staging-'))
  fs.chmodSync(stagingDir, 0o700)

  const archivePath = path.join(stagingDir, artifact.archiveName)
  const extractDir = path.join(stagingDir, 'extracted')
  const chromeRoot = path.join(installPath, 'chrome')
  const versionDir = path.join(chromeRoot, artifact.version)
  const previousBackup = path.join(stagingDir, 'previous')
  let movedPrevious = false

  try {
    const actualSha256 = await downloadVerified(archivePath, options)
    signal?.throwIfAborted()
    onProgress?.({ status: 'extracting', downloadedBytes: null, totalBytes: null, progress: null })
    if (artifact.archiveName.endsWith('.deb')) {
      await extractBrowserDeb(archivePath, extractDir, signal)
    } else {
      await extractBrowserZip(archivePath, extractDir, { signal })
    }
    signal?.throwIfAborted()
    // 提前删除压缩包释放磁盘空间。
    fs.rmSync(archivePath, { force: true })

    const stagedExecutable = path.join(extractDir, ...artifact.relativeExecutable.split('/'))
    const stagedReal = fs.realpathSync(stagedExecutable)
    const extractReal = fs.realpathSync(extractDir)
    if (stagedReal !== extractReal && !stagedReal.startsWith(extractReal + path.sep)) {
      throw installFailed()
    }
    const exeStat = fs.statSync(stagedReal)
    if (!exeStat.isFile()) throw installFailed()
    fs.accessSync(stagedReal, fs.constants.X_OK)

    requireOwnedDirectory(chromeRoot, true)
    if (fs.existsSync(versionDir)) {
      fs.renameSync(versionDir, previousBackup)
      movedPrevious = true
    }
    fs.renameSync(extractDir, versionDir)

    const record: InstalledManagedBrowserRecord = {
      version: 1,
      product: 'chrome',
      browserVersion: artifact.version,
      platform: artifact.platform,
      relativeExecutable: artifact.relativeExecutable,
      sha256: actualSha256,
      installedAt: new Date().toISOString(),
    }
    writeCurrentRecordAtomic(installPath, record)
    movedPrevious = false

    // 清理旧版本安装目录，避免升级后持续占用磁盘。
    for (const entry of fs.readdirSync(chromeRoot)) {
      if (entry === artifact.version) continue
      fs.rmSync(path.join(chromeRoot, entry), { recursive: true, force: true })
    }
    return record
  } catch (error) {
    if (movedPrevious && !fs.existsSync(versionDir) && fs.existsSync(previousBackup)) {
      try { fs.renameSync(previousBackup, versionDir) } catch { /* 尽力回滚上一版本。 */ }
    }
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    throw error instanceof BrowserAccessError ? error : installFailed()
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

/**
 * 流式下载、校验 SHA-256 并通过标准 APT 方式安装 Chrome `.deb` 到 `/opt/google/chrome`，
 * 同时自动补齐 Chrome 共享库、`bubblewrap` 与中文字体，并清理历史私有目录残留。
 */
export async function installStandardChrome(
  options: InstallStandardChromeOptions,
): Promise<StandardBrowserInstallRecord> {
  const { installPath, artifact, installer, onProgress, signal, logger, runCommand } = options
  let stagingDir: string | undefined

  try {
    requireOwnedDirectory(path.dirname(installPath), true, logger)
    requireOwnedDirectory(installPath, true, logger)
    stagingDir = fs.mkdtempSync(path.join(installPath, '.staging-'))
    fs.chmodSync(stagingDir, 0o700)
    const archivePath = path.join(stagingDir, artifact.archiveName)

    const actualSha256 = await downloadVerified(archivePath, options)
    signal?.throwIfAborted()
    onProgress?.({ status: 'installing', downloadedBytes: null, totalBytes: null, progress: null })
    await installStandardChromeDeb(installer, archivePath, { signal, logger, runCommand })
    signal?.throwIfAborted()
    const record = updateStandardRecord(installPath, {
      chrome: {
        browserVersion: artifact.version,
        sha256: actualSha256,
        installedAt: new Date().toISOString(),
      },
    })
    // 清理旧版私有目录 Chrome 残留，统一使用标准目录。
    fs.rmSync(path.join(installPath, CURRENT_RECORD_FILENAME), { force: true })
    fs.rmSync(path.join(installPath, 'chrome'), { recursive: true, force: true })
    return record
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (!(error instanceof BrowserAccessError)) {
      logger?.log('error', 'ManagedBrowser', '标准安装 Chrome 过程异常', {
        version: artifact.version,
        error,
      })
    }
    throw error instanceof BrowserAccessError ? error : installFailed()
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

/**
 * 流式下载、校验 SHA-256 与版本，并将 Selkies 原子安装到标准目录 `/usr/local/bin/selkies`，
 * 同时清理历史私有目录残留。
 */
export async function installStandardSelkies(
  options: InstallStandardSelkiesOptions,
): Promise<StandardBrowserInstallRecord> {
  const { installPath, installer, verify, onProgress, signal, logger, runCommand } = options
  let stagingDir: string | undefined

  try {
    requireOwnedDirectory(path.dirname(installPath), true, logger)
    requireOwnedDirectory(installPath, true, logger)
    stagingDir = fs.mkdtempSync(path.join(installPath, '.staging-'))
    fs.chmodSync(stagingDir, 0o700)
    const staged = path.join(stagingDir, SELKIES_ARTIFACT.archiveName)

    const actualSha256 = await downloadVerified(staged, { ...options, artifact: SELKIES_ARTIFACT })
    signal?.throwIfAborted()
    fs.chmodSync(staged, 0o700)
    if (!await verify(staged)) {
      logger?.log('error', 'ManagedBrowser', 'Selkies 下载产物版本校验失败', {
        expectedVersion: SELKIES_ARTIFACT.version,
      })
      throw installFailed()
    }
    signal?.throwIfAborted()
    onProgress?.({ status: 'installing', downloadedBytes: null, totalBytes: null, progress: null })
    await installStandardSelkiesBinary(installer, staged, { signal, logger, runCommand })
    signal?.throwIfAborted()
    const record = updateStandardRecord(installPath, {
      selkies: {
        version: SELKIES_ARTIFACT.version,
        sha256: actualSha256,
        installedAt: new Date().toISOString(),
      },
    })
    fs.rmSync(path.join(installPath, 'selkies'), { recursive: true, force: true })
    return record
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    if (!(error instanceof BrowserAccessError)) {
      logger?.log('error', 'ManagedBrowser', '标准安装 Selkies 过程异常', {
        version: SELKIES_ARTIFACT.version,
        error,
      })
    }
    throw error instanceof BrowserAccessError ? error : installFailed()
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

/**
 * 卸载由 Keiko 标准安装的 Chrome / Selkies 与所有历史私有目录残留，
 * 保留共享 Profile、系统预装程序与公共系统库/字体。
 */
export async function uninstallStandardBrowser(options: UninstallStandardBrowserOptions): Promise<void> {
  const { installPath, cachePath, logger, runCommand } = options
  const record = readStandardBrowserRecord(installPath)
  if (record?.chrome || record?.selkies) {
    const installer = options.installer ?? await probeLinuxStandardInstaller()
    if (!installer) {
      logger?.log('error', 'ManagedBrowser', '卸载托管浏览器缺少非交互标准安装器权限', {
        hasChrome: Boolean(record.chrome),
        hasSelkies: Boolean(record.selkies),
      })
      throw installFailed()
    }
    if (record.chrome) {
      await uninstallStandardChromePackage(installer, { logger, runCommand })
    }
    if (record.selkies) {
      await uninstallStandardSelkiesBinary(installer, { logger, runCommand })
      fs.rmSync(path.join(cachePath, 'selkies'), { recursive: true, force: true })
    }
  }
  uninstallManagedBrowserFiles(installPath, logger)
}

/**
 * 卸载所有私有浏览器记录与历史残留文件，不影响 `<dataRoot>/browser/profile` 中的用户登录态。
 */
export function uninstallManagedBrowserFiles(installPath: string, logger?: BrowserDiagnosticLogger): void {
  if (!fs.existsSync(installPath)) return
  requireOwnedDirectory(installPath, false, logger)
  fs.rmSync(path.join(installPath, STANDARD_RECORD_FILENAME), { force: true })
  fs.rmSync(path.join(installPath, CURRENT_RECORD_FILENAME), { force: true })
  fs.rmSync(path.join(installPath, 'chrome'), { recursive: true, force: true })
  fs.rmSync(path.join(installPath, 'selkies'), { recursive: true, force: true })
  for (const entry of fs.readdirSync(installPath)) {
    if (entry.startsWith('.staging-') || entry.startsWith('.current-') || entry.startsWith('.standard.json-')) {
      fs.rmSync(path.join(installPath, entry), { recursive: true, force: true })
    }
  }
}
