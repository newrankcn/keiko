import fs from 'node:fs'
import path from 'node:path'
import type {
  AccessMode,
  ResourceAccessSnapshot,
  WorkspaceResolver,
} from '@keiko/protocol'

/** WorkspaceService 的宿主敏感目录排除；所有路径在使用时解析为真实路径。 */
export interface WorkspaceServiceOptions {
  /** Auto access 下禁止访问的宿主敏感目录。 */
  excludedRoots?: readonly string[]
  /** 宿主数据目录下的专用工作区根；所选子目录仅获自身范围，父级排除仍用于其他 Run。 */
  managedWorkspaceRoot?: string
  /** 独立 Git 工作树存储根；与工作区目录并列，Auto access 只豁免当前选中目录。 */
  managedWorktreeRoot?: string
}

/** 校验工作目录有效性、资源快照及宿主敏感目录排除。 */
export class WorkspaceService implements WorkspaceResolver {
  private readonly excludedRoots: string[]
  private readonly managedDirectoryRoots: readonly string[]

  constructor(options: WorkspaceServiceOptions = {}) {
    this.excludedRoots = [...(options.excludedRoots ?? [])]
    this.managedDirectoryRoots = [options.managedWorkspaceRoot, options.managedWorktreeRoot]
      .filter((root): root is string => root !== undefined)
  }

  /** 返回必须从资源访问范围中排除的宿主敏感目录。 */
  getExcludedRoots(): readonly string[] {
    return this.excludedRoots.flatMap((root) => {
      try {
        return [fs.realpathSync(root)]
      } catch {
        try {
          return [path.join(fs.realpathSync(path.dirname(root)), path.basename(root))]
        } catch {
          return []
        }
      }
    })
  }

  /** 同一次判断中生成所选目录的自动访问范围与内置工作区、工作树排除例外。 */
  getResourceAccessScope(workingDirectory?: string): Required<Pick<ResourceAccessSnapshot, 'allowedRoots' | 'excludedRoots'>> {
    const excludedRoots = this.getExcludedRoots()
    const managedRoot = workingDirectory ? this.getManagedDirectoryRoot(workingDirectory) : undefined
    if (managedRoot && workingDirectory) {
      return {
        allowedRoots: [workingDirectory],
        excludedRoots: excludedRoots.filter((root) => root !== path.dirname(managedRoot)),
      }
    }
    return { allowedRoots: workingDirectory ? [workingDirectory] : [], excludedRoots }
  }

  /**
   * 校验历史 Run 自动访问目录仍有效；真实目录被重定向或进入敏感目录排除范围时拒绝恢复。
   */
  validateResourceAccessSnapshot(
    allowedRoots: readonly string[],
    excludedRoots: readonly string[] = [],
  ): void {
    if (allowedRoots.length === 0) return
    const snapshotAllowedRoots = allowedRoots.map(resolveExistingDirectory)
    const snapshotExcludedRoots = excludedRoots.flatMap((root) => {
      try {
        return [fs.realpathSync(root)]
      } catch {
        return []
      }
    })

    for (const root of snapshotAllowedRoots) {
      const currentExcludedRoots = this.getResourceAccessScope(root).excludedRoots
      if (currentExcludedRoots.some((excluded) => isPathWithin(excluded, root))) {
        throw resourceAccessChanged(`Authorized root is now excluded: ${root}`)
      }
      for (const excluded of currentExcludedRoots) {
        const intersectsSnapshot = isPathWithin(root, excluded) || isPathWithin(excluded, root)
        const alreadyExcluded = snapshotExcludedRoots.some((snapshotRoot) => isPathWithin(snapshotRoot, excluded))
        if (intersectsSnapshot && !alreadyExcluded) {
          throw resourceAccessChanged(`Run snapshot does not include current exclusion: ${excluded}`)
        }
      }
    }
  }

  /**
   * 校验并规范化单次 Run 选择的工作目录，缺失时拒绝且不隐式重建。
   * 接受任意磁盘上的真实目录；Auto access 仍排除宿主敏感目录。
   */
  resolveWorkingDirectory(directory: string, mode: AccessMode = 'auto'): string {
    if (!path.isAbsolute(directory) || directory.includes('\0')) {
      throw pathError('working directory must be an absolute path')
    }
    if (!fs.existsSync(directory)) {
      throw Object.assign(new Error(`Directory does not exist: ${directory}`), {
        code: 'DIRECTORY_NOT_FOUND',
      })
    }

    const realDirectory = fs.realpathSync(directory)
    if (!fs.statSync(realDirectory).isDirectory()) {
      throw pathError(`Path is not a directory: ${realDirectory}`)
    }
    if (mode !== 'full' && this.getResourceAccessScope(realDirectory).excludedRoots.some((root) => isPathWithin(root, realDirectory))) {
      throw Object.assign(new Error(`Directory is inside an excluded root: ${realDirectory}`), {
        code: 'PATH_ESCAPE',
      })
    }
    return realDirectory
  }

  /** 仅识别真实父目录下的专用工作区和工作树；根目录符号链接不能扩大排除例外。 */
  private getManagedDirectoryRoot(directory: string): string | undefined {
    for (const root of this.managedDirectoryRoots) {
      try {
        const expected = path.join(fs.realpathSync(path.dirname(root)), path.basename(root))
        const resolved = fs.realpathSync(root)
        if (resolved === expected && isPathWithin(resolved, directory)) return resolved
      } catch {
        // 尚未创建或不可用的存储根不提供资源例外，也不影响另一独立目录。
      }
    }
    return undefined
  }
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function resolveExistingDirectory(directory: string): string {
  try {
    const resolved = fs.realpathSync(directory)
    if (resolved !== path.resolve(directory)) throw new Error('authorized root was redirected')
    if (!fs.statSync(resolved).isDirectory()) throw new Error('not a directory')
    return resolved
  } catch {
    throw resourceAccessChanged(`Authorized root is unavailable: ${directory}`)
  }
}

function pathError(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_PATH' })
}

function resourceAccessChanged(message: string): Error {
  return Object.assign(new Error(message), { code: 'RESOURCE_ACCESS_CHANGED' })
}
