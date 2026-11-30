import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isSea } from 'node:sea'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import type { KeikoNativeManifest } from '@keiko/protocol/gateway'
import { GatewayRuntimeMetadataStore, isGatewayProcessAlive } from '../gateway-runtime/index.js'
import type { GatewaySystemdServiceUser } from './types.js'

const MANIFEST = 'native-manifest.json'
const STORE_MARKER = 'keiko-native-installations-v1'
const HEX = /^[a-f0-9]{64}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

interface InstallationIndex {
  managedBy: typeof STORE_MARKER
  current?: string
  entries: string[]
}

/** 已校验的托管安装；服务定义只引用这里的路径，不引用 npm 安装目录。 */
export interface NativeInstallation {
  root: string
  manifest: KeikoNativeManifest
  executable: string
}

/** 从真实 SEA 可执行文件定位产物；源码 CLI 返回 undefined，不信任外部环境变量。 */
export function currentNativeArtifactRoot(): string | undefined {
  if (!isSea()) return undefined
  return process.platform === 'darwin'
    ? path.resolve(path.dirname(process.execPath), '../../..')
    : path.dirname(process.execPath)
}

/** 校验清单、目标平台和文件归属；安装与删除必须启用完整内容校验。 */
export function readNativeArtifact(root: string, verifyFiles = true): KeikoNativeManifest {
  assertRealDirectory(root)
  assertRegularFile(path.join(root, MANIFEST))
  const value = JSON.parse(fs.readFileSync(path.join(root, MANIFEST), 'utf8')) as KeikoNativeManifest
  if (value.schemaVersion !== 1 || value.managedBy !== 'keiko-native-artifact-v1' ||
    !VERSION.test(value.version) || value.nodeVersion !== '24.21.0' ||
    value.platform !== process.platform || value.arch !== process.arch ||
    !HEX.test(value.digest) || !Array.isArray(value.files) || !value.files.length) {
    throw invalid(`Native artifact metadata or target does not match: ${root}`)
  }
  const report = process.platform === 'linux'
    ? process.report.getReport() as { header?: { glibcVersionRuntime?: string } } : undefined
  if (process.platform === 'linux' && !report?.header?.glibcVersionRuntime) {
    throw invalid('Native Keiko requires a glibc Linux system')
  }
  const expectedExecutable = value.platform === 'darwin' ? 'keiko.app/Contents/MacOS/keiko'
    : value.platform === 'win32' ? 'keiko.exe' : 'keiko'
  const expectedApp = value.platform === 'darwin' ? 'keiko.app/Contents/Resources/app' : 'app'
  if (value.executable !== expectedExecutable || value.appRoot !== expectedApp ||
    (value.platform === 'darwin' && (value.macosApp !== 'keiko.app' ||
      value.macosRegisterExecutable !== 'keiko.app/Contents/Helpers/keiko-register')) ||
    (value.platform === 'win32' ? value.windowsServiceExecutable !== 'keiko-service.exe'
      : value.windowsServiceExecutable !== undefined)) {
    throw invalid('Native artifact entry paths are invalid')
  }
  const files = [...value.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const names = new Set<string>()
  const digest = crypto.createHash('sha256')
  for (const file of files) {
    assertRelativePath(file.path)
    const key = process.platform === 'win32' || process.platform === 'darwin' ? file.path.toLowerCase() : file.path
    if (names.has(key) || !HEX.test(file.sha256) || ![0o644, 0o755].includes(file.mode)) {
      throw invalid('Native artifact file list is invalid')
    }
    names.add(key)
    digest.update(`${file.path}\0${file.mode}\0${file.sha256}\n`)
    if (verifyFiles) {
      assertFileWithin(root, file.path)
      if (crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file.path))).digest('hex') !== file.sha256) {
        throw invalid(`Native artifact file checksum mismatch: ${file.path}`)
      }
    }
  }
  if (digest.digest('hex') !== value.digest ||
    !files.some((file) => file.path === value.executable) ||
    !files.some((file) => file.path === `${value.appRoot}/dist/cli.js`) ||
    (value.macosRegisterExecutable && !files.some((file) => file.path === value.macosRegisterExecutable)) ||
    (value.windowsServiceExecutable && !files.some((file) => file.path === value.windowsServiceExecutable))) {
    throw invalid('Native artifact manifest checksum or entry is invalid')
  }
  if (verifyFiles) {
    const actual = listFiles(root).filter((name) => name !== MANIFEST)
    const expected = new Set(files.map((file) => file.path))
    if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) {
      throw invalid(`Native artifact contains unmanaged files: ${root}`)
    }
  }
  return value
}

/**
 * 管理版本化原生产物及三平台固定服务副本。先复制、校验再提交 current；失败保留旧版本，删除前重新核对完整归属。
 * root 安装只调整新增托管资源的所有权，不递归改变已有数据目录。
 */
export class NativeArtifactStore {
  private readonly directory: string
  private readonly indexPath: string
  private readonly runtimeMetadata: GatewayRuntimeMetadataStore
  private readonly serviceDirectory: string

  constructor(dataRoot: string, profile?: string, private readonly user?: GatewaySystemdServiceUser) {
    this.directory = path.join(dataRoot, 'runtime', `native${profile ? `-${profile}` : ''}`)
    this.indexPath = path.join(this.directory, 'installations.json')
    this.runtimeMetadata = new GatewayRuntimeMetadataStore(path.join(dataRoot, 'runtime'))
    this.serviceDirectory = path.join(dataRoot, `service${profile ? `-${profile}` : ''}`)
  }

  /** 服务固定在数据根目录的 service[-profile] 下，便于按路径授权；版本目录只用于暂存与回滚。 */
  serviceExecutable(): string {
    const executable = process.platform === 'darwin' ? 'keiko.app/Contents/MacOS/keiko'
      : process.platform === 'win32' ? 'keiko.exe' : 'keiko'
    return path.join(this.serviceDirectory, executable)
  }

  /** 读取固定目录的已激活版本；内容或索引归属不匹配时拒绝替换和删除。 */
  serviceInstallation(): NativeInstallation | undefined {
    if (!fs.existsSync(this.serviceDirectory)) return undefined
    const index = this.readIndex()
    const manifest = readNativeArtifact(this.serviceDirectory)
    if (!index?.entries.includes(`${manifest.version}-${manifest.digest}`)) {
      throw invalid('Fixed native service artifact is not managed by this service')
    }
    return { root: this.serviceDirectory, manifest, executable: this.serviceExecutable() }
  }

  /**
   * 固定入口优先读取 current，保留 --no-start 的待激活版本。
   * 仅指针缺失时，从完整校验且仍有索引归属的固定副本确认版本；只读发现不修改索引。
   */
  configuredInstallation(executable: string): NativeInstallation | undefined {
    if (path.resolve(executable) !== this.serviceExecutable()) return undefined
    const current = this.readIndex()?.current
    if (current) return this.indexedInstallation(current)
    const active = this.serviceInstallation()
    if (!active) throw invalid(`Fixed native service has no configured native installation: ${this.indexPath}`)
    const installation = this.indexedInstallation(`${active.manifest.version}-${active.manifest.digest}`)
    // 固定副本和索引内版本副本都必须完整，不能选择其他暂存版本或接管未知文件。
    readNativeArtifact(installation.root)
    return installation
  }

  /**
   * 旧服务退出后复制并切换固定目录；返回是否发生替换，同版本同摘要保持目录不变。
   * 拒绝覆盖正在被 Gateway 或当前 CLI 使用的资源，复制或切换失败恢复原目录。
   */
  activateService(installation: NativeInstallation): boolean {
    const name = `${installation.manifest.version}-${installation.manifest.digest}`
    const source = this.indexedInstallation(name)
    const manifest = readNativeArtifact(source.root)
    const previous = this.serviceInstallation()
    if (previous?.manifest.digest === manifest.digest) return false
    this.assertServiceUnused()
    const temporary = path.join(this.directory, `.service-${crypto.randomUUID()}`)
    const backup = path.join(this.directory, `.service-old-${crypto.randomUUID()}`)
    let movedPrevious = false
    try {
      fs.cpSync(source.root, temporary, { recursive: true, errorOnExist: true, force: false })
      readNativeArtifact(temporary)
      // root 执行延后激活时也保留版本副本的运行用户，避免固定目录变成仅 root 可读。
      this.assignNewTree(temporary, fs.statSync(source.root))
      if (previous) {
        fs.renameSync(this.serviceDirectory, backup)
        movedPrevious = true
      }
      try { fs.renameSync(temporary, this.serviceDirectory) }
      catch (error) {
        if (movedPrevious) fs.renameSync(backup, this.serviceDirectory)
        throw error
      }
      // 已提交的新目录不因备份清理失败而回滚；旧版本仍有索引管理的完整副本。
      if (movedPrevious) {
        try { fs.rmSync(backup, { recursive: true }) }
        catch { /* 锁定的临时备份保留，不扩大删除范围。 */ }
      }
      return true
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }

  /** 恢复固定目录的旧版本；首次安装回滚只删除可确认归属且未被使用的新目录。 */
  restoreService(installation: NativeInstallation | undefined): boolean {
    if (installation) return this.activateService(installation)
    if (!this.serviceInstallation()) return false
    this.assertServiceUnused()
    fs.rmSync(this.serviceDirectory, { recursive: true })
    return true
  }

  /** 保存事务前的指针；失败时保留已准备资源，恢复旧服务的产物归属。 */
  currentName(): string | undefined {
    return this.readIndex()?.current
  }

  /** 回滚仅切换索引，不删除可能仍被服务或 CLI 使用的产物。 */
  restoreCurrent(name: string | undefined): void {
    const index = this.readIndex()
    if (!index) return
    if (name !== undefined && !index.entries.includes(name)) throw invalid('Previous native installation is missing')
    if (name === undefined) delete index.current
    else index.current = name
    this.writeIndex(index)
  }

  /** 准备可独立运行的完整副本；未提交前旧 current 保持有效。 */
  prepare(source: string): NativeInstallation {
    const manifest = readNativeArtifact(source)
    this.ensureStore()
    const index = this.readIndex()!
    const name = `${manifest.version}-${manifest.digest}`
    const target = path.join(this.directory, name)
    if (fs.existsSync(target)) {
      if (!index.entries.includes(name)) throw invalid(`Refusing to reuse an unmanaged installation: ${target}`)
      readNativeArtifact(target)
    } else {
      const temporary = path.join(this.directory, `.prepare-${crypto.randomUUID()}`)
      try {
        fs.mkdirSync(temporary, { mode: 0o700 })
        for (const file of manifest.files) {
          const destination = path.join(temporary, file.path)
          fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
          fs.copyFileSync(path.join(source, file.path), destination, fs.constants.COPYFILE_EXCL)
          if (process.platform !== 'win32') fs.chmodSync(destination, file.mode)
        }
        fs.copyFileSync(path.join(source, MANIFEST), path.join(temporary, MANIFEST))
        readNativeArtifact(temporary)
        this.assignNewTree(temporary)
        fs.renameSync(temporary, target)
        index.entries.push(name)
        try { this.writeIndex(index) }
        catch (error) {
          // 尚未更新服务引用，索引提交失败时仅移除本次新建的副本。
          fs.rmSync(target, { recursive: true, force: true })
          throw error
        }
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true })
      }
    }
    return { root: target, manifest, executable: path.join(target, manifest.executable) }
  }

  /** 服务定义已成功应用后才切换当前版本；--no-start 时保留所有旧产物。 */
  commit(installation: NativeInstallation): void {
    const index = this.readIndex()!
    const name = path.basename(installation.root)
    if (!index.entries.includes(name)) throw invalid('Native installation is not managed by this service')
    index.current = name
    this.writeIndex(index)
  }

  /** 只清理当前进程未使用且内容未改变的旧版本；锁定文件留待下次操作。 */
  cleanupOld(): void {
    const index = this.readIndex()
    if (!index?.current) return
    const runningExecutable = this.runningExecutable()
    const service = this.serviceInstallation()
    const serviceName = service && `${service.manifest.version}-${service.manifest.digest}`
    for (const name of [...index.entries]) {
      if (name === index.current || name === serviceName || isInside(path.join(this.directory, name), process.execPath) ||
        (runningExecutable && isInside(path.join(this.directory, name), runningExecutable))) continue
      if (this.removeEntry(name)) index.entries = index.entries.filter((entry) => entry !== name)
    }
    this.writeIndex(index)
  }

  /** 卸载只删除索引中可确认归属的产物；正在使用或发生变更的文件保留。 */
  removeAll(): void {
    const index = this.readIndex()
    if (!index) return
    delete index.current
    const runningExecutable = this.runningExecutable()
    let preserveAllEntries = false
    if (fs.existsSync(this.serviceDirectory)) {
      try { this.restoreService(undefined) }
      catch {
        // 修改或使用中的固定目录及其索引副本都保留，避免破坏资源归属。
        preserveAllEntries = true
      }
    }
    for (const name of [...index.entries]) {
      if (preserveAllEntries || isInside(path.join(this.directory, name), process.execPath) ||
        (runningExecutable && isInside(path.join(this.directory, name), runningExecutable))) continue
      if (this.removeEntry(name)) index.entries = index.entries.filter((entry) => entry !== name)
    }
    this.writeIndex(index)
    if (!index.entries.length && fs.readdirSync(this.directory).every((entry) => entry === path.basename(this.indexPath))) {
      fs.unlinkSync(this.indexPath)
      fs.rmdirSync(this.directory)
    }
  }

  private removeEntry(name: string): boolean {
    const directory = path.join(this.directory, name)
    try {
      if (!fs.existsSync(directory)) return true
      readNativeArtifact(directory)
      fs.rmSync(directory, { recursive: true })
      return true
    } catch {
      // Windows 可执行文件锁定或人工修改时保留目录，不扩大删除范围。
      return false
    }
  }

  /** 只解析索引中的不可变副本；实际激活前仍完整校验文件内容。 */
  private indexedInstallation(name: string): NativeInstallation {
    if (!this.readIndex()?.entries.includes(name)) throw invalid('Native installation is not managed by this service')
    const root = path.join(this.directory, name)
    const manifest = readNativeArtifact(root, false)
    if (`${manifest.version}-${manifest.digest}` !== name) throw invalid('Native installation name does not match its manifest')
    return { root, manifest, executable: path.join(root, manifest.executable) }
  }

  /** 分别报告固定入口的 CLI 与真实 Gateway 占用，过期运行记录不阻止版本切换。 */
  private assertServiceUnused(): void {
    if (isInside(this.serviceDirectory, process.execPath)) {
      throw invalid(`Fixed native service is in use by the current CLI (${process.execPath}); use the installed CLI command`)
    }
    const runtime = this.runtimeMetadata.read()
    if (runtime && isInside(this.serviceDirectory, runtime.executable) && isGatewayProcessAlive(runtime)) {
      throw invalid(`Fixed native service is in use by Gateway PID ${runtime.pid} (${runtime.executable}); stop this Gateway before updating`)
    }
  }

  /** 过期 PID 不保护旧产物；身份查询失败向上传递，避免错误清理仍在使用的资源。 */
  private runningExecutable(): string | undefined {
    const runtime = this.runtimeMetadata.read()
    return runtime && isGatewayProcessAlive(runtime) ? runtime.executable : undefined
  }

  private ensureStore(): void {
    assertRealDirectory(path.dirname(this.directory))
    if (fs.existsSync(this.directory)) {
      if (!this.readIndex()) throw invalid(`Refusing to overwrite an unmanaged native store: ${this.directory}`)
      return
    }
    fs.mkdirSync(this.directory, { mode: 0o700 })
    this.assignOwner(this.directory)
    this.writeIndex({ managedBy: STORE_MARKER, entries: [] })
  }

  private readIndex(): InstallationIndex | undefined {
    if (!fs.existsSync(this.directory)) return undefined
    assertRealDirectory(this.directory)
    if (!fs.existsSync(this.indexPath)) throw invalid(`Native installation index is missing: ${this.directory}`)
    assertRegularFile(this.indexPath)
    const index = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as InstallationIndex
    if (index.managedBy !== STORE_MARKER || !Array.isArray(index.entries) ||
      index.entries.some((name) => typeof name !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?-[a-f0-9]{64}$/.test(name)) ||
      new Set(index.entries).size !== index.entries.length ||
      (index.current !== undefined && !index.entries.includes(index.current))) {
      throw invalid(`Native installation index is invalid: ${this.indexPath}`)
    }
    return index
  }

  /** 索引原子提交保留运行用户归属，root 执行启动、回滚或清理时不改变已有索引的所有权。 */
  private writeIndex(index: InstallationIndex): void {
    const temporary = `${this.indexPath}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(index, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      const owner = this.user ?? (fs.existsSync(this.indexPath) ? fs.statSync(this.indexPath) : undefined)
      this.assignOwner(temporary, owner)
      fs.renameSync(temporary, this.indexPath)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }

  private assignNewTree(directory: string, owner: Pick<GatewaySystemdServiceUser, 'uid' | 'gid'> | undefined = this.user): void {
    this.assignOwner(directory, owner)
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory()) this.assignNewTree(target, owner)
      else this.assignOwner(target, owner)
    }
  }

  private assignOwner(target: string, owner: Pick<GatewaySystemdServiceUser, 'uid' | 'gid'> | undefined = this.user): void {
    if (owner && process.platform === 'linux' && process.geteuid?.() === 0) {
      fs.chownSync(target, owner.uid, owner.gid)
    }
  }
}

function assertRelativePath(value: string): void {
  if (typeof value !== 'string' || !value || value.includes('\\') ||
    /[\u0000-\u001f\u007f:]/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw invalid('Native artifact path must be a safe relative path')
  }
}

function assertFileWithin(root: string, relative: string): void {
  const parts = relative.split('/')
  for (let index = 1; index < parts.length; index++) assertRealDirectory(path.join(root, ...parts.slice(0, index)))
  assertRegularFile(path.join(root, relative))
}

function assertRealDirectory(directory: string): void {
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid(`Expected a real directory: ${directory}`)
}

function assertRegularFile(file: string): void {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalid(`Expected a regular file: ${file}`)
}

function listFiles(directory: string, prefix = ''): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...listFiles(path.join(directory, entry.name), relative))
    else {
      if (!entry.isFile() || entry.isSymbolicLink()) throw invalid(`Unmanaged file in native artifact: ${relative}`)
      files.push(relative)
    }
  }
  return files
}

function isInside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function invalid(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: GATEWAY_ERROR_CODES.GATEWAY_SERVICE_INVALID })
}
