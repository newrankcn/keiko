import { opendir } from 'node:fs/promises'
import path from 'node:path'
import type { AccessMode } from '@keiko/protocol'
import type { SystemDirectoryList } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'

const MAX_SCANNED_ENTRIES = 2000
const MAX_DIRECTORIES = 200

/**
 * 为网页选择器读取宿主直属目录，沿用工作目录校验及敏感目录排除。
 * 有界扫描且不跟随子项符号链接；路径校验失败或已消失的子目录不进入结果，当前目录不可读则返回稳定路径错误。
 */
export async function listSystemDirectories(
  workspaceService: WorkspaceService,
  directory: string,
  mode: AccessMode = 'auto',
): Promise<SystemDirectoryList> {
  try {
    const current = workspaceService.resolveWorkingDirectory(directory, mode)
    const directories: SystemDirectoryList['directories'] = []
    let scanned = 0
    let truncated = false
    // for-await 在遍历结束、提前退出或抛错时关闭目录句柄。
    for await (const entry of await opendir(current)) {
      if (scanned >= MAX_SCANNED_ENTRIES || directories.length >= MAX_DIRECTORIES) {
        truncated = true
        break
      }
      scanned += 1
      if (!entry.isDirectory()) continue
      const resolved = accessibleDirectory(workspaceService, path.join(current, entry.name), mode)
      if (resolved) directories.push({ name: entry.name, path: resolved })
    }
    directories.sort((a, b) => a.name.localeCompare(b.name))
    const parent = path.dirname(current)
    return {
      path: current,
      parentPath: parent === current ? null : accessibleDirectory(workspaceService, parent, mode),
      directories,
      truncated,
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error('服务账号无权读取此文件夹。'), { code: 'PATH_FORBIDDEN' })
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error('文件夹不存在或已被移除。'), { code: 'DIRECTORY_NOT_FOUND' })
    }
    throw cause
  }
}

/** 单个候选失效或被资源策略排除时跳过；其余宿主异常仍交给 HTTP 错误处理。 */
function accessibleDirectory(workspaceService: WorkspaceService, directory: string, mode: AccessMode): string | null {
  try { return workspaceService.resolveWorkingDirectory(directory, mode) }
  catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (['DIRECTORY_NOT_FOUND', 'INVALID_PATH', 'PATH_ESCAPE', 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(code ?? '')) return null
    throw cause
  }
}
