import { mkdir, opendir, rmdir } from 'node:fs/promises'
import path from 'node:path'
import type { AccessMode } from '@keiko/protocol'
import type { CreateSystemDirectoryResult, SystemDirectoryList } from '@keiko/protocol/gateway'
import type { WorkspaceService } from '@keiko/workspace'

const MAX_SCANNED_ENTRIES = 2000
const MAX_DIRECTORIES = 200
const MAX_DIRECTORY_NAME_LENGTH = 255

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

/**
 * 在已校验的宿主目录内新建单个直属文件夹，沿用工作目录校验及敏感目录排除。
 * 只创建一层、不递归、不覆盖已有条目；敏感目录在创建前拦截，创建后复核失败则回滚新建的空目录。
 */
export async function createSystemDirectory(
  workspaceService: WorkspaceService,
  parent: string,
  name: string,
  mode: AccessMode = 'auto',
): Promise<CreateSystemDirectoryResult> {
  assertDirectoryName(name)
  const current = workspaceService.resolveWorkingDirectory(parent, mode)
  const target = path.join(current, name)
  if (mode !== 'full' && workspaceService.getResourceAccessScope(current).excludedRoots.some((root) => isPathWithin(root, target))) {
    throw Object.assign(new Error('不能在受保护的敏感目录内新建文件夹。'), { code: 'PATH_ESCAPE' })
  }
  try {
    // 非递归创建：父目录必须已存在，同名文件、文件夹或符号链接直接失败而不被覆盖。
    await mkdir(target)
  } catch (cause) {
    throw createError(cause)
  }
  try {
    const resolved = workspaceService.resolveWorkingDirectory(target, mode)
    return { name: path.basename(resolved), path: resolved }
  } catch (cause) {
    await rmdir(target).catch(() => undefined)
    throw cause
  }
}

/** 名称只能是单层文件夹：拒绝分隔符、控制字符、相对跳转和超长名称，避免越出父目录。 */
function assertDirectoryName(name: string): void {
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_DIRECTORY_NAME_LENGTH ||
      name === '.' || name === '..' || /[\\/]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw Object.assign(new Error('文件夹名称不能为空，不能包含路径分隔符或控制字符，且不超过 255 个字符。'), { code: 'INVALID_ARGUMENTS' })
  }
}

/** 创建失败只交付稳定路径错误，不回显宿主异常细节。 */
function createError(cause: unknown): Error {
  const code = (cause as NodeJS.ErrnoException).code
  if (code === 'EEXIST') return Object.assign(new Error('同名文件或文件夹已存在。'), { code: 'FILE_ALREADY_EXISTS' })
  if (code === 'EACCES' || code === 'EPERM') return Object.assign(new Error('服务账号无权在此新建文件夹。'), { code: 'PATH_FORBIDDEN' })
  if (code === 'ENOENT' || code === 'ENOTDIR') return Object.assign(new Error('文件夹不存在或已被移除。'), { code: 'DIRECTORY_NOT_FOUND' })
  if (code === 'ENAMETOOLONG') return Object.assign(new Error('文件夹名称过长。'), { code: 'INVALID_ARGUMENTS' })
  return cause as Error
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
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
