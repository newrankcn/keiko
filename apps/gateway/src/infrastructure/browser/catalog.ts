import type { BrowserDownloadSource } from '@keiko/protocol/gateway'

/** 内置在线安装托管浏览器在候选列表中的稳定 ID。 */
export const MANAGED_BROWSER_CANDIDATE_ID = 'managed-chrome'

/** 锁定的 Chrome for Testing Stable 版本号（与正式版 Chrome 同内核同版本，无后台静默升级）。 */
export const MANAGED_BROWSER_VERSION = '159.0.8154.59'

/** 预设下载源根地址；china（国内镜像）与 global（Google 官方）共用同一相对路径布局。 */
export const MANAGED_BROWSER_DOWNLOAD_SOURCES: Readonly<Record<BrowserDownloadSource, string>> = {
  china: 'https://cdn.npmmirror.com/binaries/chrome-for-testing',
  global: 'https://storage.googleapis.com/chrome-for-testing-public',
}

/** 单个平台锁定的内置托管浏览器归档清单。 */
export interface ManagedBrowserArtifact {
  readonly version: string
  readonly platform: 'linux64' | 'mac-arm64'
  readonly archiveName: string
  readonly relativeExecutable: string
  readonly size: number
  readonly sha256: string
}

const MANAGED_BROWSER_ARTIFACTS: Readonly<Record<string, ManagedBrowserArtifact>> = {
  'linux-x64': {
    version: MANAGED_BROWSER_VERSION,
    platform: 'linux64',
    archiveName: 'chrome-linux64.zip',
    relativeExecutable: 'chrome-linux64/chrome',
    size: 208943154,
    sha256: '90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423',
  },
  'darwin-arm64': {
    version: MANAGED_BROWSER_VERSION,
    platform: 'mac-arm64',
    archiveName: 'chrome-mac-arm64.zip',
    relativeExecutable: 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    size: 201375010,
    sha256: 'f5ee4cd641f1c3b0b15ec3f5126881fc08a9bf61a35c84b869379c842b6da0b4',
  },
}

/** 根据宿主平台与架构解析当前支持的内置托管浏览器归档；未支持组合返回 null。 */
export function resolveManagedBrowserCatalogTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ManagedBrowserArtifact | null {
  return MANAGED_BROWSER_ARTIFACTS[`${platform}-${arch}`] ?? null
}

/** 拼接锁定版本的完整下载地址；配置了 customBaseUrl 时优先覆盖预设源。 */
export function resolveManagedBrowserDownloadUrl(
  artifact: ManagedBrowserArtifact,
  source: BrowserDownloadSource,
  customBaseUrl?: string,
): string {
  const base = (customBaseUrl ?? MANAGED_BROWSER_DOWNLOAD_SOURCES[source]).replace(/\/+$/, '')
  return `${base}/${artifact.version}/${artifact.platform}/${artifact.archiveName}`
}
