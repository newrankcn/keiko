import type { ExtensionPermission } from './common.js'

/** registry 包规范、本地目录、标准 .tgz 或 HTTP(S) 归档直链。由宿主跳过作者脚本并固定产物。 */
export type ExtensionSource = { kind: 'registry'; spec: string } | { kind: 'local'; path: string } | { kind: 'url'; url: string }
/** 每个实际安装节点固定标准包工具给出的精确版本和 SRI，路径仅指安装树内。 */
export interface ExtensionDependency {
  path: string
  name: string
  version: string
  integrity: string
  resolved: string
}
/** 包来源及依赖完整性随安装控制记录保存，不作为期望配置的一部分。 */
export interface ExtensionInstallation {
  source: ExtensionSource
  packageIntegrity: string
  dependencies: ExtensionDependency[]
  approvedPermissions: ExtensionPermission[]
}
