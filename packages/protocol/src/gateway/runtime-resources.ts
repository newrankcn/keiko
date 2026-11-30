import type { KeikoDistributionTarget, KeikoDistributionFile } from './distribution.js'

/** 普通 npm 与完整包共用的 rg 来源；摘要来自官方发行归档，不由运行时解析 latest。 */
export const KEIKO_RIPGREP_VERSION = '15.1.0'
export const KEIKO_RIPGREP_TARGETS: Record<KeikoDistributionTarget, readonly [string, 'tar.gz' | 'zip', string]> = {
  'darwin-arm64': ['aarch64-apple-darwin', 'tar.gz', '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715'],
  'darwin-x64': ['x86_64-apple-darwin', 'tar.gz', '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', 'tar.gz', '2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e'],
  'linux-x64': ['x86_64-unknown-linux-musl', 'tar.gz', '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599'],
  'win32-arm64': ['aarch64-pc-windows-msvc', 'zip', '00d931fb5237c9696ca49308818edb76d8eb6fc132761cb2a1bd616b2df02f8e'],
  'win32-x64': ['x86_64-pc-windows-msvc', 'zip', '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a'],
}

/** 不含业务配置的预检结果；工具来源及绝对路径可用于服务定义，不含凭据。 */
export interface GatewayPreparedResources {
  target: KeikoDistributionTarget
  node: { path: string; version: string }
  sqlite: { version: string }
  ripgrep: { path: string; version: string; source: 'explicit' | 'managed' | 'path' | 'bundle' }
}

/** 显式准备的本地工具描述；文件集合和上游摘要共同约束复用，不写入业务数据库。 */
export interface KeikoManagedRipgrep {
  schemaVersion: 1
  tool: 'ripgrep'
  version: string
  target: KeikoDistributionTarget
  archiveSha256: string
  files: KeikoDistributionFile[]
}
