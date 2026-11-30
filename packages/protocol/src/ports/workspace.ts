import type { AccessMode } from '../domain/agent.js'
import type { ResourceAccessSnapshot } from '../domain/workspace.js'

/** Pi Runtime 解析工作目录和校验资源快照所需的最小端口。 */
export interface WorkspaceResolver {
  /** 返回当前宿主强制排除的规范化目录。 */
  getExcludedRoots(): readonly string[]
  /** 为所选工作目录生成自动访问范围与排除根，内置工作区和独立工作树仅豁免所选子树。 */
  getResourceAccessScope(workingDirectory?: string): Required<Pick<ResourceAccessSnapshot, 'allowedRoots' | 'excludedRoots'>>
  /** 确认历史 Run 的自动访问目录仍有效，且未进入当前宿主排除范围。 */
  validateResourceAccessSnapshot(
    allowedRoots: readonly string[],
    excludedRoots?: readonly string[],
  ): void
  /** 校验并规范化实际工作目录；不限制磁盘或父目录，Auto access 仍排除宿主敏感目录。 */
  resolveWorkingDirectory(directory: string, mode?: AccessMode): string
}
