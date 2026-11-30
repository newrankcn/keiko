import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { isSea } from 'node:sea'
import { keikoFetch } from '@keiko/protocol/http'
import { KEIKO_DISTRIBUTION_TARGETS, KEIKO_RIPGREP_TARGETS, KEIKO_RIPGREP_VERSION } from '@keiko/protocol/gateway'
import type { GatewayPreparedResources, KeikoDistributionTarget, KeikoManagedRipgrep } from '@keiko/protocol/gateway'
import { currentServiceBundle, prepareBundledService } from './service-bundle.js'
import { assertResourceCommandsSettled, executeResourceCommand } from './resource-command.js'
import { redactSensitiveText } from './file-logger.js'

const require = createRequire(import.meta.url)
const LICENSES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE']
const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex')

/**
 * 在打开任何业务库前检查 Node、SQLite 原生模块和 rg。
 * allowDownload 仅供用户显式 prepare/install；run 绝不下载。失败不改写业务配置或注册服务。
 */
export async function prepareGatewayResources(options: { allowDownload?: boolean; signal?: AbortSignal } = {}): Promise<GatewayPreparedResources> {
  const signal = options.signal
  signal?.throwIfAborted()
  const target = `${process.platform}-${process.arch}` as KeikoDistributionTarget
  if (!KEIKO_DISTRIBUTION_TARGETS.includes(target) || process.platform === 'linux' &&
    !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime) {
    throw resourceError('KEIKO_RUNTIME_PLATFORM_UNSUPPORTED', '仅支持 macOS、Windows 和 Linux glibc 的 x64/arm64。')
  }
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major! < 24 || major === 24 && minor! < 18) throw resourceError('KEIKO_RUNTIME_NODE_UNSUPPORTED', '需要 Node.js >= 24.18.0，请先准备兼容 Node 后重新执行。')
  prepareBundledService()
  let sqliteVersion: string
  try {
    const manifestFile = require.resolve('better-sqlite3/package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { version: string }
    // 仅加载 N-API 模块检查当前 Node 兼容性，不创建数据库或初始化业务存储。
    const binding = require(path.join(path.dirname(manifestFile), 'prebuilds', `${target}.node`)) as { Database?: unknown }
    if (typeof binding.Database !== 'function') throw new Error('SQLite 原生入口不完整')
    sqliteVersion = manifest.version
  } catch (cause) {
    throw resourceError('KEIKO_RUNTIME_SQLITE_UNAVAILABLE', 'SQLite 原生模块缺失或与当前 Node 不兼容，请重新安装 Keiko 及其生产依赖。', cause)
  }
  const bundle = currentServiceBundle()
  const explicit = process.env.KEIKO_RG_PATH
  let ripgrep: GatewayPreparedResources['ripgrep'] | undefined
  const managedBinary = path.join(managedRoot(), `ripgrep-${KEIKO_RIPGREP_VERSION}-${target}`, process.platform === 'win32' ? 'rg.exe' : 'rg')
  if (explicit !== undefined) {
    // 服务持久化了受管绝对路径时仍核对描述，不能把该路径降格成免摘要校验的外部工具。
    ripgrep = !bundle && path.isAbsolute(explicit) && path.resolve(explicit) === managedBinary
      ? await readManagedRipgrep(target, signal) : await inspectRipgrep(explicit, bundle ? 'bundle' : 'explicit', signal)
    if (!ripgrep) throw resourceError('KEIKO_RUNTIME_RG_INVALID', '已登记的受管 rg 缺失，请重新执行 keiko gateway prepare。')
  }
  else {
    ripgrep = await readManagedRipgrep(target, signal)
    if (!ripgrep) {
      const candidate = findPathRipgrep()
      if (candidate) {
        try { ripgrep = await inspectRipgrep(candidate, 'path', signal) }
        catch (error) { assertResourceCommandsSettled(); if (signal?.aborted) throw error }
      }
    }
    if (!ripgrep && options.allowDownload && !isSea()) ripgrep = await downloadManagedRipgrep(target, signal)
  }
  if (!ripgrep) throw resourceError('KEIKO_RUNTIME_RG_UNAVAILABLE', '缺少兼容的 rg，请先执行 keiko gateway prepare；启动和工具调用不会联网安装。')
  signal?.throwIfAborted()
  process.env.KEIKO_RG_PATH = ripgrep.path
  // 服务没有终端的 PATH；保证当前 Node 与已确认工具先于其他绝对搜索目录。
  process.env.PATH = [...new Set([path.dirname(process.execPath), path.dirname(ripgrep.path),
    ...(process.env.PATH ?? '').split(path.delimiter).filter((entry) => entry && path.isAbsolute(entry))])].join(path.delimiter)
  return { target, node: { path: fs.realpathSync(process.execPath), version: process.versions.node }, sqlite: { version: sqliteVersion }, ripgrep }
}

/** 显式路径永不回退；核对普通可执行文件与版本，协调错误保留原码，工具错误附脱敏原因。 */
async function inspectRipgrep(filename: string, source: GatewayPreparedResources['ripgrep']['source'], signal?: AbortSignal): Promise<GatewayPreparedResources['ripgrep']> {
  if (!path.isAbsolute(filename) || /[\u0000-\u001f\u007f]/.test(filename)) throw resourceError('KEIKO_RUNTIME_RG_INVALID', 'KEIKO_RG_PATH 必须是可用的绝对路径。')
  try {
    const real = fs.realpathSync(filename)
    const stat = fs.statSync(real)
    if (!stat.isFile()) throw new Error('rg 不是普通文件')
    fs.accessSync(real, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK)
    const { stdout } = await executeResourceCommand(real, ['--version'], { timeout: 5_000, maxBuffer: 65_536, signal })
    const version = /^ripgrep (\d+\.\d+\.\d+)(?:\s|$)/m.exec(stdout)?.[1]
    if (!version || Number(version.split('.')[0]) < 14) throw new Error('需要 ripgrep >= 14，支持 JSON、NUL 文件列表及隐藏资源搜索')
    return { path: real, version, source }
  } catch (cause) {
    assertResourceCommandsSettled()
    signal?.throwIfAborted()
    const code = (cause as { code?: unknown } | undefined)?.code
    // 安装锁、进程身份和进程组错误属于协调失败，不能包装成 rg 文件或版本问题。
    if (typeof code === 'string' && code.startsWith('KEIKO_')) throw cause
    const detail = redactSensitiveText(`${filename}：${cause instanceof Error ? cause.message : String(cause)}`).slice(0, 2000)
    const recovery = source === 'bundle' ? '请检查随包 rg 与当前运行环境。' : '请修正 rg 路径，或重新执行 keiko gateway prepare。'
    throw resourceError('KEIKO_RUNTIME_RG_INVALID', `rg 检查失败：${detail}；${recovery}`, cause)
  }
}

function findPathRipgrep(): string | undefined {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue
    const file = path.join(directory, process.platform === 'win32' ? 'rg.exe' : 'rg')
    if (fs.existsSync(file)) return file
  }
  return undefined
}

/** 工具按用户和固定版本存放，独立于数据根；不能在程序或业务目录写入下载资源。 */
function managedRoot(): string {
  return process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/keiko/tools')
    : process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'), 'Keiko/tools')
    : path.join(os.homedir(), '.cache/keiko/tools')
}

function assertOwnedDirectory(directory: string): void {
  for (let ancestor = path.resolve(directory); ; ancestor = path.dirname(ancestor)) {
    if (fs.lstatSync(ancestor).isSymbolicLink()) throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', '受管工具父目录不能经过符号链接。')
    if (path.dirname(ancestor) === ancestor) break
  }
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || process.platform !== 'win32' &&
    (stat.uid !== process.geteuid?.() || (stat.mode & 0o022) !== 0)) {
    throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', '受管工具目录必须归当前账号所有，且不能是链接或允许其他账号写入。')
  }
}

/** 受管描述损坏时明确失败，避免在 run 中偷偷换用另一来源或覆盖现有安装。 */
async function readManagedRipgrep(target: KeikoDistributionTarget, signal?: AbortSignal): Promise<GatewayPreparedResources['ripgrep'] | undefined> {
  const root = managedRoot()
  const directory = path.join(root, `ripgrep-${KEIKO_RIPGREP_VERSION}-${target}`)
  if (!fs.existsSync(directory)) return undefined
  assertOwnedDirectory(root)
  assertOwnedDirectory(directory)
  const manifestFile = path.join(directory, 'manifest.json')
  const stat = fs.lstatSync(manifestFile)
  if (!stat.isFile() || stat.isSymbolicLink() || process.platform !== 'win32' && stat.uid !== process.geteuid?.()) {
    throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', '受管 rg 描述必须是当前账号的普通文件。')
  }
  const value = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as KeikoManagedRipgrep
  const binary = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const expected = [binary, ...LICENSES].sort()
  if (!value || value.schemaVersion !== 1 || value.tool !== 'ripgrep' || value.version !== KEIKO_RIPGREP_VERSION || value.target !== target ||
    value.archiveSha256 !== KEIKO_RIPGREP_TARGETS[target][2] || !Array.isArray(value.files) ||
    value.files.some((file) => !file || typeof file.path !== 'string') ||
    value.files.map((file) => file.path).sort().join('\n') !== expected.join('\n') ||
    fs.readdirSync(directory).sort().join('\n') !== [...expected, 'manifest.json'].sort().join('\n')) {
    throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', '受管 rg 描述或文件集合无效，请先修复工具目录。')
  }
  for (const entry of value.files) {
    const file = path.join(directory, entry.path)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size || digest(fs.readFileSync(file)) !== entry.sha256 ||
      entry.mode !== (entry.path === binary ? 0o755 : 0o644) || process.platform !== 'win32' && (stat.mode & 0o777) !== entry.mode) {
      throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', `受管 rg 资源校验失败：${entry.path}`)
    }
  }
  const result = await inspectRipgrep(path.join(directory, binary), 'managed', signal)
  if (result.version !== KEIKO_RIPGREP_VERSION) throw resourceError('KEIKO_RUNTIME_TOOLS_INVALID', '受管 rg 版本不匹配。')
  return result
}

/** 显式准备按固定 HTTPS 来源下载；摘要、二进制、许可全部核验成功后原子发布，旧目录保持不变。 */
async function downloadManagedRipgrep(target: KeikoDistributionTarget, signal?: AbortSignal): Promise<GatewayPreparedResources['ripgrep']> {
  const root = managedRoot()
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  assertOwnedDirectory(root)
  const lock = path.join(root, '.prepare.lock')
  try { fs.mkdirSync(lock, { mode: 0o700 }) }
  catch (cause) { throw resourceError('KEIKO_RUNTIME_PREPARE_BUSY', '已有资源准备操作；异常退出后须先确认原进程已退出，再移除工具准备锁。', cause) }
  let work: string | undefined
  try {
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 })
    const existing = await readManagedRipgrep(target, signal)
    if (existing) return existing
    work = fs.mkdtempSync(path.join(root, '.prepare-'))
    const [triple, extension, archiveSha256] = KEIKO_RIPGREP_TARGETS[target]
    const stem = `ripgrep-${KEIKO_RIPGREP_VERSION}-${triple}`
    const bytes = await downloadArchive(`https://github.com/BurntSushi/ripgrep/releases/download/${KEIKO_RIPGREP_VERSION}/${stem}.${extension}`, signal)
    if (digest(bytes) !== archiveSha256) throw resourceError('KEIKO_RUNTIME_DOWNLOAD_INVALID', 'rg 上游归档摘要不符，未安装资源。')
    const archive = path.join(work, `archive.${extension}`)
    fs.writeFileSync(archive, bytes, { mode: 0o600 })
    const binary = process.platform === 'win32' ? 'rg.exe' : 'rg'
    const members = [binary, ...LICENSES]
    await executeResourceCommand('tar', ['-xf', archive, '-C', work, ...members.map((name) => `${stem}/${name}`)], {
      timeout: 30_000, maxBuffer: 65_536, signal,
    })
    const candidate = path.join(work, 'candidate')
    fs.mkdirSync(candidate, { mode: 0o700 })
    const files = members.map((name) => {
      const source = path.join(work!, stem, name)
      const stat = fs.lstatSync(source)
      if (!stat.isFile() || stat.isSymbolicLink()) throw resourceError('KEIKO_RUNTIME_DOWNLOAD_INVALID', 'rg 官方归档包含非普通资源。')
      const content = fs.readFileSync(source)
      const mode = name === binary ? 0o755 : 0o644
      fs.writeFileSync(path.join(candidate, name), content, { flag: 'wx', mode })
      fs.chmodSync(path.join(candidate, name), mode)
      return { path: name, size: content.length, sha256: digest(content), mode }
    })
    const inspected = await inspectRipgrep(path.join(candidate, binary), 'managed', signal)
    if (inspected.version !== KEIKO_RIPGREP_VERSION) throw resourceError('KEIKO_RUNTIME_DOWNLOAD_INVALID', 'rg 官方归档版本不符。')
    const manifest: KeikoManagedRipgrep = { schemaVersion: 1, tool: 'ripgrep', version: KEIKO_RIPGREP_VERSION, target, archiveSha256, files }
    fs.writeFileSync(path.join(candidate, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    signal?.throwIfAborted()
    fs.renameSync(candidate, path.join(root, `ripgrep-${KEIKO_RIPGREP_VERSION}-${target}`))
    return (await readManagedRipgrep(target, signal))!
  } finally {
    assertResourceCommandsSettled()
    if (work) fs.rmSync(work, { recursive: true, force: true })
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

/** 下载不附加 registry 凭据，重定向也必须保持 HTTPS；限时及字节上限覆盖整个请求链。 */
async function downloadArchive(address: string, signal?: AbortSignal): Promise<Buffer> {
  const bounded = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])])
  let url = new URL(address)
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw resourceError('KEIKO_RUNTIME_DOWNLOAD_INVALID', 'rg 下载只接受无内嵌凭据的 HTTPS 地址。')
    const response = await keikoFetch(url, { redirect: 'manual', signal: bounded })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location) break
      url = new URL(location, url)
      continue
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw resourceError('KEIKO_RUNTIME_DOWNLOAD_FAILED', `rg 下载失败，HTTP ${response.status}。`) }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) return Buffer.concat(chunks)
        size += value.byteLength
        if (size > 64 * 1024 * 1024) throw resourceError('KEIKO_RUNTIME_DOWNLOAD_INVALID', 'rg 归档超过 64 MiB。')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  }
  throw resourceError('KEIKO_RUNTIME_DOWNLOAD_FAILED', 'rg 下载重定向次数过多或缺少目标。')
}

function resourceError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}
