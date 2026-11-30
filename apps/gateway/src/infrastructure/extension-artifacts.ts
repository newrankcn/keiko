import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import ts from 'typescript'
import { canonicalJsonValue, validateExtensionRecord, type ExtensionPackage } from '@keiko/protocol/extension/host'
import { validateExtensionPackage, resolveExtensionEntry, extensionPackageFields, type ExtensionInstallation } from '@keiko/protocol/extension/host'
import { readKeikoVersion } from './keiko-version.js'

export const EXTENSION_PACKAGE_LIMITS = Object.freeze({ totalBytes: 128 * 1024 * 1024, fileBytes: 64 * 1024 * 1024, files: 16_384, milliseconds: 10_000 })
/** 标准包工具准备后的不可变树，全部文件字节及执行位参与摘要。 */
export interface ExtensionArtifactSnapshot {
  package: ExtensionPackage
  packageName: string
  digest: string
  installation: ExtensionInstallation
  files: Map<string, { content: Buffer; executable: boolean }>
  publicFiles: string[]
}
/** 包内路径不得越界；包名不能直接作为未经编码的 URL 段。 */
export function extensionRelativePath(value: string): string {
  const normalized = value.replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || /[\\\0:%?#]/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')) throw extensionError('EXTENSION_PACKAGE_INVALID', '包内路径无效')
  return normalized
}

/** 只读核验受管安装树；不再实现另一套 tar、files 或 npmignore 规则。 */
export function readExtensionArtifact(source: string, expectedId?: string, _excludedDirectory?: string,
  _options: { installed?: boolean } = {}): ExtensionArtifactSnapshot {
  const root = path.resolve(source), files: ExtensionArtifactSnapshot['files'] = new Map()
  const started = performance.now()
  let bytes = 0
  const walk = (relative: string): void => {
    if (performance.now() - started > EXTENSION_PACKAGE_LIMITS.milliseconds) throw extensionError('EXTENSION_PACKAGE_LIMIT_EXCEEDED')
    const absolute = path.join(root, relative), stat = fs.lstatSync(absolute)
    if (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1) throw extensionError('EXTENSION_PACKAGE_INVALID', '安装树不能包含链接')
    if (stat.isDirectory()) { for (const name of fs.readdirSync(absolute).sort()) walk(relative ? `${relative}/${name}` : name); return }
    if (!stat.isFile()) throw extensionError('EXTENSION_PACKAGE_INVALID')
    bytes += stat.size
    if (bytes > EXTENSION_PACKAGE_LIMITS.totalBytes || stat.size > EXTENSION_PACKAGE_LIMITS.fileBytes || files.size >= EXTENSION_PACKAGE_LIMITS.files) throw extensionError('EXTENSION_PACKAGE_LIMIT_EXCEEDED')
    files.set(extensionRelativePath(relative), { content: fs.readFileSync(absolute), executable: Boolean(stat.mode & 0o111) })
  }
  walk('')
  const json = (name: string): unknown => {
    try { return JSON.parse(files.get(name)!.content.toString('utf8')) } catch { throw extensionError('EXTENSION_PACKAGE_INVALID', `安装文件无效：${name}`) }
  }
  const metadata = json('.keiko-install.json') as { version: number; packagePath: string; installation: ExtensionInstallation }
  if (metadata.version !== 1 || typeof metadata.packagePath !== 'string') throw extensionError('EXTENSION_PACKAGE_INVALID')
  const prefix = extensionRelativePath(metadata.packagePath)
  const pkg = json(`${prefix}/package.json`)
  validateExtensionPackage(pkg, { keikoVersion: readKeikoVersion() })
  if (prefix !== `node_modules/${pkg.name}` || expectedId && expectedId !== pkg.name) throw extensionError('EXTENSION_MANIFEST_INVALID')
  const host = resolveExtensionEntry(pkg, 'host'), client = resolveExtensionEntry(pkg, 'client')
  const hostPath = host ? `${prefix}/${host.slice(2)}` : undefined
  const clientPath = client ? `${prefix}/${client.slice(2)}` : undefined
  const publicFiles = clientPath ? clientGraph(files, clientPath, prefix) : []
  if (hostPath && (!files.has(hostPath) || publicFiles.includes(hostPath))) throw extensionError('EXTENSION_MODULE_INVALID', 'Host 入口缺失或进入公开 Client 图')
  const extensionPackage = extensionPackageFields(pkg)
  validateExtensionRecord({ extensionId: pkg.name, version: pkg.version, approvedDigests: [], installed: [{ version: pkg.version,
    digest: '0'.repeat(64), packageName: pkg.name, package: extensionPackage, publicFiles, installation: metadata.installation }] })
  const digest = crypto.createHash('sha256')
  for (const [name, file] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const header = Buffer.from(canonicalJsonValue({ name, bytes: file.content.length, executable: file.executable }))
    digest.update(String(header.length)).update(':').update(header).update(file.content)
  }
  return { package: extensionPackage, packageName: pkg.name, digest: digest.digest('hex'), installation: metadata.installation, files, publicFiles }
}

/** 仅公开浏览器入口可达的 ESM/显式资源，不因 npm 包包含后台文件就开放下载。 */
function clientGraph(files: ExtensionArtifactSnapshot['files'], entry: string, packageRoot: string): string[] {
  const visited = new Set<string>()
  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (!name.startsWith(packageRoot + '/') || name.slice(packageRoot.length + 1).startsWith('node_modules/')) throw extensionError('EXTENSION_MODULE_INVALID', 'Client 资源须位于扩展自身的构建目录')
    const file = files.get(name)
    if (!file) throw extensionError('EXTENSION_MODULE_INVALID', 'Client 模块或资源缺失')
    visited.add(name)
    if (!/\.(?:m?js)$/.test(name)) return
    const tree = ts.createSourceFile(name, file.content.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    if ((tree as ts.SourceFile & { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length) throw extensionError('EXTENSION_MODULE_INVALID')
    const edge = (specifier: string) => {
      if (['react', 'react-dom', 'react/jsx-runtime'].includes(specifier)) return
      if (specifier === '@keiko/extension-api') throw extensionError('EXTENSION_MODULE_INVALID', '请用 import type 引用 @keiko/extension-api，并通过 activate(ctx) 获取运行能力')
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) throw extensionError('EXTENSION_MODULE_INVALID', 'Client 依赖须构建为浏览器 ESM，React 保持 external')
      visit(extensionRelativePath(path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier))))
    }
    const walk = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) edge(node.moduleSpecifier.text)
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]!)) throw extensionError('EXTENSION_MODULE_INVALID', 'Client 动态导入须使用包内字面量路径')
        edge((node.arguments[0] as ts.StringLiteral).text)
      } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments &&
        node.arguments.length === 2 && ts.isStringLiteral(node.arguments[0]!)) edge(node.arguments[0].text)
      ts.forEachChild(node, walk)
    }
    walk(tree)
  }
  visit(entry)
  return [...visited].sort()
}

export function extensionError(code: string, message = code): Error & { code: string } { return Object.assign(new Error(message), { code }) }
