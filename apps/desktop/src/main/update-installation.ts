import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, copyFile, lstat, mkdtemp, open, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { KEIKO_DESKTOP_APP_ID, KEIKO_DESKTOP_WINDOWS_INSTALL_ID, type KeikoDesktopUpdateArtifact } from '@keiko/protocol/desktop-update'
import { assertDesktopUpdateDiskSpace, assertVerifiedDesktopArtifact, DESKTOP_UPDATE_DISK_MARGIN } from './update-transfer.js'

const exec = promisify(execFile)
const MAC_UPDATER = 'keiko-mac-updater'

/** 已知安装位置或文件系统不支持原位交接时，改用手动安装。 */
export class UnsupportedDesktopInstallation extends Error {}

/** 安装目标只来自当前进程和固定的应用安装登记，不接受渲染页参数。 */
export interface DesktopInstallationContext {
  resourcesDir: string
  executable: string
  version: string
  dataRoot: string
  userData: string
}

type DesktopInstallation =
  | { platform: 'darwin'; root: string; helper: string }
  | { platform: 'win32'; root: string }

/** 本地预检：安装归属、可写性及程序与数据目录隔离。失败时只允许手动安装。 */
export async function inspectDesktopInstallation(context: DesktopInstallationContext): Promise<DesktopInstallation> {
  const executable = await realpath(context.executable)
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const root = path.resolve(executable, '../../..')
    const helper = path.join(root, 'Contents', 'Resources', MAC_UPDATER)
    if (path.extname(root) !== '.app' || /(?:^|\/)AppTranslocation(?:\/|$)/.test(root) ||
        executable !== path.join(root, 'Contents', 'MacOS', 'Keiko') || await realpath(context.resourcesDir) !== path.dirname(helper) ||
        !(await lstat(helper)).isFile()) throw new Error('请从可写位置中的 Keiko.app 运行，不要在 DMG 中直接运行。')
    await assertSeparateStorage(root, context)
    await access(root, constants.W_OK)
    await access(path.dirname(root), constants.W_OK)
    return { platform: 'darwin', root, helper }
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    const root = path.dirname(executable)
    // NSIS 的 x64 安装登记使用 Registry64；按当前用户读取，并避免用 shell 插入路径。
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const guid = KEIKO_DESKTOP_WINDOWS_INSTALL_ID
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ` +
      `$registry=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser','Registry64'); ` +
      `$dir=$registry.OpenSubKey('Software\\${guid}'); ` +
      `$uninstall=$registry.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}'); ` +
      `if (!$dir -or !$uninstall) { exit 1 }; ` +
      `@{ path=$dir.GetValue('InstallLocation'); uninstall=$uninstall.GetValue('UninstallString'); version=$uninstall.GetValue('DisplayVersion') } | ConvertTo-Json -Compress`
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8_000, windowsHide: true })
      .catch(() => { throw new Error('无法读取当前用户的 Keiko 安装登记，请手动安装。') })
    const entry: { path?: unknown; uninstall?: unknown; version?: unknown } = JSON.parse(stdout)
    if (!/^[a-z]:\\/i.test(root) || path.parse(root).root === root || entry.version !== context.version || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) ||
        !samePath(root, path.resolve(entry.path)) || !samePath(root, await realpath(entry.path)) ||
        !samePath(executable, path.join(root, 'Keiko.exe')) ||
        !samePath(await realpath(context.resourcesDir), path.join(root, 'resources')) ||
        typeof entry.uninstall !== 'string' || !samePath(entry.uninstall, `"${path.join(entry.path, 'Uninstall Keiko.exe')}" /currentuser`) ||
        !(await lstat(path.join(root, 'Uninstall Keiko.exe'))).isFile()) {
      throw new Error('无法确认 Keiko 是在原目录中的当前用户安装。')
    }
    await assertSeparateStorage(root, context)
    await access(path.join(system, 'tar.exe'), constants.F_OK)
    return { platform: 'win32', root }
  }
  throw new Error('此平台不支持应用内安装。')
}

function samePath(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase()
}

async function resolveExistingParent(location: string): Promise<string> {
  try {
    return await realpath(location)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(location) === location) throw error
    // 悬空链接不是尚未初始化的数据目录。
    const entry = await lstat(location).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== 'ENOENT') throw failure
      return null
    })
    if (entry) throw error
    return path.join(await resolveExistingParent(path.dirname(location)), path.basename(location))
  }
}

async function assertSeparateStorage(root: string, context: DesktopInstallationContext): Promise<void> {
  const includes = (parent: string, child: string) => {
    const relative = path.relative(parent.normalize('NFC').toLowerCase(), child.normalize('NFC').toLowerCase())
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  }
  for (const storage of [context.dataRoot, context.userData]) {
    for (const location of [path.resolve(storage), await resolveExistingParent(path.resolve(storage))]) {
      if (includes(root, location) || includes(location, root)) throw new Error('安装目录与 Keiko 数据目录重叠，请手动处理。')
    }
  }
}

/** 启动阶段失败可恢复旧 App；一旦提交，后续由平台安装端等待旧 App 退出。 */
export interface PreparedDesktopInstall {
  handoff(): Promise<void>
  discard(): Promise<void>
}

/** 验证并准备平台候选，在此阶段不停止 Gateway 也不改写原应用。 */
export async function prepareDesktopInstall(
  context: DesktopInstallationContext,
  file: string,
  version: string,
  artifact: KeikoDesktopUpdateArtifact,
  retainInstaller: () => void,
): Promise<PreparedDesktopInstall> {
  const installation = await inspectDesktopInstallation(context)
  await assertVerifiedDesktopArtifact(file, artifact)
  if (installation.platform === 'win32') {
    await assertDesktopUpdateDiskSpace(installation.root, artifact.installSize + DESKTOP_UPDATE_DISK_MARGIN)
    await assertNoWindowsReparsePoints(installation.root)
    // NSIS 会写入并可能重建原安装目录；实际创建空目录比 Windows 下 access 的 ACL 检查可靠。
    for (const directory of [installation.root, path.dirname(installation.root)]) {
      const probe = await mkdtemp(path.join(directory, '.keiko-update-'))
      await rm(probe, { recursive: true })
    }
    return {
      async handoff() {
        if ((await inspectDesktopInstallation(context)).root !== installation.root) throw new Error('原安装目录已变化，请重新检查。')
        await assertVerifiedDesktopArtifact(file, artifact)
        await launchWindowsInstaller(file, retainInstaller)
      },
      async discard() { /* NSIS 安装器由下载缓存统一清理或保留。 */ },
    }
  }
  const parent = path.dirname(installation.root)
  await assertDesktopUpdateDiskSpace(parent, artifact.installSize + DESKTOP_UPDATE_DISK_MARGIN)
  const stage = await mkdtemp(path.join(parent, '.keiko-update-'))
  const helper = path.join(stage, MAC_UPDATER)
  const candidate = path.join(stage, 'Keiko.app')
  let committed = false
  try {
    await copyFile(installation.helper, helper, constants.COPYFILE_EXCL)
    await exec('/usr/bin/codesign', ['--verify', '--strict', helper], { timeout: 15_000 })
    await exec(helper, ['probe', stage], { timeout: 10_000 }).catch(() => {
      throw new UnsupportedDesktopInstallation('当前卷不支持原位安全替换，请手动安装。')
    })
    await unpackMacCandidate(file, stage, artifact.installSize)
    await verifyMacCandidate(candidate, version, artifact)
    const installed = await lstat(installation.root)
    const staged = await lstat(candidate)
    return {
      async handoff() {
        const current = await lstat(installation.root)
        const next = await lstat(candidate)
        if (current.ino !== installed.ino || current.dev !== installed.dev || next.ino !== staged.ino || next.dev !== staged.dev) {
          throw new Error('原安装目录或已校验的更新候选发生变化。')
        }
        await verifyMacCandidate(candidate, version, artifact)
        await launchMacHelper(helper, installation.root, candidate, path.dirname(file))
        committed = true
        retainInstaller()
      },
      async discard() { if (!committed) await rm(stage, { recursive: true, force: true }) },
    }
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

// NSIS 按目录卸载旧版，不接收可能指向安装目录外（包括数据目录）的重解析项。
async function assertNoWindowsReparsePoints(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await assertNoWindowsReparsePoints(path.join(directory, entry.name))
    else if (!entry.isFile()) throw new Error('原安装目录包含链接或特殊文件，请手动安装。')
  }
}

/** 仅允许 Keiko.app 下的普通文件、目录和指向 bundle 内的相对符号链接。 */
async function unpackMacCandidate(file: string, stage: string, expectedSize: number): Promise<void> {
  const options = { timeout: 120_000, maxBuffer: 16 * 1024 ** 2, env: { ...process.env, LC_ALL: 'en_US.UTF-8', COPYFILE_DISABLE: '1' } }
  const metadataFlags = ['--disable-copyfile', '--no-xattrs', '--no-acls', '--no-fflags']
  const [{ stdout: names }, { stdout: listing }] = await Promise.all([
    exec('/usr/bin/tar', ['-tf', file], options),
    exec('/usr/bin/tar', ['-tvf', file, '--numeric-owner'], options),
  ])
  const members = names.replace(/\n$/, '').split('\n')
  const details = listing.replace(/\n$/, '').split('\n')
  if (members.length !== details.length || members.length > 100_000) throw new Error('桌面更新归档清单无效。')
  const entries = new Map<string, string>()
  const links = new Map<string, string>()
  let listedSize = 0
  for (let index = 0; index < members.length; index += 1) {
    const entry = members[index]!
    const line = details[index]!
    const type = line[0] ?? ''
    const name = type === 'd' ? entry.replace(/\/$/, '') : entry
    const lowerName = name.normalize('NFC').toLowerCase()
    if (!isBundlePath(name) || name.split('/').some((part) => !part || part === '.' || part === '..' || part.endsWith(' ')) ||
        /[\\\u0000-\u001f\u007f]/.test(name) || name.includes(' -> ') || entries.has(lowerName) ||
        !['-', 'd', 'l'].includes(type) || /[sStT]/.test(line.slice(1, 10))) {
      throw new Error('桌面更新归档包含重复或不安全的条目。')
    }
    entries.set(lowerName, type)
    if (type === 'l') {
      const parts = line.split(' -> ')
      const link = parts[1]
      if (parts.length !== 2 || !parts[0]?.endsWith(` ${entry}`) || !link || path.posix.isAbsolute(link) ||
          /[\\\u0000-\u001f\u007f]/.test(link) || !isBundlePath(path.posix.normalize(path.posix.join(path.posix.dirname(name), link)))) {
        throw new Error('桌面更新归档包含越界的符号链接。')
      }
      links.set(name, link)
    } else {
      if (!line.endsWith(` ${entry}`)) throw new Error('桌面更新归档清单不一致。')
      if (type === '-') {
        const bytes = Number(/^-[rwx-]{9}\s+\d+\s+\d+\s+\d+\s+(\d+)\s/.exec(line)?.[1])
        listedSize += bytes
        if (!Number.isSafeInteger(listedSize) || listedSize > expectedSize) throw new Error('桌面更新解包大小与清单不符。')
      }
    }
  }
  if (listedSize !== expectedSize) throw new Error('桌面更新解包大小与清单不符。')
  if (entries.get('keiko.app') !== 'd') throw new Error('桌面更新归档缺少 Keiko.app。')
  for (const name of entries.keys()) {
    if (name !== 'keiko.app' && entries.get(path.posix.dirname(name)) !== 'd') throw new Error('归档条目不能经过非目录父项。')
  }
  // bsdtar 默认禁止穿过归档路径上的符号链接，不使用 -P 或恢复属主、ACL、扩展属性。
  await exec('/usr/bin/tar', ['-xkf', file, ...metadataFlags, '--no-same-owner', '-C', stage], options)
  let size = 0
  async function inspect(relative: string): Promise<void> {
    const target = path.join(stage, relative)
    const info = await lstat(target)
    if (info.isDirectory()) {
      for (const child of await readdir(target)) await inspect(`${relative}/${child}`)
    } else if (info.isSymbolicLink()) {
      const actual = await realpath(target)
      if (!isBundlePath(path.relative(stage, actual)) || links.get(relative) !== await readlink(target)) {
        throw new Error('解包后的符号链接不在 Keiko.app 内。')
      }
    } else if (info.isFile() && info.nlink === 1 && (info.mode & 0o7000) === 0) size += info.size
    else throw new Error('解包后的桌面候选包含特殊文件。')
    if (size > expectedSize) throw new Error('桌面更新解包大小与清单不符。')
  }
  await inspect('Keiko.app')
  if (size !== expectedSize) throw new Error('桌面更新解包大小与清单不符。')
}

function isBundlePath(location: string): boolean {
  return location === 'Keiko.app' || location.startsWith('Keiko.app/')
}

async function verifyMacCandidate(root: string, version: string, artifact: KeikoDesktopUpdateArtifact): Promise<void> {
  const contents = path.join(root, 'Contents')
  const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(contents, 'Info.plist')], { timeout: 10_000 })
  const info: { CFBundleIdentifier?: string; CFBundleExecutable?: string; CFBundleShortVersionString?: string } = JSON.parse(stdout)
  const meta: { appVersion?: string; target?: string; signingMode?: string } = JSON.parse(await readFile(path.join(contents, 'Resources', 'desktop-build-meta.json'), 'utf8'))
  if (info.CFBundleIdentifier !== KEIKO_DESKTOP_APP_ID || info.CFBundleExecutable !== 'Keiko' || info.CFBundleShortVersionString !== version ||
      meta.appVersion !== version || meta.target !== 'darwin-arm64' || meta.signingMode !== artifact.signingMode) {
    throw new Error('桌面更新候选的应用身份、版本或目标不符。')
  }
  const executable = await open(path.join(contents, 'MacOS', 'Keiko'), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const header = Buffer.alloc(8)
    const { bytesRead } = await executable.read(header)
    if (bytesRead !== 8 || header.readUInt32LE(0) !== 0xfeedfacf || header.readUInt32LE(4) !== 0x0100000c) {
      throw new Error('macOS 桌面候选不是 Apple Silicon 应用。')
    }
  } finally { await executable.close() }
  await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', root], { timeout: 120_000 })
}

async function launchMacHelper(helper: string, root: string, candidate: string, resultDir: string): Promise<void> {
  const child = spawn(helper, ['install', root, candidate, resultDir], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('macOS 更新助手没有及时响应。')), 5_000)
      const fail = (error: Error) => { clearTimeout(timer); reject(error) }
      child.once('error', fail)
      child.stdin.on('error', fail)
      child.once('exit', () => fail(new Error('macOS 更新助手未能完成交接。')))
      let reply = ''
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        reply += text
        if (reply.length > 16) fail(new Error('macOS 更新助手应答无效。'))
        else if (reply === 'ready\n') {
          const r = child.stdin.write('1', (error) => {
            clearTimeout(timer)
            if (error) reject(error)
            else resolve()
          })
          if (!r && child.stdin.destroyed) fail(new Error('macOS 更新助手已退出。'))
        }
      })
    })
  } finally {
    child.stdin.end()
    child.stdout.destroy()
    child.unref()
  }
}

async function launchWindowsInstaller(file: string, retainInstaller: () => void): Promise<void> {
  const directory = path.dirname(file)
  const ready = path.join(directory, 'keiko-update-ready')
  const commit = path.join(directory, 'keiko-update-commit')
  const child = spawn(file, ['--updated', '/currentuser', '--currentuser', `--keiko-update-pid=${process.pid}`], {
    cwd: directory, detached: true, stdio: 'ignore',
  })
  let failure: Error | undefined
  child.on('error', (error) => { failure = error })
  child.once('spawn', retainInstaller)
  child.unref()
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (failure) throw failure
    if (child.exitCode !== null) throw new Error('Windows 安装器未能完成交接。')
    const marker = await lstat(ready).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (marker?.isFile()) {
      await writeFile(commit, '', { flag: 'wx', mode: 0o600 })
      return
    }
    await delay(100)
  }
  throw new Error('Windows 安装器没有及时响应。请检查系统提示后重试，或手动安装。')
}
