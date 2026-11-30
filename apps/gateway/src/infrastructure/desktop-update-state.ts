import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { KeikoDesktopBundleManifest, KeikoDesktopInstallation, KeikoDesktopUpdateTransaction } from '@keiko/protocol/gateway'
import { isKeikoDesktopOwner, isKeikoDistributionVersion } from '@keiko/protocol/gateway'
import { assertSelectedDistribution } from './distribution-client.js'
import { currentDesktopBundle } from './desktop-bundle.js'
import { currentServiceBundle, verifyServiceBundleDirectory } from './service-bundle.js'
import { GatewayRuntimeMetadataStore } from './gateway-runtime/index.js'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { assertOwnedProgramDirectory } from './service-installation.js'
import { executeResourceCommand } from './resource-command.js'
import { WebUpdateTask } from './web-update-task.js'
import { updateError } from './update-error.js'
import { directRegistry, normalizeDirectChannel } from './registry-download.js'

/** 私有宿主状态位置与 desktop.json 共用；不受业务服务来源覆盖。 */
export function desktopStateDirectory(): string {
  return process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/Keiko')
    : path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData/Roaming'), 'Keiko')
}

/** 当前完整应用的固定位置；Windows 将安装根与不可变应用版本目录区分。 */
export function currentDesktopApplication(): { applicationRoot: string; currentApplication: string } {
  const service = currentServiceBundle()
  const bundle = currentDesktopBundle()
  if (!service || !bundle) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前不是完整桌面应用。')
  const currentApplication = fs.realpathSync(path.resolve(service.root, process.platform === 'darwin' ? '../../..' : '../..'))
  if (process.platform === 'darwin') {
    if (!currentApplication.endsWith('.app')) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '应用必须复制到可写本地目录，不能从未安装的资源目录更新。')
    return { applicationRoot: currentApplication, currentApplication }
  }
  if (path.basename(path.dirname(currentApplication)) !== 'releases' || path.basename(currentApplication) !== bundle.appVersion) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '应用不在可确认归属的安装版本目录。')
  }
  return { applicationRoot: path.dirname(path.dirname(currentApplication)), currentApplication }
}

/** 页面只从当前进程与真实系统登记取得归属；不允许页面指定 APP/安装器目标位置。 */
export async function captureDesktopInstallation(dataRoot: string): Promise<KeikoDesktopInstallation> {
  const bundle = currentDesktopBundle()
  const service = currentServiceBundle()
  const runtime = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime')).read()
  const gateway = updateProcessIdentity(process.pid)
  if (!bundle || !service || !runtime || runtime.pid !== process.pid || runtime.runtimeMode !== 'desktop' ||
      !isKeikoDesktopOwner(runtime.desktopOwner) || runtime.desktopOwner.appVersion !== bundle.appVersion || !gateway ||
      !isUpdateProcessAlive(runtime.desktopOwner.host) || !isUpdateProcessAlive(runtime.desktopOwner.guardian)) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '只能由实际托管本实例的桌面应用整体更新。')
  }
  const location = currentDesktopApplication()
  assertUpdatePath(location.applicationRoot, true)
  fs.accessSync(process.platform === 'darwin' ? path.dirname(location.applicationRoot) : location.applicationRoot, fs.constants.W_OK)
  if (inside(location.applicationRoot, dataRoot) || inside(dataRoot, location.applicationRoot)) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '桌面程序目录必须与业务数据根分离。')
  }
  verifyServiceBundleDirectory(service.root)
  if (process.platform === 'win32') await assertWindowsDesktopRegistration(location.applicationRoot, bundle.appVersion)
  const installation: KeikoDesktopInstallation = { version: 1, ...location, applicationSha256: desktopApplicationSha256(location.currentApplication, 'metadata-v1'), applicationFingerprint: 'metadata-v1',
    dataRoot, bundle, owner: runtime.desktopOwner, gateway }
  assertDesktopInstallation(installation)
  return installation
}

/** 反序列化的安装快照在创建协调目录前验证；位置、版本、来源和进程身份都须来自同一完整桌面安装。 */
export function assertDesktopInstallation(value: KeikoDesktopInstallation): void {
  if (!value || value.version !== 1 || ![value.applicationRoot, value.currentApplication, value.dataRoot].every((item) =>
    typeof item === 'string' && path.isAbsolute(item) && path.resolve(item) === item && !/[\u0000-\u001f\u007f]/.test(item)) ||
    typeof value.applicationSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.applicationSha256) ||
    (value.applicationFingerprint !== undefined && value.applicationFingerprint !== 'metadata-v1') ||
    !isKeikoDesktopOwner(value.owner) || !validProcess(value.gateway) || value.bundle?.schemaVersion !== 1 ||
    value.bundle.kind !== 'desktop' || !isKeikoDistributionVersion(value.bundle.appVersion) || !isKeikoDistributionVersion(value.bundle.serviceVersion) ||
    value.bundle.target !== `${process.platform}-${process.arch}` || !/^[a-f0-9]{64}$/.test(value.bundle.hostSourceSha256) ||
    value.bundle.serviceDirectory !== 'service' || value.bundle.controlProtocol?.minimum !== 1 || value.bundle.controlProtocol.maximum !== 1 ||
    value.owner.appVersion !== value.bundle.appVersion || value.bundle.source !== directRegistry(value.bundle.source) ||
    value.bundle.channel !== normalizeDirectChannel(value.bundle.channel) ||
    process.platform === 'darwin' && (!value.applicationRoot.endsWith('.app') || value.currentApplication !== value.applicationRoot) ||
    process.platform === 'win32' && value.currentApplication !== path.join(value.applicationRoot, 'releases', value.bundle.appVersion) ||
    inside(value.applicationRoot, value.dataRoot) || inside(value.dataRoot, value.applicationRoot)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面安装快照格式、路径或版本归属无效。')
  }
}

/**
 * 原应用身份指纹：仅哈希应用清单、服务清单、平台描述及宿主原生二进制的内容与权限，
 * 避免对 12,000+ 随附文件反复全树重算 SHA-256；链接或特殊资源仍明确拒绝。
 */
export function desktopApplicationSha256(application: string, algorithm: KeikoDesktopInstallation['applicationFingerprint']): string {
  assertUpdatePath(application, true)
  const digest = crypto.createHash('sha256')
  const fileDigest = (relative: string) => {
    const file = path.join(application, relative)
    assertUpdatePath(file)
    const stat = fs.lstatSync(file)
    digest.update(JSON.stringify({ path: relative, size: stat.size, mode: process.platform === 'win32' ? undefined : stat.mode & 0o777,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }) + '\n')
  }
  if (!algorithm) {
    // 已在旧协调器落盘的事务仍按原顺序和原字段计算，恢复后不改写其证据。
    const visit = (directory: string) => {
      for (const name of fs.readdirSync(path.join(application, directory)).sort()) {
        const relative = directory ? `${directory}/${name}` : name
        if (fs.lstatSync(path.join(application, relative)).isDirectory()) visit(relative)
        else fileDigest(relative)
      }
    }
    visit('')
    return digest.digest('hex')
  }
  const entries = process.platform === 'darwin'
    ? ['Contents/Info.plist', 'Contents/MacOS/Keiko', 'Contents/Resources/keiko-desktop.json', 'Contents/Resources/service/keiko-service.json']
    : ['Keiko.exe', 'resources/keiko-desktop.json', 'resources/keiko-desktop-files.json', 'resources/service/keiko-service.json']
  for (const relative of entries) fileDigest(relative)
  return digest.digest('hex')
}

/** Inno 只允许原账号、原安装根及指定版本升级；恢复可接受原/候选版本，但两注册表视图仍须一致。 */
export async function assertWindowsDesktopRegistration(root: string, version: string | readonly string[]): Promise<void> {
  const ps = (value: string) => "'" + value.replace(/'/g, "''") + "'"
  const versions = typeof version === 'string' ? [version] : version
  if (!versions.length || versions.some((item) => !isKeikoDistributionVersion(item))) throw updateError('KEIKO_UPDATE_STATE_INVALID', 'Windows 应用登记版本无效。')
  const { stdout } = await executeResourceCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $items=@(); foreach($v in @([Microsoft.Win32.RegistryView]::Registry64,[Microsoft.Win32.RegistryView]::Registry32)){" +
    '$base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,$v); ' +
    "$k=$base.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{FDF37536-70E8-4E8F-97A8-987CC3C88AA0}_is1'); " +
    "if($k){$items+=@{root=[string]$k.GetValue('InstallLocation'); version=[string]$k.GetValue('DisplayVersion')}; $k.Dispose()}; $base.Dispose()}; " +
    'foreach($i in $items){if([IO.Path]::GetFullPath($i.root).TrimEnd([char]92) -ine ' + ps(root.replace(/\\$/, '')) +
    ' -or @(' + versions.map(ps).join(',') + ") -cnotcontains $i.version){throw 'Desktop registration mismatch'}}; " +
    "if($items.Count -eq 0){throw 'Desktop registration missing'}; " +
    "if(@($items | ForEach-Object {$_.version} | Select-Object -Unique).Count -ne 1){throw 'Desktop registry views conflict'}; 'ok'"], { timeout: 30_000 })
  if (stdout.trim() !== 'ok') throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', 'Windows 应用安装登记无法确认。')
}

/** 应用级互斥位置按真实安装根固定；不同数据根运行的同一 APP 不能并发替换。 */
export function desktopInstallationStateRoot(applicationRoot: string): string {
  const key = crypto.createHash('sha256').update(process.platform === 'win32' ? applicationRoot.toLowerCase() : applicationRoot).digest('hex')
  return path.join(desktopStateDirectory(), 'desktop-installations', key)
}

/** 严格读取可恢复事务，不将损坏记录当成没有更新；所有可执行/替换位置由固定关系推导。 */
export function readDesktopUpdateTransaction(file: string): KeikoDesktopUpdateTransaction | undefined {
  const transaction = readUpdateJson(file) as KeikoDesktopUpdateTransaction | undefined
  if (transaction === undefined) return undefined
  if (!transaction || typeof transaction !== 'object') throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面更新事务不是有效对象。')
  const value = transaction.installation
  assertDesktopInstallation(value)
  if (transaction.version !== 1 || !/^[a-f0-9-]{36}$/.test(transaction.id) || !validProcess(transaction.coordinator) ||
      transaction.directory !== new WebUpdateTask(value.dataRoot, transaction.id).directory ||
      path.resolve(file) !== path.join(desktopInstallationStateRoot(value.applicationRoot), 'operation.json') ||
      !Number.isFinite(Date.parse(transaction.startedAt)) || typeof transaction.candidateMayHaveOpenedData !== 'boolean' || typeof transaction.launchRequested !== 'boolean' ||
      !['preparing', 'prepared', 'waiting_exit', 'switching', 'starting', 'committing', 'succeeded'].includes(transaction.stage)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面更新事务格式或归属无效。')
  }
  assertSelectedDistribution(transaction.candidate)
  if (transaction.candidate.manifest.kind !== 'desktop' || transaction.candidate.manifest.target !== value.bundle.target ||
      transaction.candidate.source !== value.bundle.source ||
      transaction.candidateDirectory !== undefined && (path.dirname(transaction.candidateDirectory) !== transaction.directory || !path.basename(transaction.candidateDirectory).startsWith('.desktop-candidate-'))) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面恢复候选或临时目录无效。')
  }
  const expected = desktopReplacementPaths(transaction)
  if (transaction.stagedApplication !== undefined && transaction.stagedApplication !== expected.stagedApplication ||
      transaction.previousApplication !== undefined && transaction.previousApplication !== expected.previousApplication) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面替换或原程序位置无效。')
  }
  assertOwnedProgramDirectory(transaction.directory)
  return transaction
}

/** 替换位置固定在原 APP 同卷或原 Windows releases 根，不从页面/清单接受本机路径。 */
export function desktopReplacementPaths(transaction: KeikoDesktopUpdateTransaction): { stagedApplication: string; previousApplication: string; candidateApplication: string } {
  const root = transaction.installation.applicationRoot
  return process.platform === 'darwin' ? {
    stagedApplication: path.join(path.dirname(root), `.keiko-${transaction.id}-candidate.app`),
    previousApplication: path.join(path.dirname(root), `.keiko-${transaction.id}-previous.app`), candidateApplication: root,
  } : { stagedApplication: path.join(root, 'releases', transaction.candidate.manifest.appVersion!),
    previousApplication: transaction.installation.currentApplication, candidateApplication: path.join(root, 'releases', transaction.candidate.manifest.appVersion!) }
}

/** 私有应用记录与数据根索引由同一事务协调；索引只用于重开应用时定位，不允许任意外部路径。 */
export function saveDesktopUpdateTransaction(transaction: KeikoDesktopUpdateTransaction): void {
  const file = path.join(desktopInstallationStateRoot(transaction.installation.applicationRoot), 'operation.json')
  writeUpdateJson(file, transaction)
  writeUpdateJson(path.join(transaction.installation.dataRoot, 'runtime/desktop-update.json'), { version: 1, transactionFile: file, id: transaction.id })
}

/** 从当前数据根固定索引找回事务；损坏、换安装或数据根不一致时保持阻塞。 */
export function desktopUpdateTransaction(dataRoot: string): KeikoDesktopUpdateTransaction | undefined {
  const pointer = readUpdateJson(path.join(dataRoot, 'runtime/desktop-update.json')) as { version?: number; transactionFile?: string; id?: string } | undefined
  if (!pointer) return undefined
  const base = path.join(desktopStateDirectory(), 'desktop-installations')
  if (pointer.version !== 1 || typeof pointer.transactionFile !== 'string' || path.dirname(path.dirname(pointer.transactionFile)) !== base ||
      !/^[a-f0-9]{64}$/.test(path.basename(path.dirname(pointer.transactionFile))) || path.basename(pointer.transactionFile) !== 'operation.json') {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面更新索引无效。')
  }
  const transaction = readDesktopUpdateTransaction(pointer.transactionFile)
  if (!transaction || transaction.id !== pointer.id || transaction.installation.dataRoot !== dataRoot) throw updateError('KEIKO_UPDATE_STATE_INVALID', '桌面更新索引与事务不一致。')
  return transaction
}

/** 开库前恢复门禁：只允许活协调器明确启动的固定候选；未知/失联事务通过独立恢复入口处理。 */
export function assertDesktopUpdateStartupAllowed(dataRoot: string, bundle: KeikoDesktopBundleManifest): void {
  const current = currentDesktopApplication()
  if (inside(current.applicationRoot, dataRoot) || inside(dataRoot, current.applicationRoot)) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '桌面程序与业务数据目录必须分离。')
  }
  const own = readDesktopUpdateTransaction(path.join(desktopInstallationStateRoot(current.applicationRoot), 'operation.json'))
  const indexed = desktopUpdateTransaction(dataRoot)
  if (own && own.stage !== 'succeeded' && (own.installation.dataRoot !== dataRoot || indexed && indexed.id !== own.id)) {
    throw updateError('KEIKO_UPDATE_BUSY', '此应用安装另有未完成更新，不能通过切换数据根绕过恢复门禁。')
  }
  const transaction = own?.stage !== 'succeeded' && own ? own : indexed
  if (!transaction || transaction.stage === 'succeeded') return
  const expected = desktopReplacementPaths(transaction).candidateApplication
  if (!transaction.candidateMayHaveOpenedData || !['starting', 'committing'].includes(transaction.stage) ||
      current.currentApplication !== expected || bundle.appVersion !== transaction.candidate.manifest.appVersion ||
      !isUpdateProcessAlive(transaction.coordinator)) {
    throw updateError('KEIKO_UPDATE_BUSY', `桌面更新尚未提交；请先恢复固定操作 ${transaction.id}。诊断及恢复入口：${transaction.directory}`)
  }
}

/** 新实例就绪至更新结果提交期间继续关闭普通业务写入。 */
export function desktopUpdateMaintenanceActive(dataRoot: string): boolean {
  const transaction = desktopUpdateTransaction(dataRoot)
  return Boolean(transaction && transaction.stage !== 'succeeded')
}

function validProcess(value: KeikoDesktopInstallation['gateway'] | undefined): boolean {
  return Boolean(value && Number.isSafeInteger(value.pid) && value.pid > 0 && /^[a-f0-9]{64}$/.test(value.fingerprint))
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
