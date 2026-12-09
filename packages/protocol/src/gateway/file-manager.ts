/** 文件管理器单文件读写 UTF-8 字节上限（512 KiB）。 */
export const FILE_MANAGER_MAX_BYTES = 512 * 1024

/** 文件管理器单文件二进制直传上限（10 MiB，允许空文件）。 */
export const FILE_MANAGER_UPLOAD_MAX_BYTES = 10 * 1024 * 1024

/** 目录树节点类型；符号链接仅作只读占位展示，不跟随遍历或修改。 */
export type FileEntryKind = 'file' | 'directory' | 'symlink'

/** 文件管理器单根定位输入；支持宿主机绝对路径或 `~` / `~/...`，独立于工作区策略且无特权目录。 */
export interface FileRootLocation {
  /** 根目录路径（宿主机绝对路径或 `~` 开头路径）。 */
  root: string
}

/** 单层目录列举参数；path 省略或为空字符串时列出根目录直属子项。 */
export interface ListDirectoryInput extends FileRootLocation {
  path?: string
}

/** 目录中的单个条目元数据；relativePath 统一使用 POSIX 正斜杠表示。 */
export interface FileEntry {
  name: string
  /** 相对于 root 的规范化路径；不以 `/` 开头。 */
  relativePath: string
  /** 宿主机绝对路径。 */
  path: string
  kind: FileEntryKind
  /** 普通文件字节数；目录与符号链接省略。 */
  size?: number
  /** 最近修改时间戳（毫秒）；无法获取时省略。 */
  mtimeMs?: number
}

/** 单层目录懒加载列举结果；超出有界扫描或返回上限时 truncated 为 true。 */
export interface DirectoryListing {
  root: string
  /** 当前列出目录相对 root 的路径；根目录为空字符串 `""`。 */
  relativePath: string
  /** 当前列出目录的宿主机真实绝对路径。 */
  directory: string
  /** 当前列出目录的上级真实目录绝对路径；已达操作系统文件系统根目录时为 null。 */
  parentDirectory?: string | null
  entries: FileEntry[]
  truncated: boolean
}

/** 跨多个根目录的文件名与相对路径搜索参数。 */
export interface FileSearchInput {
  /** 要搜索的根目录路径列表（1~32 个，支持绝对路径或 `~` 开头路径，服务端规范化并去重）。 */
  roots: readonly string[]
  /** 非空搜索词（1~256 字符），空白分词按 AND 匹配相对路径。 */
  query: string
  /** 返回结果总数上限（1~200，默认 100）。 */
  limit?: number
}

/** 单条跨根路径搜索命中项。 */
export interface FileSearchMatch {
  root: string
  name: string
  relativePath: string
  path: string
  kind: 'file' | 'directory'
}

/** 多根搜索中单个不可用根目录的诊断；不阻断其余根目录返回结果。 */
export interface FileSearchRootError {
  root: string
  code: string
  message: string
}

/** 跨多根文件名与路径搜索结果。 */
export interface FileSearchResult {
  query: string
  matches: FileSearchMatch[]
  truncated: boolean
  rootErrors?: FileSearchRootError[]
}

/** 单文件读取参数；path 可为相对 root 的路径或位于 root 内的绝对路径。 */
export interface ReadFileInput extends FileRootLocation {
  path: string
}

/**
 * 可编辑 UTF-8 文本文件快照；revision 为原始字节的 SHA-256 十六进制串，
 * 保存更新时作为 If-Match 强 ETag 回传，以单个文件为单位防止并发覆盖。
 */
export interface FileDocument {
  root: string
  relativePath: string
  path: string
  content: string
  format: 'markdown' | 'text'
  bytes: number
  mtimeMs: number
  revision: string
}

/**
 * 单文件新建或更新输入。
 * expectedRevision 为 null 时发送 `If-None-Match: *` 独占新建（不覆盖已有文件）；
 * 为非空修订串时发送 `If-Match` 按单文件当前字节严格校验。
 */
export interface FileWriteInput extends FileRootLocation {
  path: string
  content: string
  /** 仅新建文件时有效：是否按路径逐层创建缺失父目录，默认 false。 */
  createParents?: boolean
  expectedRevision: string | null
}

/** 单文件新建或保存成功后的最新元数据与修订令牌。 */
export interface FileWriteResult {
  root: string
  relativePath: string
  path: string
  bytes: number
  mtimeMs: number
  revision: string
}

/** 单文件直传的目标与条件；原始字节单独传输，不纳入 JSON。 */
export interface FileUploadInput extends FileRootLocation {
  /** 必须已存在的根下相对目录；省略或为空时使用根。 */
  directory?: string
  /** 相对于目标目录的文件路径；仅补齐此路径内缺失的父目录。 */
  path: string
  /** null 表示只新建；非空值必须为上传冲突返回的修订令牌，不能使用文本编辑修订。 */
  expectedRevision: string | null
}

/** 上传提交后的文件元数据；失败或未确认提交不返回该结果。 */
export interface FileUploadResult extends FileEntry {
  kind: 'file'
  size: number
  mtimeMs: number
  /** 是否按冲突版本替换了已存在的普通文件。 */
  overwritten: boolean
}

/** 在指定根目录下新建目录（支持嵌套相对路径，不覆盖已有项）。 */
export interface CreateDirectoryInput extends FileRootLocation {
  path: string
}

/**
 * 重命名或移动文件/目录输入。
 * path 为空字符串 `""` 时表示重命名或移动当前根目录本身（此时 newPath 支持同父级单段新名称或绝对/`~/`路径）。
 */
export interface RenameFileEntryInput extends FileRootLocation {
  path: string
  newPath: string
}

/** 文件或目录重命名结果；供客户端同步当前根目录与已打开的文件编辑标签。 */
export interface RenameFileEntryResult {
  root: string
  oldRelativePath: string
  oldPath: string
  relativePath: string
  path: string
  name: string
  kind: 'file' | 'directory'
}

/**
 * 删除文件或目录输入；path 为空字符串 `""` 时表示删除当前根目录本身。
 * 非空目录必须由用户确认后显式传 recursive: true。
 */
export interface DeleteFileEntryInput extends FileRootLocation {
  path: string
  recursive?: boolean
  /** 删除已打开的单文件时可选传入的乐观锁修订号，通过 If-Match 校验。 */
  expectedRevision?: string
}

/** 删除成功后的条目定位信息；供客户端关闭关联编辑标签并刷新父目录。 */
export interface DeleteFileEntryResult {
  root: string
  relativePath: string
  path: string
  kind: 'file' | 'directory'
}
