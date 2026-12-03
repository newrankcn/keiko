import type { KeikoRelease } from './release.js'
import type { KeikoDesktopHostRuntime } from './desktop.js'

/** 官方预置发行源；默认使用 GitHub Releases，国内环境可切换至 Newrank 阿里云 OSS 镜像。 */
export const KEIKO_DISTRIBUTION_SOURCES = {
  github: 'https://github.com/newrankcn/keiko/releases/',
  newrankcn: 'https://niop-github-obj.newrank.cn/keiko/releases/',
} as const

/** 官方预置发行源标识列表。 */
export const KEIKO_DISTRIBUTION_SOURCE_IDS = ['github', 'newrankcn'] as const
export type KeikoDistributionSourceId = typeof KEIKO_DISTRIBUTION_SOURCE_IDS[number]

/** 默认发行源（GitHub Releases）；仍支持通过显式配置切换到任意兼容静态 HTTPS 目录根。 */
export const DEFAULT_KEIKO_DISTRIBUTION_SOURCE = KEIKO_DISTRIBUTION_SOURCES.github

/** 判断给定值是否为受控的官方预置发行源标识。 */
export function isKeikoDistributionSourceId(value: unknown): value is KeikoDistributionSourceId {
  return typeof value === 'string' && (KEIKO_DISTRIBUTION_SOURCE_IDS as readonly string[]).includes(value)
}

/**
 * 将发行源参数解析为规范地址：命中官方预设名（`github` / `newrankcn`）时映射为对应 HTTPS 根，
 * 其余值原样返回，交由调用方按 HTTPS URL 规则校验。
 */
export function resolveKeikoDistributionSource(value: string): string {
  return isKeikoDistributionSourceId(value) ? KEIKO_DISTRIBUTION_SOURCES[value] : value
}

/**
 * 反查指定发行源 URL 对应的官方预置源标识；规范化尾部斜杠后按精确 URL 匹配，
 * 自定义第三方镜像或非法 URL 返回 `undefined`。
 */
export function identifyKeikoDistributionSource(source: string): KeikoDistributionSourceId | undefined {
  let normalized: string
  try {
    const url = new URL(source)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined
    normalized = `${url.href.replace(/\/+$/, '')}/`
  } catch {
    return undefined
  }
  for (const id of KEIKO_DISTRIBUTION_SOURCE_IDS) {
    if (KEIKO_DISTRIBUTION_SOURCES[id] === normalized) return id
  }
  return undefined
}

/** 服务和桌面发行共同使用的目标；Linux 仅支持 glibc。 */
export const KEIKO_DISTRIBUTION_TARGETS = [
  'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64',
] as const
export type KeikoDistributionTarget = typeof KEIKO_DISTRIBUTION_TARGETS[number]

/** 按已校验的完整版本和目标生成下载目录；同平台的桌面与服务产物共用版本目录。 */
export function keikoDistributionDirectory(version: string, target: KeikoDistributionTarget): string {
  return `${target}/${version}`
}

/** GitHub Releases 扁平资产定位；供客户端下载映射与发布导出脚本共用，避免两端命名漂移。 */
export interface KeikoGitHubReleaseAsset {
  tag: string
  assetName: string
}

/**
 * 判断下载源是否为标准 GitHub Releases 根地址（`https://github.com/<owner>/<repo>/releases/`）。
 * 不接受凭据、查询参数、片段或相对路径穿越段。
 */
export function isGitHubReleasesDistributionSource(source: string): boolean {
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false
  if (url.hostname.toLowerCase() !== 'github.com') return false
  const segments = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
  if (segments.length !== 3 || segments[2] !== 'releases') return false
  return segments.slice(0, 2).every((segment) =>
    /^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..')
}

/**
 * 将规范逻辑对象路径映射为 GitHub Releases 的 `(tag, assetName)` 扁平定位。
 * - `install.sh` / `install.ps1` → `channels/<name>`
 * - `<target>/channels/<channel>.json` → `channels/channel-<target>-<channel>.json`
 * - `<target>/<version>/manifest.json` → `v<version>/manifest-<target>.json`
 * - `<target>/<version>/SHA256SUMS` → `v<version>/SHA256SUMS-<target>`
 * - `<target>/<version>/<filename>` → `v<version>/<filename>`
 * @throws Error 当路径不符合已知发行对象约定或包含非法字符。
 */
export function resolveGitHubReleasesAsset(relative: string): KeikoGitHubReleaseAsset {
  if (!relative || /[\\:%?#\u0000-\u0020\u007f]/.test(relative)) {
    throw new Error(`Invalid distribution object path: ${relative}`)
  }
  const parts = relative.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid distribution object path: ${relative}`)
  }
  if (parts.length === 1 && (parts[0] === 'install.sh' || parts[0] === 'install.ps1')) {
    return { tag: 'channels', assetName: parts[0] }
  }
  if (parts.length === 3 && (KEIKO_DISTRIBUTION_TARGETS as readonly string[]).includes(parts[0]!)) {
    const [target, second, filename] = parts as [KeikoDistributionTarget, string, string]
    if (second === 'channels' && /^[A-Za-z][A-Za-z0-9._-]{0,127}\.json$/.test(filename)) {
      return { tag: 'channels', assetName: `channel-${target}-${filename}` }
    }
    if (isKeikoDistributionVersion(second) && isKeikoDistributionPath(relative)) {
      if (filename === 'manifest.json') return { tag: `v${second}`, assetName: `manifest-${target}.json` }
      if (filename === 'SHA256SUMS') return { tag: `v${second}`, assetName: `SHA256SUMS-${target}` }
      return { tag: `v${second}`, assetName: filename }
    }
  }
  throw new Error(`Unsupported GitHub Releases distribution path: ${relative}`)
}

/**
 * 解析发行对象最终 HTTPS 下载地址：
 * - GitHub Releases 根自动映射为扁平资产直链 `download/<tag>/<assetName>`；
 * - 其余 HTTPS 静态目录根保持原 `<source><relative>` 嵌套路径协议，向后兼容自建镜像。
 * @throws Error 当 `source` 非无凭据 HTTPS 根或 `relative` 越界。
 */
export function resolveKeikoDistributionUrl(source: string, relative: string): string {
  let rootUrl: URL
  try {
    rootUrl = new URL(source)
  } catch {
    throw new Error('Distribution source must be a valid HTTPS URL')
  }
  if (rootUrl.protocol !== 'https:' || rootUrl.username || rootUrl.password || rootUrl.search || rootUrl.hash) {
    throw new Error('Distribution source must be an HTTPS URL without credentials, query or fragment')
  }
  const root = `${rootUrl.href.replace(/\/+$/, '')}/`
  if (!relative || /[\\:%?#\u0000-\u0020\u007f]/.test(relative) ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Invalid distribution object path')
  }
  if (isGitHubReleasesDistributionSource(root)) {
    const { tag, assetName } = resolveGitHubReleasesAsset(relative)
    return `${root}download/${tag}/${assetName}`
  }
  return new URL(relative, root).href
}

/** 依赖的锁定身份；peer 解析保留在 id 和依赖边中，平台约束不由宿主安装结果推断。 */
export interface KeikoLockedDependency {
  name: string
  version: string
  resolution: { integrity?: string; tarball?: string; workspace?: string }
  dependencies: Record<string, string>
  optionalDependencies: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  /** 内嵌包由父归档完整性摘要固定，不再向 registry 单独解析。 */
  bundledDependencies?: string[]
  os?: string[]
  cpu?: string[]
  libc?: string[]
}

/** 同一次业务构建导出的生产闭包；只记录来源、锁定图与六包摘要，不含认证和本机绝对路径。 */
export interface KeikoDependencySnapshot {
  schemaVersion: 1
  serviceVersion: string
  sourceSha256: string
  lockfileSha256: string
  registry: string
  root: string
  businessPackages: { name: string; sha256: string }[]
  packages: Record<string, KeikoLockedDependency>
}

/** 文件完整性条目；路径相对完整包根，禁止链接与特殊文件。 */
export interface KeikoDistributionFile {
  path: string
  sha256: string
  size: number
  mode: number
}

/** 独立协调器副本的来源版本与最小可执行文件集合，供协调器核对原操作。 */
export interface KeikoUpdateWorkerManifest {
  schemaVersion: 1
  kind: 'update-worker'
  serviceVersion: string
  appVersion?: string
  target: KeikoDistributionTarget
  nodeVersion: string
  node: KeikoDistributionFile
  entry: KeikoDistributionFile
  windowsServiceLauncher?: KeikoDistributionFile
}

/** 完整服务包内描述；自身不进入 files，避免循环摘要，不代表已安装或已注册服务。 */
export interface KeikoServiceBundleManifest {
  schemaVersion: 1
  kind: 'service'
  serviceVersion: string
  target: KeikoDistributionTarget
  sourceSha256: string
  businessSha256: string
  dependencySnapshotSha256: string
  controlProtocol: { minimum: number; maximum: number }
  node: { version: string; path: string; archiveSha256: string }
  ripgrep: { version: string; path: string; archiveSha256: string }
  cli: string
  windowsServiceLauncher?: string
  files: KeikoDistributionFile[]
}

/** OSS 版本清单中的最终完整产物；对象路径相对下载根，客户端不按任意 URL 执行安装。 */
export interface KeikoDistributionArtifact {
  path: string
  size: number
  sha256: string
  purpose: ('install' | 'update')[]
}

/** 平台版本清单中的产品条目；桌面应用版本与随附服务版本分别追溯。 */
export interface KeikoDistributionManifest {
  schemaVersion: 1
  kind: 'service' | 'desktop'
  serviceVersion: string
  appVersion?: string
  /** 桌面宿主与打包源码身份；服务发行省略。 */
  hostSourceSha256?: string
  hostRuntime?: KeikoDesktopHostRuntime
  /** Windows 桌面宿主/.NET 文件清单摘要，绑定完整安装器解出的运行环境。 */
  hostFilesSha256?: string
  target: KeikoDistributionTarget
  sourceSha256: string
  businessSha256: string
  dependencySnapshotSha256: string
  controlProtocol: { minimum: number; maximum: number }
  node: { version: string; archiveSha256: string }
  ripgrep: { version: string; archiveSha256: string }
  artifacts: KeikoDistributionArtifact[]
  releaseNotes?: KeikoRelease
  /** 声明实际产物的签名状态；未配置签名工具时必须明确为 unsigned。 */
  signing: { status: 'unsigned' | 'signed'; identitySha256?: string; certificateSha256?: string }
  /** 随完整包交付的第三方许可位置说明。 */
  licenses: string
}

/** 同平台同版本的统一发行清单；只包含实际完成的产品，Linux 不包含桌面条目。 */
export interface KeikoDistributionVersionManifest {
  schemaVersion: 2
  target: KeikoDistributionTarget
  version: string
  service?: KeikoDistributionManifest
  desktop?: KeikoDistributionManifest
}

/** 单个产品的渠道指针；摘要绑定整个版本清单，桌面另保留随附服务版本。 */
export interface KeikoDistributionChannelEntry {
  serviceVersion: string
  appVersion?: string
  manifest: { path: string; sha256: string }
}

/** 同平台共用渠道文件；服务和桌面分别推进版本，选定后不重新解析渠道。 */
export interface KeikoDistributionChannel {
  schemaVersion: 2
  channel: string
  target: KeikoDistributionTarget
  service?: KeikoDistributionChannelEntry
  desktop?: KeikoDistributionChannelEntry
}

/** 已固定的产品候选；manifest 是产品条目，manifestPath / manifestSha256 绑定整份统一清单。 */
export interface KeikoSelectedDistribution {
  source: string
  channel: string
  manifest: KeikoDistributionManifest
  manifestPath: string
  manifestSha256: string
}

/** 校验发行路径，统一拒绝本机路径、父目录、编码逃逸与 Windows 特殊命名。 */
export function isKeikoDistributionPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !/[\\:%<>"|?*\u0000-\u001f\u007f]/.test(value) && value.split('/').every((part) =>
      part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

/** 运行前校验包内格式；文件内容与实际平台由宿主另行核对，未知格式拒绝执行。 */
export function isKeikoServiceBundleManifest(value: unknown): value is KeikoServiceBundleManifest {
  if (!value || typeof value !== 'object') return false
  const record = value as KeikoServiceBundleManifest
  const digest = (item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)
  const runtime = (item: KeikoServiceBundleManifest['node'] | undefined) => item &&
    typeof item.version === 'string' && /^\d+\.\d+\.\d+$/.test(item.version) &&
    isKeikoDistributionPath(item.path) && digest(item.archiveSha256)
  return record.schemaVersion === 1 && record.kind === 'service' &&
    typeof record.serviceVersion === 'string' && record.serviceVersion.length > 0 &&
    KEIKO_DISTRIBUTION_TARGETS.includes(record.target) &&
    digest(record.sourceSha256) && digest(record.businessSha256) && digest(record.dependencySnapshotSha256) &&
    Boolean(runtime(record.node)) && Boolean(runtime(record.ripgrep)) &&
    record.node.path === (record.target.startsWith('win32-') ? 'runtime/node.exe' : 'runtime/bin/node') &&
    record.ripgrep.path === `app/native-tools/ripgrep/${record.target.startsWith('win32-') ? 'rg.exe' : 'rg'}` &&
    record.cli === 'app/dist/cli.js' &&
    (record.target.startsWith('win32-') ? record.windowsServiceLauncher === 'bin/keiko-service.exe' : record.windowsServiceLauncher === undefined) &&
    record.controlProtocol?.minimum === 1 && record.controlProtocol.maximum === 1 &&
    Array.isArray(record.files) && record.files.length > 0 && record.files.every((file) => file &&
      isKeikoDistributionPath(file.path) && file.path !== 'keiko-service.json' && digest(file.sha256) &&
      Number.isSafeInteger(file.size) && file.size >= 0 && [0o644, 0o755].includes(file.mode)) &&
    new Set(record.files.map((file) => file.path.toLowerCase())).size === record.files.length
}

/** 发行目录只能使用完整版本，排除范围、路径片段及构建元数据。 */
export function isKeikoDistributionVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value)
  return Boolean(match && match.slice(1, 4).every((part) => Number.isSafeInteger(Number(part))) &&
    !match[4]?.split('.').some((part) => /^0\d+$/.test(part)))
}

/** 验证来自下载源的版本清单；路径必须属于该产品/版本/目标，未知协议拒绝安装。 */
export function isKeikoDistributionManifest(value: unknown): value is KeikoDistributionManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as KeikoDistributionManifest
  const digest = (entry: unknown) => typeof entry === 'string' && /^[a-f0-9]{64}$/.test(entry)
  const runtime = (entry: KeikoDistributionManifest['node'] | undefined) => entry &&
    typeof entry.version === 'string' && /^\d+\.\d+\.\d+$/.test(entry.version) && digest(entry.archiveSha256)
  const hostRuntime = item.hostRuntime
  const validHost = typeof item.target === 'string' && item.target.startsWith('win32-')
    ? hostRuntime?.kind === 'dotnet' && typeof hostRuntime.version === 'string' && /^\d+\.\d+\.\d+$/.test(hostRuntime.version)
    : hostRuntime?.kind === 'system' && typeof hostRuntime.minimumSystemVersion === 'string' && /^\d+\.\d+\.\d+$/.test(hostRuntime.minimumSystemVersion)
  if (item.schemaVersion !== 1 || !['service', 'desktop'].includes(item.kind) || !isKeikoDistributionVersion(item.serviceVersion) ||
    !KEIKO_DISTRIBUTION_TARGETS.includes(item.target) || item.controlProtocol?.minimum !== 1 || item.controlProtocol.maximum !== 1 ||
    !digest(item.sourceSha256) || !digest(item.businessSha256) || !digest(item.dependencySnapshotSha256) ||
    !runtime(item.node) || !runtime(item.ripgrep) || !['unsigned', 'signed'].includes(item.signing?.status) ||
    (item.signing.status === 'signed' ? !digest(item.signing.identitySha256) : item.signing.identitySha256 !== undefined) ||
    (item.signing.certificateSha256 !== undefined && !digest(item.signing.certificateSha256)) ||
    (item.kind === 'desktop' && item.signing.status === 'signed' && !digest(item.signing.certificateSha256)) ||
    (item.signing.status === 'unsigned' && item.signing.certificateSha256 !== undefined) ||
    (item.kind === 'desktop' && item.target?.startsWith('win32-') ? !digest(item.hostFilesSha256) : item.hostFilesSha256 !== undefined) ||
    typeof item.licenses !== 'string' || !item.licenses.trim() || item.licenses.length > 2048 ||
    (item.kind === 'desktop' ? !isKeikoDistributionVersion(item.appVersion) || !digest(item.hostSourceSha256) || !validHost || item.target.startsWith('linux-')
      : item.appVersion !== undefined || item.hostSourceSha256 !== undefined || item.hostRuntime !== undefined) ||
    !Array.isArray(item.artifacts) || !item.artifacts.length || item.artifacts.length > 4) return false
  const prefix = `${keikoDistributionDirectory(item.kind === 'desktop' ? item.appVersion! : item.serviceVersion, item.target)}/`
  return item.artifacts.every((artifact) => artifact && isKeikoDistributionPath(artifact.path) && artifact.path.startsWith(prefix) &&
    !artifact.path.slice(prefix.length).includes('/') && !['manifest.json', 'SHA256SUMS'].includes(artifact.path.slice(prefix.length)) &&
    digest(artifact.sha256) && Number.isSafeInteger(artifact.size) && artifact.size > 0 && artifact.size <= 2 * 1024 ** 3 &&
    Array.isArray(artifact.purpose) && artifact.purpose.length > 0 && new Set(artifact.purpose).size === artifact.purpose.length &&
    artifact.purpose.every((purpose) => purpose === 'install' || purpose === 'update')) &&
    new Set(item.artifacts.map((artifact) => artifact.path.toLowerCase())).size === item.artifacts.length &&
    (item.kind !== 'service' || item.artifacts.length === 1 && item.artifacts[0]!.path ===
      `${prefix}keiko-${item.serviceVersion}-${item.target}.${item.target.startsWith('win32-') ? 'zip' : 'tar.gz'}`)
}

/** 校验统一清单及产品归属；所有产物必须位于同一平台版本目录，且文件名不能冲突。 */
export function isKeikoDistributionVersionManifest(value: unknown): value is KeikoDistributionVersionManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as KeikoDistributionVersionManifest
  if (item.schemaVersion !== 2 || !KEIKO_DISTRIBUTION_TARGETS.includes(item.target) || !isKeikoDistributionVersion(item.version) ||
    !item.service && !item.desktop) return false
  const paths: string[] = []
  for (const kind of ['service', 'desktop'] as const) {
    const entry = item[kind]
    if (entry === undefined) continue
    if (!isKeikoDistributionManifest(entry) || entry.kind !== kind || entry.target !== item.target ||
      (kind === 'desktop' ? entry.appVersion : entry.serviceVersion) !== item.version) return false
    paths.push(...entry.artifacts.map((artifact) => artifact.path.toLowerCase()))
  }
  return new Set(paths).size === paths.length
}

/** 渠道只用于发现已完成发行；两个产品分别绑定本平台的完整版本清单及摘要。 */
export function isKeikoDistributionChannel(value: unknown): value is KeikoDistributionChannel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as KeikoDistributionChannel
  if (item.schemaVersion !== 2 || typeof item.channel !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(item.channel) ||
    !KEIKO_DISTRIBUTION_TARGETS.includes(item.target) || !item.service && !item.desktop) return false
  return (['service', 'desktop'] as const).every((kind) => {
    const entry = item[kind]
    return entry === undefined || Boolean(entry && isKeikoDistributionVersion(entry.serviceVersion) &&
      (kind === 'desktop' ? isKeikoDistributionVersion(entry.appVersion) && !item.target.startsWith('linux-') : entry.appVersion === undefined) &&
      entry.manifest?.path === `${keikoDistributionDirectory(kind === 'desktop' ? entry.appVersion! : entry.serviceVersion, item.target)}/manifest.json` &&
      typeof entry.manifest.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.manifest.sha256))
  })
}

/** 只检查目标原生格式及 CPU，不执行文件；用于构建和客户端安装的同一架构核验。 */
export function isKeikoDistributionBinary(bytes: Uint8Array, target: KeikoDistributionTarget): boolean {
  const [platform, arch] = target.split('-')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (platform === 'linux' && bytes.length >= 20 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return bytes[4] === 2 && bytes[5] === 1 && view.getUint16(18, true) === (arch === 'x64' ? 62 : 183)
  }
  if (platform === 'darwin' && bytes.length >= 8 && view.getUint32(0, true) === 0xfeedfacf) {
    return view.getUint32(4, true) === (arch === 'x64' ? 0x01000007 : 0x0100000c)
  }
  if (platform === 'win32' && bytes.length >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const offset = view.getUint32(0x3c, true)
    return offset + 6 <= bytes.length && view.getUint32(offset, true) === 0x00004550 &&
      view.getUint16(offset + 4, true) === (arch === 'x64' ? 0x8664 : 0xaa64)
  }
  return false
}
