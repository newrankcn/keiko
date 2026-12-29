import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { isKeikoServiceBundleManifest, isKeikoDistributionBinary } from '@keiko/protocol/gateway'
import type { GatewayLaunchCommand, KeikoServiceBundleManifest, KeikoDistributionManifest } from '@keiko/protocol/gateway'
import { resolveGatewayServiceBundleRoot } from './app-root.js'
import { MAX_DISTRIBUTION_DESCRIPTION, MAX_DISTRIBUTION_FILES, parentDirectories } from './distribution-archive.js'
import { assertUpdatePath } from './web-update-state.js'

/** 判断指定服务包根目录是否内嵌于 Electron 桌面应用资源目录中。 */
function isEmbeddedDesktopServiceRoot(root: string): boolean {
  const resolved = path.resolve(root)
  return path.basename(resolved) === 'service' && fs.existsSync(path.join(path.dirname(resolved), 'desktop-build-meta.json'))
}

/** 判断当前随附服务包是否内嵌于 Electron 桌面应用资源目录中。 */
export function isEmbeddedDesktopServiceBundle(): boolean {
  const bundle = currentServiceBundle()
  return bundle ? isEmbeddedDesktopServiceRoot(bundle.root) : false
}

/** 从当前业务入口的固定相对位置识别完整服务包，不接受环境变量指定的任意清单。 */
export function currentServiceBundle(): { root: string; manifest: KeikoServiceBundleManifest } | undefined {
  const root = resolveGatewayServiceBundleRoot()
  const bundle = readBundle(root)
  if (!bundle) return undefined
  const { manifest } = bundle
  if (manifest.target !== `${process.platform}-${process.arch}` || manifest.node.version !== process.versions.node ||
    fs.realpathSync(path.join(root, manifest.node.path)) !== fs.realpathSync(process.execPath)) {
    throw new Error('完整服务包的平台或 Node 身份不匹配，请使用随附命令入口。')
  }
  return bundle
}

/** 从已保存的 Node/CLI 绝对路径核对完整包归属，恢复服务定义时不依赖当前 CLI 所在版本。 */
export function serviceBundleForCommand(command: GatewayLaunchCommand): { root: string; manifest: KeikoServiceBundleManifest } | undefined {
  const cli = command.args[0]
  if (!cli || !path.isAbsolute(cli) || path.basename(cli) !== 'cli.js') return undefined
  const root = path.resolve(path.dirname(cli), '../..')
  const bundle = readBundle(root)
  if (!bundle) return undefined
  if (path.resolve(command.executable) !== path.join(root, bundle.manifest.node.path) ||
    path.resolve(cli) !== path.join(root, bundle.manifest.cli)) throw new Error('服务命令与完整包描述不匹配。')
  return bundle
}

/** 缺少描述按普通 npm/源码处理；已有但损坏的描述必须拒绝，不能静默切换安装来源。 */
function readBundle(root: string): { root: string; manifest: KeikoServiceBundleManifest } | undefined {
  const file = path.join(root, 'keiko-service.json')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  assertUpdatePath(file)
  const value: unknown = stat.size <= MAX_DISTRIBUTION_DESCRIPTION ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined
  if (!isKeikoServiceBundleManifest(value) || value.files.length > MAX_DISTRIBUTION_FILES) throw new Error('完整服务包描述无效，请重新取得完整包修复安装。')
  const packageFile = path.join(root, 'app/package.json')
  assertUpdatePath(packageFile)
  const application = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { name?: unknown; version?: unknown }
  if (application.name !== 'keiko' || application.version !== value.serviceVersion) throw new Error('完整服务包的业务版本不匹配。')
  return { root, manifest: value }
}

/** 在业务库打开前核对完整包与随附工具；资源损坏时明确失败，绝不退回 PATH 或在线补装。 */
export function prepareBundledService(): void {
  const bundle = currentServiceBundle()
  if (!bundle) return
  verifyServiceBundleDirectory(bundle.root)
  process.env.KEIKO_RG_PATH = path.join(bundle.root, bundle.manifest.ripgrep.path)
  const runtimeBin = path.dirname(path.join(bundle.root, bundle.manifest.node.path))
  process.env.PATH = [...new Set([runtimeBin, path.join(bundle.root, 'bin'),
    ...(process.env.PATH ?? '').split(path.delimiter).filter((item) => item && path.isAbsolute(item))])].join(path.delimiter)
}

/** 仅读取原生二进制文件头（默认 4 KiB，若 PE 头偏移更大则按需补读），避免整文件读入 100+ MiB 可执行文件。 */
export function readBinaryHeader(file: string): Buffer {
  const descriptor = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(descriptor).size
    const initial = Buffer.alloc(Math.min(size, 4096))
    const bytesRead = fs.readSync(descriptor, initial, 0, initial.length, 0)
    const header = initial.subarray(0, bytesRead)
    if (header.length >= 64 && header[0] === 0x4d && header[1] === 0x5a) {
      const offset = header.readUInt32LE(0x3c)
      if (offset + 6 > header.length && offset + 6 <= size && offset <= 64 * 1024) {
        const extended = Buffer.alloc(offset + 6)
        const extendedRead = fs.readSync(descriptor, extended, 0, extended.length, 0)
        return extended.subarray(0, extendedRead)
      }
    }
    return header
  } finally { fs.closeSync(descriptor) }
}

/** 核对落盘文件集合及元数据，包括目录白名单。卸载允许已丢失的非关键资源，复制与安装要求完整。 */
export function verifyServiceBundleLayout(root: string, manifest: KeikoServiceBundleManifest, requireAll = true): void {
  const inventory = new Map(manifest.files.map((entry) => [entry.path, entry]))
  const parents = parentDirectories(inventory.keys())
  const visit = (directory: string) => {
    for (const member of fs.readdirSync(path.join(root, directory))) {
      const relative = directory ? `${directory}/${member}` : member
      const stat = fs.lstatSync(path.join(root, relative))
      if (stat.isDirectory() && !stat.isSymbolicLink() && parents.has(relative)) { visit(relative); continue }
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`完整服务包含有非法条目：${relative}`)
      if (relative === 'keiko-service.json') continue
      const expected = inventory.get(relative)
      if (!expected || stat.size !== expected.size || process.platform !== 'win32' && (stat.mode & 0o7777) !== expected.mode) {
        throw new Error(`完整服务包资源未登记或元数据不符：${relative}`)
      }
      inventory.delete(relative)
    }
  }
  assertUpdatePath(root, true)
  visit('')
  if (requireAll && inventory.size) throw new Error('完整服务包缺少已登记的资源。')
}

/**
 * 核验完整服务包身份、依赖快照与核心入口/原生二进制；不运行候选 Node、不打开业务库。
 * 下载 SHA-256 校验归档字节。此处核对已解出的包标识、文件类型、权限及核心资源。
 */
export function verifyServiceBundleDirectory(root: string, expected?: KeikoDistributionManifest): KeikoServiceBundleManifest {
  const bundle = readBundle(root)
  if (!bundle || bundle.manifest.target !== `${process.platform}-${process.arch}`) throw new Error('完整服务包缺失或目标平台不匹配。')
  const manifest = bundle.manifest
  if (expected && (expected.serviceVersion !== manifest.serviceVersion || expected.target !== manifest.target ||
    expected.sourceSha256 !== manifest.sourceSha256 || expected.businessSha256 !== manifest.businessSha256 ||
    expected.dependencySnapshotSha256 !== manifest.dependencySnapshotSha256 ||
    expected.node.version !== manifest.node.version || expected.node.archiveSha256 !== manifest.node.archiveSha256 ||
    expected.ripgrep.version !== manifest.ripgrep.version || expected.ripgrep.archiveSha256 !== manifest.ripgrep.archiveSha256)) {
    throw new Error('完整服务包与已查看的版本清单身份不一致。')
  }
  const inventory = new Map(manifest.files.map((entry) => [entry.path, entry]))
  const required = [manifest.node.path, manifest.ripgrep.path, manifest.cli, 'dependency-snapshot.json', 'production-closure.json',
    'runtime/LICENSE', 'app/dist/web/index.html', 'app/node_modules/npm/bin/npm-cli.js', 'app/node_modules/npm/bin/npx-cli.js',
    `app/node_modules/better-sqlite3/prebuilds/${manifest.target}.node`,
    `app/node_modules/@earendil-works/pi-tui/native/${process.platform}/prebuilds/${manifest.target}/${process.platform}-platform${process.platform === 'linux' ? '-x11' : ''}.node`,
    ...['COPYING', 'LICENSE-MIT', 'UNLICENSE'].map((name) => `app/native-tools/ripgrep/${name}`),
    ...(manifest.windowsServiceLauncher ? [manifest.windowsServiceLauncher] : [])]
  if (required.some((file) => !inventory.has(file))) throw new Error('完整服务包缺少必需资源记录。')
  const isNativeBinaryPath = (relative: string) =>
    relative === manifest.node.path || relative === manifest.ripgrep.path || relative.endsWith('.node') ||
    relative === manifest.windowsServiceLauncher || /node_modules\/@esbuild\/[^/]+\/(?:bin\/esbuild|esbuild.exe)$/.test(relative)
  // macOS 桌面正式签名（@electron/osx-sign）在 afterPack 之后重签内嵌 Mach-O 并改变体积，
  // 且签名后不能再修改受 CodeResources 封存的 keiko-service.json；仅对 macOS 桌面内嵌服务包
  // 的启动核验（无外部 expected 清单）放宽原生二进制字节长度精确匹配，其余完整性与架构校验保持不变。
  const allowMacEmbeddedNativeSizeDrift =
    !expected &&
    process.platform === 'darwin' &&
    isEmbeddedDesktopServiceRoot(root)
  const corePaths = new Set(required)
  for (const entry of manifest.files) {
    if (isNativeBinaryPath(entry.path)) corePaths.add(entry.path)
  }
  for (const relative of corePaths) {
    const entry = inventory.get(relative)!
    const file = path.join(root, relative)
    assertUpdatePath(file)
    const stat = fs.lstatSync(file)
    const isNativeBinary = isNativeBinaryPath(relative)
    const sizeValid = allowMacEmbeddedNativeSizeDrift && isNativeBinary
      ? stat.size > 0
      : stat.size === entry.size
    if (!stat.isFile() || stat.isSymbolicLink() || !sizeValid) {
      throw new Error(`完整服务包核心资源缺失或大小不符：${relative}；请重新取得完整包修复安装。`)
    }
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== entry.mode) {
      throw new Error(`完整服务包权限不匹配：${relative}`)
    }
    if (isNativeBinary && !isKeikoDistributionBinary(readBinaryHeader(file), manifest.target)) {
      throw new Error(`完整服务包原生资源平台不匹配：${relative}`)
    }
  }
  const snapshot = fs.readFileSync(path.join(root, 'dependency-snapshot.json'))
  if (crypto.createHash('sha256').update(snapshot).digest('hex') !== manifest.dependencySnapshotSha256) throw new Error('完整服务包依赖快照摘要不符。')
  const identity = JSON.parse(snapshot.toString('utf8')) as { schemaVersion?: unknown; serviceVersion?: unknown; sourceSha256?: unknown }
  if (identity.schemaVersion !== 1 || identity.serviceVersion !== manifest.serviceVersion || identity.sourceSha256 !== manifest.sourceSha256) {
    throw new Error('完整服务包依赖快照来源不匹配。')
  }
  return manifest
}
