import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeExtensionPermissions, validateExtensionPackage, validateExtensionSource, type ExtensionSource, type ExtensionDependency,
  type ExtensionInstallation } from '@keiko/protocol/extension/host'
import { readKeikoVersion } from './keiko-version.js'
import { readExtensionArtifact, extensionError, type ExtensionArtifactSnapshot } from './extension-artifacts.js'

/** 随 Keiko 固定分发 npm 的包工具，不依赖用户机器上的 npm/pnpm 可执行文件。 */
const npmRequire = createRequire(import.meta.resolve('npm/package.json'))
const pacote = npmRequire('pacote')
const Arborist = npmRequire('@npmcli/arborist')
const packageArgument = npmRequire('npm-package-arg')

/** 将安装来源固定为归档及生产依赖。目录按标准 npm 文件清单归档，所有来源均跳过作者脚本。 */
export async function prepareExtensionPackage(source: ExtensionSource, cachePath: string): Promise<{
  directory: string; snapshot: ExtensionArtifactSnapshot; installation: ExtensionInstallation; dispose(): void
}> {
  const cache = path.join(cachePath, 'extensions')
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 })
  const directory = fs.mkdtempSync(path.join(cache, 'prepare-'))
  try {
    validateExtensionSource(source)
    const spec = source.kind === 'local' ? path.resolve(source.path) : source.kind === 'url' ? source.url : source.spec
    const argument = packageArgument(spec)
    if (source.kind === 'local') {
      const stat = fs.lstatSync(spec)
      const validArchive = argument.type === 'file' && stat.isFile() && spec.endsWith('.tgz')
      const validDirectory = argument.type === 'directory' && stat.isDirectory()
      if (!validArchive && !validDirectory) throw extensionError('EXTENSION_SOURCE_UNSUPPORTED', '本地来源须为目录或 .tgz 文件')
      if (validArchive && stat.size > 64 * 1024 * 1024) throw extensionError('EXTENSION_PACKAGE_LIMIT_EXCEEDED')
    } else if (source.kind === 'url' ? argument.type !== 'remote' : !['tag', 'version', 'range'].includes(argument.type)) {
      throw extensionError('EXTENSION_SOURCE_UNSUPPORTED', '来源须为 registry 包名、版本或 HTTP(S) 归档直链')
    }
    const Config = npmRequire('@npmcli/config')
    const { definitions, flatten, shorthands } = npmRequire('@npmcli/config/lib/definitions')
    const configuration = new Config({ definitions, flatten, shorthands, npmPath: path.dirname(npmRequire.resolve('./package.json')),
      argv: [], cwd: directory, execPath: process.execPath })
    await configuration.load()
    // 用户 npmrc 仅供 registry/认证解析，不能覆盖脚本、平台或产物写入边界。
    const options = { ...configuration.flat, cache: path.join(cache, 'content'), path: directory,
      ignoreScripts: true, binLinks: false, audit: false, fund: false, progress: false, global: false,
      dryRun: false, packageLockOnly: false, packageLock: true, save: true, omit: ['dev'], workspaces: false, engineStrict: true }
    // 直链按原地址重新校验缓存，保留查询参数，不受 npmrc 的 registry 主机替换影响。
    const bytes: Buffer = await pacote.tarball(spec, source.kind === 'url' ? { ...options,
      replaceRegistryHost: 'never', preferOnline: true, preferOffline: false, offline: false,
      timeout: 120_000, retry: { retries: 0 } } : { ...options, Arborist })
    if (bytes.length > 64 * 1024 * 1024) throw extensionError('EXTENSION_PACKAGE_LIMIT_EXCEEDED')
    const packageIntegrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`
    fs.writeFileSync(path.join(directory, 'source.tgz'), bytes, { mode: 0o600, flag: 'wx' })
    // 读取与安装使用同一份已核验归档；本地同版本新内容不会被旧缓存身份替换。
    const manifest: unknown = await pacote.manifest(path.join(directory, 'source.tgz'), { ...options, integrity: packageIntegrity })
    // npm 解析器附加缩进/换行的 Symbol 元数据；进入 Protocol 前还原纯 JSON，不放宽清单校验。
    const pkg: unknown = JSON.parse(JSON.stringify(manifest))
    validateExtensionPackage(pkg, { keikoVersion: readKeikoVersion() })
    const packagePath = `node_modules/${pkg.name}`
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'keiko-extension-installation', version: '1.0.0',
      private: true, dependencies: { [pkg.name]: 'file:source.tgz' } }), { mode: 0o600 })
    const arborist = new Arborist(options)
    const tree = await arborist.reify()
    const dependencies: ExtensionDependency[] = []
    for (const node of tree.inventory.values()) {
      if (node.isRoot || node.dev) continue
      if (node.isLink || !node.package?.name || !node.package.version || !node.integrity || !node.resolved ||
        node.location !== packagePath && !/^https?:\/\//.test(node.resolved)) {
        throw extensionError('EXTENSION_PACKAGE_INVALID', '依赖必须可固定版本与完整性，不支持链接或 Git/本地依赖')
      }
      dependencies.push({ path: node.location, name: node.package.name, version: node.package.version,
        integrity: node.integrity, resolved: node.location === packagePath ? 'file:source.tgz' : checkedResolved(node.resolved) })
    }
    dependencies.sort((a, b) => a.path.localeCompare(b.path))
    const installedPackage = JSON.parse(fs.readFileSync(path.join(directory, packagePath, 'package.json'), 'utf8'))
    validateExtensionPackage(installedPackage, { keikoVersion: readKeikoVersion() })
    if (installedPackage.name !== pkg.name || installedPackage.version !== pkg.version) throw extensionError('EXTENSION_INTEGRITY_MISMATCH')
    const installation: ExtensionInstallation = { source, packageIntegrity, dependencies,
      approvedPermissions: normalizeExtensionPermissions(pkg.keiko.permissions) }
    const metadata = { version: 1, packagePath, installation }
    fs.writeFileSync(path.join(directory, '.keiko-install.json'), JSON.stringify(metadata), { mode: 0o600, flag: 'wx' })
    // 不包含 npm 的运行缓存和可重建文件，冻结后所有实际字节都进入内容摘要。
    fs.rmSync(path.join(directory, 'node_modules/.package-lock.json'), { force: true })
    const snapshot = readExtensionArtifact(directory, pkg.name, undefined, { installed: true })
    return { directory, snapshot, installation, dispose: () => fs.rmSync(directory, { recursive: true, force: true }) }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

function checkedResolved(value: string): string {
  const url = new URL(value)
  if (url.username || url.password) throw extensionError('EXTENSION_PACKAGE_INVALID', '依赖来源不能内嵌凭据')
  return url.href
}
