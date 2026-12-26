import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import type { KeikoServiceInstallation, KeikoSelectedDistribution, KeikoServiceInstallTransaction, KeikoServiceUninstallMarker } from '@keiko/protocol/gateway'
import { assertSelectedDistribution } from './distribution-client.js'
import { verifyServiceBundleDirectory, verifyServiceBundleLayout, currentServiceBundle } from './service-bundle.js'
import { assertUpdatePath, readUpdateJson, writeUpdateJson, isUpdateProcessAlive } from './web-update-state.js'
import { updateError } from './update-error.js'

const MARKER = 'keiko-service-install-v1'
const RECORD = 'service-installation.json'

/** 新格式完整包的用户程序位置；默认与历史 SEA 目录分离，避免无记录接管。 */
export function serviceInstallDefaults(): { installDir: string; binDir: string } {
  const installDir = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'KeikoService')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/KeikoService')
    : path.join(os.homedir(), '.local/share/keiko-service')
  return { installDir, binDir: process.platform === 'win32' ? path.join(installDir, 'bin') : path.join(os.homedir(), '.local/bin') }
}

/** 完整包目录由不可变候选推导；不信任记录中的任意可执行路径。 */
export function serviceReleaseDirectory(installDir: string, candidate: KeikoSelectedDistribution): string {
  assertSelectedDistribution(candidate)
  if (candidate.manifest.kind !== 'service') throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '服务安装只能引用完整服务包。')
  return path.join(installDir, 'releases', `${candidate.manifest.serviceVersion}-${candidate.manifest.artifacts[0]!.sha256}-${candidate.manifest.target}`)
}

/** 严格检查新安装记录与真实目录；未知标记/链接/目标拒绝使用，不回退旧格式。 */
export function readServiceInstallation(installDir: string): KeikoServiceInstallation | undefined {
  installDir = path.resolve(installDir)
  assertUpdatePath(installDir, true)
  const value = readUpdateJson(path.join(installDir, RECORD)) as KeikoServiceInstallation | undefined
  if (value === undefined) return undefined
  assertServiceInstallation(value, installDir)
  assertOwnedProgramDirectory(installDir)
  return value
}

/**
 * 校验目录归属与 POSIX 写权限边界；Windows 沿用当前用户目录 ACL。
 * @param directory 待核验目录路径
 * @param label 用于报错定位的目录角色名称
 * @param forbiddenModeBits POSIX 下禁止置位的权限掩码（程序目录为 0o022，公共命令目录为 0o002）
 * @param chmodHint 权限过宽时建议用户执行的 chmod 修饰符
 */
function assertOwnedDirectory(directory: string, label: string, forbiddenModeBits: number, chmodHint: 'go-w' | 'o-w'): void {
  const resolved = path.resolve(directory)
  assertUpdatePath(resolved, true)
  const stat = fs.lstatSync(resolved)
  if (!stat.isDirectory()) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `${label}（${resolved}）不是普通目录。`)
  }
  if (process.platform === 'win32') return
  const euid = process.geteuid?.()
  if (stat.uid !== euid) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `${label}（${resolved}）归属为 uid=${stat.uid}，必须归当前账号（uid=${euid}）所有；不要整体 sudo 安装。`)
  }
  if ((stat.mode & forbiddenModeBits) !== 0) {
    const mode = (stat.mode & 0o7777).toString(8).padStart(4, '0')
    const reason = forbiddenModeBits === 0o022 ? '不允许同组或其他账号写入' : '不允许其他账号写入（o+w）'
    const quoted = `'${resolved.replace(/'/g, "'\\''")}'`
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `${label}（${resolved}）权限为 ${mode}，${reason}；可执行 chmod ${chmodHint} ${quoted} 后重试。`)
  }
}

/** 安装根及私有协调目录必须归操作账号所有，POSIX 不允许组/其他用户写入；Windows 继续使用当前用户目录 ACL。 */
export function assertOwnedProgramDirectory(directory: string): void {
  assertOwnedDirectory(directory, '程序目录', 0o022, 'go-w')
}

/**
 * 稳定命令目录（如 ~/.local/bin）必须归操作账号所有，POSIX 禁止其他用户写入（o+w），
 * 同时兼容 Linux 用户私有组（UPG）与默认 umask 0002 生成的 0775 目录。
 */
export function assertOwnedCommandDirectory(directory: string): void {
  assertOwnedDirectory(directory, '命令目录', 0o002, 'o-w')
}

/** 安装/更新事务开始前预检命令目录：不提前创建目录，但若已存在则立即拦截链接、归属或 o+w 异常。 */
export function prepareServiceCommandDirectory(binDir: string): void {
  const resolved = path.resolve(binDir)
  assertUpdatePath(resolved, true)
  if (fs.existsSync(resolved)) assertOwnedCommandDirectory(resolved)
}

/** 只验证结构和归属，不创建目录；供恢复记录交叉核对旧/新安装身份。 */
export function assertServiceInstallation(value: KeikoServiceInstallation, installDir = value?.installDir): void {
  if (!value || value.schemaVersion !== 1 || value.managedBy !== MARKER || value.sourceType !== 'oss-distribution' ||
    typeof installDir !== 'string' || !path.isAbsolute(installDir) || value.installDir !== path.resolve(installDir) ||
    typeof value.binDir !== 'string' || !path.isAbsolute(value.binDir) || /[\u0000-\u001f\u007f]/.test(value.binDir) ||
    !Number.isFinite(Date.parse(value.installedAt)) || typeof value.runtimeVerified !== 'boolean' ||
    value.dataRoot !== undefined && (typeof value.dataRoot !== 'string' || !path.isAbsolute(value.dataRoot))) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', '新格式服务安装记录无效。')
  }
  assertSelectedDistribution(value.current)
  if (value.current.manifest.kind !== 'service' || value.current.manifest.target !== `${process.platform}-${process.arch}`) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', '服务安装的产品或目标无效。')
  }
  for (const directory of [installDir, value.binDir]) {
    if (/[\u0000-\u001f\u007f]/.test(directory) || process.platform === 'win32' && /["%]/.test(directory)) {
      throw updateError('KEIKO_DIRECT_INSTALL_INVALID', '程序或命令目录包含不可用于稳定入口的字符。')
    }
  }
  const binRelative = path.relative(path.join(installDir, 'releases'), value.binDir)
  if (binRelative === '' || !binRelative.startsWith('..') && !path.isAbsolute(binRelative)) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '命令目录不能位于不可变版本目录。')
  }
  if (value.dataRoot) {
    const relation = path.relative(value.dataRoot, installDir)
    if (!relation || !relation.startsWith('..') && !path.isAbsolute(relation)) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '程序目录不能位于业务数据根内。')
    const reverse = path.relative(installDir, value.dataRoot)
    if (!reverse || !reverse.startsWith('..') && !path.isAbsolute(reverse)) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '业务数据根不能位于程序目录内。')
  }
}

/** 当前完整包只有与新记录当前版本一致时才视为受管安装；普通 npm/手动解压不会被自动接管。 */
export function currentServiceInstallation(): KeikoServiceInstallation | undefined {
  const bundle = currentServiceBundle()
  if (!bundle || path.basename(path.dirname(bundle.root)) !== 'releases') return undefined
  const installDir = path.dirname(path.dirname(bundle.root))
  const record = readServiceInstallation(installDir)
  const transaction = readUpdateJson(path.join(installDir, 'service-operation.json')) as KeikoServiceInstallTransaction | undefined
  if (transaction && transaction.stage !== 'succeeded') {
    assertServiceInstallation(transaction.next, installDir)
    if (fs.realpathSync(serviceReleaseDirectory(installDir, transaction.next.current)) === fs.realpathSync(bundle.root)) {
      // 命令已切换但记录尚未提交时，仍提供原安装信息以恢复事务；不能误报为普通解压安装。
      return record ?? transaction.next
    }
  }
  if (!record) return undefined
  if (fs.realpathSync(serviceReleaseDirectory(installDir, record.current)) !== fs.realpathSync(bundle.root)) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前程序不是该安装的活动版本，请使用稳定 keiko 命令入口。')
  }
  return record
}

/** 只有空目录可首次登记；历史 SEA、npm 或其他安装痕迹须由用户先手动解除。 */
export function prepareServiceInstallDirectory(installDir: string): void {
  assertUpdatePath(installDir, true)
  if (fs.existsSync(installDir)) {
    assertServiceNotUninstalling(installDir)
    assertOwnedProgramDirectory(installDir)
    const ownership = path.join(installDir, '.keiko-service-install-v1')
    const owned = fs.existsSync(ownership) && fs.lstatSync(ownership).isDirectory() && fs.readdirSync(ownership).length === 0
    if (fs.readdirSync(installDir).length && !readServiceInstallation(installDir) &&
      !(owned && fs.existsSync(path.join(installDir, 'service-operation.json')))) {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '程序目录不是空目录或可确认的新格式服务安装；请先处理旧安装。')
    }
  } else fs.mkdirSync(installDir, { recursive: true, mode: 0o700 })
  assertOwnedProgramDirectory(installDir)
}

/**
 * 核对完成后提交不可变版本目录；同摘要只能复用相同包内清单，不覆盖运行中的字节。
 * move=true 时优先同盘原子 renameSync 避免全量复制 12,000+ 文件，跨卷（EXDEV）自动回退复制路径。
 */
export function commitServiceRelease(source: string, record: KeikoServiceInstallation, options: { move?: boolean } = {}): string {
  assertServiceInstallation(record)
  const candidate = verifyServiceBundleDirectory(source, record.current.manifest)
  const destination = serviceReleaseDirectory(record.installDir, record.current)
  assertUpdatePath(destination, true)
  if (fs.existsSync(destination)) {
    const previous = verifyServiceBundleDirectory(destination, record.current.manifest)
    if (JSON.stringify(previous) !== JSON.stringify(candidate)) throw updateError('KEIKO_UPDATE_INVALID_ARTIFACT', '相同完整包身份已有不同的包内描述。')
  } else {
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    if (options.move) {
      try {
        fs.renameSync(source, destination)
        return destination
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      }
    }
    // 安装交接可能正由 source 内的 Node 执行或跨文件系统；保留原目录，完整复制核验后再原子提交。
    const temporary = path.join(path.dirname(destination), `.release-${crypto.randomUUID()}`)
    try {
      fs.cpSync(source, temporary, { recursive: true, preserveTimestamps: true })
      verifyServiceBundleLayout(temporary, verifyServiceBundleDirectory(temporary, record.current.manifest))
      fs.renameSync(temporary, destination)
    } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
  }
  return destination
}

/** 稳定 CLI 使用明确 Node/JS 入口；POSIX 只写私有模板，Windows 不把未知目录内容解释为命令。 */
export function serviceCommandText(record: KeikoServiceInstallation): string {
  assertServiceInstallation(record)
  const root = serviceReleaseDirectory(record.installDir, record.current)
  const node = path.join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node')
  const cli = path.join(root, 'app/dist/cli.js')
  if (process.platform === 'win32') return `@echo off\r\nsetlocal DisableDelayedExpansion\r\nrem ${MARKER}\r\n(\r\n"${node}" "${cli}" %*\r\nexit /b\r\n)\r\n`
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`
  return `#!/bin/sh\n# ${MARKER}\nexec ${quote(node)} ${quote(cli)} "$@"\n`
}

/** 固定命令名只来自平台约定，不允许安装记录指定任意待覆盖文件。 */
export function serviceCommandPath(record: KeikoServiceInstallation): string {
  return path.join(record.binDir, process.platform === 'win32' ? 'keiko.cmd' : 'keiko')
}

/** 原子切换单个命令入口，调用方先保存事务意图；只覆盖与旧记录完全一致的普通模板。 */
export function switchServiceCommand(next: KeikoServiceInstallation, previous?: KeikoServiceInstallation): void {
  const file = serviceCommandPath(next)
  assertUpdatePath(file)
  if (previous && previous.binDir !== next.binDir) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '已有安装的命令目录不能在更新期间改变。')
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8')
    if (text !== serviceCommandText(next) && (!previous || text !== serviceCommandText(previous))) {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '命令入口属于其他安装或已被修改，拒绝覆盖。')
    }
  } else if (previous) throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', '已有稳定命令入口缺失，拒绝在更新期间默默重建。')
  fs.mkdirSync(next.binDir, { recursive: true, mode: 0o700 })
  assertOwnedCommandDirectory(next.binDir)
  const temporary = path.join(next.binDir, `.keiko-${crypto.randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temporary, serviceCommandText(next), { mode: 0o755, flag: 'wx' })
    fs.chmodSync(temporary, 0o755)
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** 程序记录最后提交；它与命令入口/服务定义由恢复事务协调，不宣称跨文件原子。 */
export function saveServiceInstallation(record: KeikoServiceInstallation): void {
  assertServiceInstallation(record)
  writeUpdateJson(path.join(record.installDir, RECORD), record)
}

/** 用户显式注册/注销服务后同步程序归属；安装事务中的子命令由协调器最终提交，不能提前改写记录。 */
export function rememberServiceRegistration(dataRoot: string | undefined, runtimeVerified: boolean): void {
  const record = currentServiceInstallation()
  if (!record || currentBundleTransaction() || serviceUninstallMarker(record.installDir)) return
  saveServiceInstallation({ ...record, dataRoot, runtimeVerified })
}

/**
 * 服务启动恢复门禁：仅允许活协调器处于启动阶段的候选，或未运行候选前的原版本恢复。
 * 协调器失联后普通开机启动保持阻塞，由用户重新执行固定候选更新恢复，不能删锁绕过。
 */
export function assertServiceStartupAllowed(): void {
  const bundle = currentServiceBundle()
  if (bundle && path.basename(path.dirname(bundle.root)) === 'releases') assertServiceNotUninstalling(path.dirname(path.dirname(bundle.root)))
  const state = currentBundleTransaction()
  if (!state) return
  const { root, transaction } = state
  if (!transaction.coordinator || !isUpdateProcessAlive(transaction.coordinator)) {
    throw updateError('KEIKO_UPDATE_BUSY', '服务安装/更新尚未完成；请先使用稳定 CLI 重新执行 keiko update 恢复同一候选。')
  }
  const candidate = serviceReleaseDirectory(transaction.installDir, transaction.candidate)
  const isCandidate = path.resolve(root) === candidate
  const restoring = !transaction.candidateMayHaveOpenedData && transaction.previous &&
    path.resolve(root) === serviceReleaseDirectory(transaction.installDir, transaction.previous.current)
  if (!(isCandidate && ['starting', 'committing'].includes(transaction.stage) && transaction.candidateMayHaveOpenedData || restoring)) {
    throw updateError('KEIKO_UPDATE_BUSY', '当前服务不处于安装协调器允许的启动阶段。')
  }
}

/** 卸载一旦受理就阻止新安装、更新和启动；不能通过重新运行旧版本绕过程序清理门禁。 */
export function assertServiceNotUninstalling(installDir: string): void {
  const marker = serviceUninstallMarker(installDir)
  if (marker) throw updateError('KEIKO_UPDATE_BUSY', `完整卸载尚未结束；请检查 ${path.join(marker.directory, 'operation.json')} 并恢复原卸载。`)
}

/** 只接受私有外部协调目录的固定格式引用；不接受程序根内或不明身份的恢复记录。 */
export function serviceUninstallMarker(installDir: string): KeikoServiceUninstallMarker | undefined {
  const marker = readUpdateJson(path.join(installDir, 'service-uninstall.json')) as KeikoServiceUninstallMarker | undefined
  if (marker === undefined) return undefined
  if (!marker || marker.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(marker.id) || typeof marker.directory !== 'string' ||
      !path.isAbsolute(marker.directory) || path.basename(marker.directory) !== marker.id ||
      isInside(installDir, marker.directory) || isInside(marker.directory, installDir)) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '完整卸载恢复引用无效，保留程序等待核对。')
  }
  assertOwnedProgramDirectory(marker.directory)
  return marker
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

/**
 * 每个 Gateway 实例只定位一次已核验的服务包，不在每次写入时解析整份文件清单。
 * 更新协调器可随时改变事务和卸载标记，必须逐次读取；读取或校验失败仍向上抛出。
 */
export function createServiceInstallationMaintenanceCheck(): () => boolean {
  const root = currentServiceBundle()?.root
  if (!root || path.basename(path.dirname(root)) !== 'releases') return () => false
  const releaseDir = path.resolve(root)
  const installDir = path.dirname(path.dirname(root))
  return () => {
    if (serviceUninstallMarker(installDir)) return true
    const transaction = readPendingServiceTransaction(installDir)
    return Boolean(transaction && releaseDir === serviceReleaseDirectory(installDir, transaction.candidate))
  }
}

function currentBundleTransaction(): { root: string; transaction: KeikoServiceInstallTransaction } | undefined {
  const bundle = currentServiceBundle()
  if (!bundle || path.basename(path.dirname(bundle.root)) !== 'releases') return undefined
  const transaction = readPendingServiceTransaction(path.dirname(path.dirname(bundle.root)))
  return transaction && { root: bundle.root, transaction }
}

/** 重启不能接管仍待提交或恢复的安装、更新和卸载事务。 */
export function hasPendingServiceMaintenance(installDir: string): boolean {
  return Boolean(serviceUninstallMarker(installDir) || readPendingServiceTransaction(installDir))
}

/** 启动恢复和运行期准入共用同一套未提交事务归属校验。 */
function readPendingServiceTransaction(installDir: string): KeikoServiceInstallTransaction | undefined {
  const transaction = readUpdateJson(path.join(installDir, 'service-operation.json')) as KeikoServiceInstallTransaction | undefined
  if (!transaction || transaction.stage === 'succeeded') return undefined
  if (transaction.schemaVersion !== 1 || transaction.installDir !== installDir) throw updateError('KEIKO_UPDATE_STATE_INVALID', '安装恢复记录归属无效。')
  assertServiceInstallation(transaction.next, installDir)
  assertSelectedDistribution(transaction.candidate)
  return transaction
}
