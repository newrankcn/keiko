import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { KeikoDirectInstallation } from '@keiko/protocol/gateway'
import { acquireUpdateLock, updateError } from './update-support.js'
import { directRegistry, normalizeDirectChannel } from './registry-download.js'
import { compareVersions } from './semver.js'
import { readNativeArtifact } from './service-manager/native-artifact.js'

const MARKER = 'keiko-direct-install-v1'
const RECORD = 'installation.json'
const JOURNAL = 'installation-pending.json'
// 空目录标记通过 mkdir 原子创建；首次复制中断后仍能确认安装归属。
const OWNERSHIP = '.keiko-direct-install-v1'
const HEX = /^[a-f0-9]{64}$/

/** 安装目录按平台选择用户目录；命令与业务数据的生命周期彼此独立。 */
export function directInstallDefaults(): { installDir: string; binDir: string } {
  const installDir = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/keiko')
    : process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'Keiko')
      : path.join(os.homedir(), '.local/share/keiko')
  return { installDir, binDir: process.platform === 'win32' ? path.join(installDir, 'bin') : path.join(os.homedir(), '.local/bin') }
}

/** 产物根目录只由受校验记录推导，禁止使用记录中任意的可执行文件路径。 */
export function directArtifactRoot(record: KeikoDirectInstallation): string {
  return path.join(record.installDir, 'releases', `${record.current.version}-${record.current.digest}`)
}

/** 固定命令入口位于可变的 bin 目录，不写入不可变版本产物。 */
export function directCommandPath(record: Pick<KeikoDirectInstallation, 'binDir'>): string {
  return path.join(record.binDir, process.platform === 'win32' ? 'keiko.cmd' : 'keiko')
}

/** 从安装记录确认归属；源码、npm 缓存和固定服务副本不能冒充直接安装。 */
export function resolveDirectInstallation(artifactRoot: string | undefined): KeikoDirectInstallation | undefined {
  if (!artifactRoot || path.basename(path.dirname(artifactRoot)) !== 'releases') return undefined
  const installDir = path.dirname(path.dirname(artifactRoot))
  const record = readDirectInstallation(installDir)
  if (!record) return undefined
  if (path.resolve(artifactRoot) !== directArtifactRoot(record) && !fs.existsSync(path.join(installDir, JOURNAL))) {
    throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', 'This executable is not the current direct installation; use its managed keiko command')
  }
  return record
}

/** 读取并校验目录、平台及版本归属；不存在返回 undefined，损坏或外部接管明确拒绝。 */
export function readDirectInstallation(installDir: string): KeikoDirectInstallation | undefined {
  const file = path.join(installDir, RECORD)
  try {
    assertRealPath(file, 'file')
    return validateRecord(JSON.parse(fs.readFileSync(file, 'utf8')), path.resolve(installDir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if ((error as { code?: string }).code?.startsWith('KEIKO_')) throw error
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Direct installation record is invalid')
  }
}

function validateRecord(value: unknown, installDir: string): KeikoDirectInstallation {
  const record = value as KeikoDirectInstallation | undefined
  if (!record || record.schemaVersion !== 1 || record.managedBy !== MARKER ||
    record.installDir !== installDir || typeof record.binDir !== 'string' || !path.isAbsolute(record.binDir) ||
    record.platform !== process.platform || record.arch !== process.arch ||
    !record.current || typeof record.current.version !== 'string' || typeof record.current.digest !== 'string' || !HEX.test(record.current.digest) ||
    typeof record.channel !== 'string' || typeof record.registry !== 'string') {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Direct installation ownership or target is invalid')
  }
  assertInstallPath(record.installDir)
  assertInstallPath(record.binDir)
  assertMutableBin(record.installDir, record.binDir)
  compareVersions(record.current.version, record.current.version)
  if (record.current.version.includes('+') || normalizeDirectChannel(record.channel) !== record.channel || directRegistry(record.registry) !== record.registry) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Direct installation version or preferences are invalid')
  }
  return record
}

/** 不覆盖非托管目录；mkdir 排他锁同时覆盖脚本安装与 keiko update。 */
export function lockDirectInstallation(installDir: string): () => void {
  installDir = path.resolve(installDir)
  assertInstallPath(installDir)
  assertRealPath(installDir, 'directory', true)
  if (process.platform !== 'win32' && fs.existsSync(installDir) && fs.statSync(installDir).uid !== process.geteuid?.()) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Run installation/update as its directory owner without sudo; Keiko requests system service privileges automatically')
  }
  fs.mkdirSync(installDir, { recursive: true, mode: 0o700 })
  const release = acquireUpdateLock(installDir)
  try {
    const marker = path.join(installDir, OWNERSHIP)
    assertRealPath(marker, 'directory', true)
    const owned = fs.existsSync(marker) && fs.readdirSync(marker).length === 0
    if (!owned && !readDirectInstallation(installDir) && !fs.existsSync(path.join(installDir, JOURNAL)) &&
      fs.readdirSync(installDir).some((name) => name !== '.keiko-update.lock')) {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Install directory is not an empty or managed Keiko directory')
    }
    if (fs.existsSync(marker) && !owned) throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation ownership marker is invalid')
    recoverDirectInstallation(installDir)
    if (!owned) fs.mkdirSync(marker, { mode: 0o700 })
  }
  catch (error) {
    try { release() } catch { /* 不掩盖安装归属或恢复错误；残留锁由用户确认进程退出后处理。 */ }
    throw error
  }
  return release
}

/** 命令模板只引用完整产物；Windows 预读整个调用块，避免更新自身后按旧文件位置继续读取。 */
function commandText(record: KeikoDirectInstallation): string {
  const executable = path.join(directArtifactRoot(record), record.platform === 'darwin'
    ? 'keiko.app/Contents/MacOS/keiko' : record.platform === 'win32' ? 'keiko.exe' : 'keiko')
  if (record.platform === 'win32') {
    return `@echo off\r\nchcp 65001 >nul\r\nsetlocal DisableDelayedExpansion\r\nrem ${MARKER}\r\n(\r\n  "${executable.replace(/%/g, '%%')}" %*\r\n  exit /b\r\n)\r\n`
  }
  return `#!/bin/sh\n# ${MARKER}\nexec ${shellQuote(executable)} "$@"\n`
}

function shellQuote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'` }

function sameCommand(file: string, record: KeikoDirectInstallation): boolean {
  try {
    assertRealPath(file, 'file')
    return fs.readFileSync(file, 'utf8') === commandText(record)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** 安装与更新只认自有命令模板；PATH 中其他安装保持原状，由用户先解决冲突。 */
export function assertDirectCommandAvailable(binDir: string, previous?: KeikoDirectInstallation): void {
  binDir = path.resolve(binDir)
  assertInstallPath(binDir)
  assertRealPath(binDir, 'directory', true)
  if (previous && previous.binDir !== binDir) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Changing the command directory of an existing installation is unsupported')
  }
  const entry = directCommandPath({ binDir })
  if (fs.existsSync(entry) && (!previous || !sameCommand(entry, previous))) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `Command is not owned by this installation: ${entry}`)
  }
  const names = process.platform === 'win32' ? ['keiko.exe', 'keiko.cmd', 'keiko.bat', 'keiko.ps1', 'keiko'] : ['keiko']
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.resolve(directory, name)
      if (samePath(entry, candidate) && previous && sameCommand(entry, previous)) continue
      // Linux 全局入口只链接到本安装的固定命令，升级后仍引用同一归属。
      if (previous && sameCommand(entry, previous) && isCommandLink(candidate, entry)) continue
      try {
        const stat = fs.statSync(candidate)
        if (!stat.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue
        throw error
      }
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `Another keiko command exists; remove it or resolve PATH first: ${candidate}`)
    }
  }
}

/** 为 Linux 安装创建现有 PATH 中的固定入口；只接受本安装的链接，不覆盖其他命令。 */
export function linkDirectCommand(record: KeikoDirectInstallation): string {
  if (process.platform !== 'linux' || process.geteuid?.() !== 0) {
    throw updateError('GATEWAY_SERVICE_PERMISSION_REQUIRED', 'Linux command entry installation requires administrator privileges')
  }
  const current = readDirectInstallation(record.installDir)
  const entry = directCommandPath(record)
  if (!current || JSON.stringify(current) !== JSON.stringify(record) || !sameCommand(entry, record)) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Managed command changed before linking')
  }
  const caller = process.env.SUDO_UID
  if (caller && caller !== '0' && Number(caller) !== fs.statSync(record.installDir).uid) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Command entry must belong to the requesting account')
  }
  const directory = '/usr/local/bin'
  const command = path.join(directory, 'keiko')
  fs.mkdirSync(directory, { recursive: true, mode: 0o755 })
  if (samePath(command, entry) || isCommandLink(command, entry)) return command
  try { fs.symlinkSync(entry, command) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' && isCommandLink(command, entry)) return command
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', `Another command exists at ${command}; it was not replaced`)
    }
    throw error
  }
  return command
}

function isCommandLink(file: string, entry: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink() && samePath(path.resolve(path.dirname(file), fs.readlinkSync(file)), entry) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return false
    throw error
  }
}

/** 在未运行的副本上校验并原子发布版本目录；源 exe 可以继续运行，不替换任何旧文件。 */
export function stageDirectArtifact(installDir: string, source: string): string {
  const manifest = readNativeArtifact(source)
  const releases = path.join(installDir, 'releases')
  assertRealPath(releases, 'directory', true)
  fs.mkdirSync(releases, { mode: 0o700, recursive: true })
  const destination = path.join(releases, `${manifest.version}-${manifest.digest}`)
  if (fs.existsSync(destination)) {
    if (readNativeArtifact(destination).digest !== manifest.digest) throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Existing release has a different digest')
    return destination
  }
  const temporary = path.join(releases, `.prepare-${crypto.randomUUID()}`)
  try {
    fs.cpSync(source, temporary, { recursive: true, force: false, errorOnExist: true })
    readNativeArtifact(temporary)
    fs.renameSync(temporary, destination)
    return destination
  } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
}

/** 发布 CLI 入口与归属记录；日志写入在前，失败时恢复原入口，版本文件始终保留。 */
export function publishDirectInstallation(next: KeikoDirectInstallation, previous?: KeikoDirectInstallation): void {
  validateRecord(next, next.installDir)
  assertDirectCommandAvailable(next.binDir, previous)
  const manifest = readNativeArtifact(directArtifactRoot(next))
  if (manifest.version !== next.current.version || manifest.digest !== next.current.digest) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Release does not match the direct installation record')
  }
  fs.mkdirSync(next.binDir, { recursive: true, mode: 0o755 })
  const journal = path.join(next.installDir, JOURNAL)
  atomicWrite(journal, `${JSON.stringify({ previous: previous ?? null, next })}\n`, 0o600)
  try {
    atomicWrite(directCommandPath(next), commandText(next), 0o755)
    atomicWrite(path.join(next.installDir, RECORD), `${JSON.stringify(next, null, 2)}\n`, 0o600)
    fs.unlinkSync(journal)
  } catch (error) {
    try { recoverDirectInstallation(next.installDir) }
    catch { throw updateError('KEIKO_DIRECT_INSTALL_RECOVERY_REQUIRED', 'Installation commit failed; rerun the installer to recover its journal') }
    throw error
  }
}

/** 同步保存成功操作的偏好；不改写当前版本，也不接受操作期间被更换的入口或记录。 */
export function saveDirectPreferences(record: KeikoDirectInstallation, channel: string, registry: string): KeikoDirectInstallation {
  const current = readDirectInstallation(record.installDir)
  if (!current || JSON.stringify(current) !== JSON.stringify(record) || !sameCommand(directCommandPath(record), record)) {
    throw updateError('KEIKO_UPDATE_BUSY', 'Direct installation changed during the update')
  }
  const next = { ...record, channel: normalizeDirectChannel(channel), registry: directRegistry(registry) }
  atomicWrite(path.join(record.installDir, RECORD), `${JSON.stringify(next, null, 2)}\n`, 0o600)
  return next
}

function recoverDirectInstallation(installDir: string): void {
  const file = path.join(installDir, JOURNAL)
  if (!fs.existsSync(file)) return
  assertRealPath(file, 'file')
  let value: { previous: unknown; next: unknown }
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof value }
  catch { throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation journal is invalid') }
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'previous') || !Object.hasOwn(value, 'next')) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation journal is incomplete')
  }
  const next = validateRecord(value.next, installDir)
  const previous = value.previous === null ? undefined : validateRecord(value.previous, installDir)
  if (previous && previous.binDir !== next.binDir) throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation journal command directory changed')
  const entry = directCommandPath(next)
  if (fs.existsSync(entry) && !sameCommand(entry, next) && !(previous && sameCommand(entry, previous))) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Cannot recover an externally modified command')
  }
  const current = readDirectInstallation(installDir)
  if (current && JSON.stringify(current) === JSON.stringify(next) && sameCommand(entry, next)) {
    fs.unlinkSync(file)
    return
  }
  if (current && JSON.stringify(current) !== JSON.stringify(previous) && JSON.stringify(current) !== JSON.stringify(next)) {
    throw updateError('KEIKO_DIRECT_INSTALL_CONFLICT', 'Cannot recover an externally modified installation record')
  }
  if (previous) {
    readNativeArtifact(directArtifactRoot(previous))
    atomicWrite(entry, commandText(previous), 0o755)
    atomicWrite(path.join(installDir, RECORD), `${JSON.stringify(previous, null, 2)}\n`, 0o600)
  } else {
    if (sameCommand(entry, next)) fs.unlinkSync(entry)
    if (current) fs.unlinkSync(path.join(installDir, RECORD))
  }
  fs.unlinkSync(file)
}

/** 幂等配置用户 PATH；仅管理带 Keiko 标记的块，不修改机器级 PATH 或其他 Shell 设置。 */
export function configureDirectPath(binDir: string): boolean {
  if (process.platform === 'win32') {
    const script = `[Console]::InputEncoding = New-Object System.Text.UTF8Encoding; ` +
      `$bin = [Console]::In.ReadToEnd(); $old = [Environment]::GetEnvironmentVariable('Path', 'User'); ` +
      `$parts = @($old -split ';' | Where-Object { $_ -and $_.TrimEnd('\\') -ine $bin.TrimEnd('\\') }); ` +
      `[Environment]::SetEnvironmentVariable('Path', (@($bin) + $parts -join ';'), 'User')`
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: binDir, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
  } else {
    const shell = path.basename(process.env.SHELL ?? '')
    let files: string[]
    if (shell === 'zsh') files = [path.join(process.env.ZDOTDIR || os.homedir(), '.zshrc')]
    else if (shell === 'bash') {
      const login = ['.bash_profile', '.bash_login', '.profile'].map((name) => path.join(os.homedir(), name))
      files = [path.join(os.homedir(), '.bashrc'), login.find((file) => fs.existsSync(file)) ?? login[2]!]
    } else return false
    const begin = '# >>> keiko PATH >>>'
    const end = '# <<< keiko PATH <<<'
    const quoted = shellQuote(binDir)
    const block = `${begin}\ncase ":$PATH:" in\n  *:${quoted}:*) ;;\n  *) export PATH=${quoted}:"$PATH" ;;\nesac\n${end}`
    for (const file of files) {
      assertRealPath(file, 'file', true)
      const exists = fs.existsSync(file)
      const content = exists ? fs.readFileSync(file, 'utf8') : ''
      const first = content.indexOf(begin)
      const last = content.indexOf(end)
      if ((first >= 0) !== (last >= 0) || (first >= 0 && (last < first || content.indexOf(begin, first + begin.length) >= 0 || content.indexOf(end, last + end.length) >= 0))) {
        throw updateError('KEIKO_DIRECT_INSTALL_PATH_FAILED', 'Shell configuration contains an ambiguous Keiko PATH block')
      }
      const next = first < 0 ? `${content}${content && !content.endsWith('\n') ? '\n' : ''}\n${block}\n`
        : `${content.slice(0, first)}${block}${content.slice(last + end.length)}`
      if (next !== content) atomicWrite(file, next, exists ? fs.statSync(file).mode & 0o777 : 0o600)
    }
  }
  if (!(process.env.PATH ?? '').split(path.delimiter).includes(binDir)) process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  return true
}

function atomicWrite(file: string, content: string, mode: number): void {
  assertRealPath(file, 'file', true)
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode })
    fs.renameSync(temporary, file)
  } finally { fs.rmSync(temporary, { force: true }) }
}

function assertInstallPath(value: string): void {
  if (!path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value) ||
    (process.platform === 'win32' && /[";\r\n]/.test(value)) || (process.platform !== 'win32' && value.includes(':'))) {
    throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation path is invalid')
  }
}

/** bin 不得落入版本、归属标记或锁目录，避免命令写入破坏归档归属及更新恢复。 */
export function assertMutableBin(installDir: string, binDir: string): void {
  for (const name of ['releases', OWNERSHIP, '.keiko-update.lock']) {
    const relative = path.relative(path.join(installDir, name), binDir)
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
      throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Command directory must be outside internal installation directories')
    }
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right)
}

/** 安装目录与记录不跟随符号链接；只允许尚未创建的末端路径。 */
function assertRealPath(value: string, kind: 'file' | 'directory', missing = false): void {
  for (let current = value; ; current = path.dirname(current)) {
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || (current === value && kind === 'file' ? !stat.isFile() : !stat.isDirectory())) {
        throw updateError('KEIKO_DIRECT_INSTALL_INVALID', 'Installation requires ordinary directories and files')
      }
    } catch (error) {
      if (!missing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (path.dirname(current) === current) return
  }
}
