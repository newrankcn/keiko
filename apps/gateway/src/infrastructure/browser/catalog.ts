import type { BrowserDownloadSource } from '@keiko/protocol/gateway'

/** 标准系统安装路径下 Google Chrome 在候选列表中的稳定 ID。 */
export const STANDARD_CHROME_CANDIDATE_ID = 'chrome'

/** Linux x64 标准安装后的 Google Chrome 真实可执行文件路径。 */
export const STANDARD_CHROME_EXECUTABLE = '/opt/google/chrome/chrome'

/** Linux x64 标准安装后的 Selkies 可执行文件路径。 */
export const STANDARD_SELKIES_EXECUTABLE = '/usr/local/bin/selkies'

/** 标准安装 Chrome `.deb` 时随 APT 一并补齐的宿主配套依赖（策略隔离、字体、证书与 Wayland）。 */
export const STANDARD_CHROME_COMPANION_PACKAGES = [
  'bubblewrap',
  'fontconfig',
  'fonts-noto-cjk',
  'ca-certificates',
  'libwayland-client0',
] as const

/** 旧版私有目录安装托管浏览器在候选列表中的稳定 ID（用于历史偏好与残留清理）。 */
export const MANAGED_BROWSER_CANDIDATE_ID = 'managed-chrome'

/** Linux 正式版使用浏览器四段版本号，Debian 修订号仅出现在包名中。 */
export const MANAGED_BROWSER_VERSION = '159.0.8154.58'

/** 镜像和 Google 软件仓库都按完整文件名获取同一份固定版本的 DEB。 */
export const MANAGED_BROWSER_DOWNLOAD_SOURCES: Readonly<Record<BrowserDownloadSource, string>> = {
  china: 'https://niop-github-obj.newrank.cn/keiko/mirror/chrome',
  global: 'https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable',
}

/** Selkies 的 glibc x86_64 单文件发行版，包含原生 Wayland 合成器。 */
export const SELKIES_ARTIFACT = {
  version: '2.3.0',
  archiveName: 'selkies-2.3.0-x86_64',
  size: 93572319,
  sha256: '85fa03b4a5002ce2d03c5abde7e10577289ac3318d9fbde3750cd3d3b6dd396f',
} as const

const SELKIES_DOWNLOAD_SOURCES: Readonly<Record<BrowserDownloadSource, string>> = {
  china: 'https://niop-github-obj.newrank.cn/keiko/mirror/selkies',
  global: 'https://github.com/selkies-project/selkies/releases/download/' + SELKIES_ARTIFACT.version,
}

/** 显示组件沿用本次浏览器安装的下载源，显式镜像根优先于预设源。 */
export function resolveSelkiesDownloadUrl(source: BrowserDownloadSource, customBaseUrl?: string): string {
  const root = customBaseUrl ?? SELKIES_DOWNLOAD_SOURCES[source]
  return root.replace(/\/+$/, '') + '/' + SELKIES_ARTIFACT.archiveName
}

/** 单个平台锁定的内置托管浏览器归档清单。 */
export interface ManagedBrowserArtifact {
  readonly version: string
  readonly platform: 'linux64'
  readonly archiveName: string
  readonly relativeExecutable: string
  readonly size: number
  readonly sha256: string
}

const LINUX_X64_ARTIFACT: ManagedBrowserArtifact = {
  version: MANAGED_BROWSER_VERSION,
  platform: 'linux64',
  archiveName: `google-chrome-stable_${MANAGED_BROWSER_VERSION}-1_amd64.deb`,
  relativeExecutable: 'opt/google/chrome/chrome',
  size: 151925020,
  sha256: '5ab9d93f3a84a2b1d9b5f40ef0561a5f67a242c073988054654f97ba2fa98e9a',
}

/** 仅向支持实际启动与画面采集的 Linux x64 Gateway 提供安装目标。 */
export function resolveManagedBrowserCatalogTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ManagedBrowserArtifact | null {
  return platform === 'linux' && arch === 'x64' ? LINUX_X64_ARTIFACT : null
}

/** 拼接锁定版本的完整下载地址；配置了 customBaseUrl 时优先覆盖预设源。 */
export function resolveManagedBrowserDownloadUrl(
  artifact: ManagedBrowserArtifact,
  source: BrowserDownloadSource,
  customBaseUrl?: string,
): string {
  const base = (customBaseUrl ?? MANAGED_BROWSER_DOWNLOAD_SOURCES[source]).replace(/\/+$/, '')
  return `${base}/${artifact.archiveName}`
}
