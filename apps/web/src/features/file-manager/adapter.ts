import type {
  CreateDirectoryInput,
  DeleteFileEntryInput,
  DeleteFileEntryResult,
  DirectoryListing,
  FileDocument,
  FileEntry,
  FileSearchInput,
  FileSearchResult,
  FileUploadInput,
  FileUploadResult,
  FileWriteInput,
  FileWriteResult,
  ListDirectoryInput,
  ReadFileInput,
  RenameFileEntryInput,
  RenameFileEntryResult,
} from '@keiko/protocol/gateway'
import {
  createDirectory,
  deleteFileEntry,
  listDirectory,
  readFile,
  renameFileEntry,
  searchFiles,
  uploadFile,
  writeFile,
} from '../../models/gateway/api.js'

/** 文件管理器可挂载的单个根目录描述，与具体业务域（项目、会话、技能、插件等）解耦。 */
export interface FileRootDescriptor {
  /** 根目录唯一路径标识。 */
  readonly path: string
  /** 根目录主显示名（通常为末段目录名）。 */
  readonly label: string
  /** 多根目录同名时用于区分的附带路径段，省略则展示 label。 */
  readonly qualifier?: string
  /** 可选徽标文案（如「主要」「只读」），由调用方按需注入。 */
  readonly badge?: string
}

/**
 * 文件管理器数据源适配器接口。
 * 文件管理器与编辑器根据可选方法显示对应操作，支持接入只读或虚拟文件源。
 */
export interface FileManagerAdapter {
  listDirectory(input: ListDirectoryInput, signal?: AbortSignal): Promise<DirectoryListing>
  searchFiles?(input: FileSearchInput, signal?: AbortSignal): Promise<FileSearchResult>
  readFile(input: ReadFileInput, signal?: AbortSignal): Promise<FileDocument>
  writeFile?(input: FileWriteInput): Promise<FileWriteResult>
  /** 仅新建或按上传版本替换一个文件，省略时隐藏上传入口。 */
  uploadFile?(input: FileUploadInput, file: Blob, signal?: AbortSignal): Promise<FileUploadResult>
  createDirectory?(input: CreateDirectoryInput): Promise<FileEntry>
  renameEntry?(input: RenameFileEntryInput): Promise<RenameFileEntryResult>
  deleteEntry?(input: DeleteFileEntryInput): Promise<DeleteFileEntryResult>
}

/** 默认本地宿主机文件管理器适配器，对接 Gateway 通用 `/v1/file-manager/*` 接口。 */
export const localFileManagerAdapter: FileManagerAdapter = {
  listDirectory,
  searchFiles,
  readFile,
  writeFile,
  uploadFile,
  createDirectory,
  renameEntry: renameFileEntry,
  deleteEntry: deleteFileEntry,
}

function normalizeComparePath(raw: string): string {
  const replaced = raw.replaceAll('\\', '/')
  return replaced.length > 1 ? replaced.replace(/\/+$/, '') : replaced
}

/**
 * 为文件路径匹配最具体的根目录（最长前缀优先，兼容嵌套目录）。
 * 相对路径默认归属首个根目录；无可用根目录时返回 null。
 */
export function findMatchingFileRoot(
  targetPath: string,
  roots: readonly FileRootDescriptor[],
): FileRootDescriptor | null {
  if (!roots.length) return null
  const normalizedTarget = normalizeComparePath(targetPath)
  const isAbsolute = normalizedTarget.startsWith('/') || /^[a-zA-Z]:\//.test(normalizedTarget)
  if (!isAbsolute) return roots[0] ?? null

  let matched: FileRootDescriptor | null = null
  let matchedLength = -1
  for (const root of roots) {
    const normalizedRoot = normalizeComparePath(root.path)
    const exact = normalizedTarget === normalizedRoot
    const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`
    const within = exact || normalizedTarget.startsWith(prefix)
    if (within && normalizedRoot.length > matchedLength) {
      matched = root
      matchedLength = normalizedRoot.length
    }
  }
  return matched ?? roots[0] ?? null
}

/** 将根目录内的绝对路径或相对路径规范化为相对 root 的 POSIX 路径；越界或指向根目录本身时返回 null。 */
export function toRelativeFilePath(rootPath: string, filePath: string): string | null {
  const normalizedRoot = normalizeComparePath(rootPath)
  const normalizedFile = normalizeComparePath(filePath)
  const isAbsolute = normalizedFile.startsWith('/') || /^[a-zA-Z]:\//.test(normalizedFile)
  if (!isAbsolute) {
    const trimmed = normalizedFile.replace(/^\.\//, '').replace(/^\/+/, '')
    return trimmed || null
  }
  const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`
  if (!normalizedFile.startsWith(prefix)) return null
  const relative = normalizedFile.slice(prefix.length)
  return relative || null
}

/** 相对链接以固定根读取；若根内目标恰以 `~` 或空白开头，保留绝对拼写以避免 Gateway 重新解释。 */
export function toFileLinkReadPath(root: string, absolutePath: string): string | null {
  const relative = toRelativeFilePath(root, absolutePath)
  if (!relative || relative !== relative.trimEnd()) return null
  return relative === '~' || relative.startsWith('~/') || relative !== relative.trimStart() ? absolutePath : relative
}
