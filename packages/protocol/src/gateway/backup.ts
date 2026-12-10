/** 备份容器、口令与分片上传的固定上限；单片 ≤ 768 KiB 以兼容默认 1 MiB 反向代理。 */
export const BACKUP_LIMITS = Object.freeze({
  /** 省略导出范围时使用的全量归档版本。 */
  formatVersion: 1,
  maxHeaderBytes: 16 * 1024,
  chunkSizeBytes: 1024 * 1024,
  maxChunkRequestBytes: 768 * 1024,
  maxArchiveBytes: 8 * 1024 ** 3,
  maxFiles: 200_000,
  minPassphraseLength: 8,
  maxPassphraseLength: 1024,
})

/** 可独立迁移的资源；省略范围表示整机备份。 */
export const BACKUP_SCOPES = ['providers', 'extensions', 'skills', 'mcp', 'runtime'] as const
export type BackupScope = (typeof BACKUP_SCOPES)[number]

/** 按项预检或恢复的结果；同名目标永远优先。 */
export interface BackupScopeSummary {
  added: number
  conflicts: { scope: BackupScope; id: string }[]
}

/** 导出或预检期间产生的非致命提示（如并发变动被跳过的临时文件或跨平台提示）。 */
export interface BackupWarning {
  path?: string
  code: string
  message: string
}

/** 备份内单个 SQLite 数据库的元数据摘要。 */
export interface BackupDatabaseManifestEntry {
  /** 归档内相对路径，如 `payload/data/keiko.sqlite` 或 `payload/agents/main/agent.sqlite`。 */
  path: string
  role: 'global' | 'agent' | 'telemetry'
  agentId?: string
  userVersion: number
  bytes: number
  sha256: string
}

/** 备份内单个常规文件的校验记录。 */
export interface BackupFileManifestEntry {
  path: string
  bytes: number
  mode: number
  sha256: string
}

/** 归档末尾写入的完整自描述清单，用于解密后逐项核验。 */
export interface BackupManifest {
  format: 'keiko-backup'
  formatVersion: 1 | 2
  /** 仅 v2 按项归档包含范围，且不携带任何数据库快照。 */
  scopes?: BackupScope[]
  keikoVersion: string
  sourcePlatform: string
  sourceArch: string
  createdAt: string
  includesGlobalSkills: boolean
  counts: {
    files: number
    bytes: number
    agents: number
    extensions: number
    hasVault: boolean
    hasTelemetry: boolean
  }
  databases: BackupDatabaseManifestEntry[]
  files: BackupFileManifestEntry[]
  warnings: BackupWarning[]
}

/** 省略 scopes 导出全部数据；提供 passphrase 时启用口令加密。 */
export interface BackupExportInput {
  passphrase?: string
  scopes?: readonly BackupScope[]
}

/** 初始化分片上传会话的响应。 */
export interface BackupUploadInitResponse {
  uploadId: string
  fileName: string
  totalBytes: number
  chunkSize: number
  totalChunks: number
  expiresAt: string
}

/** 单片上传成功的进度回执。 */
export interface BackupUploadChunkResponse {
  uploadId: string
  chunkIndex: number
  receivedChunks: number
  totalChunks: number
  receivedBytes: number
  totalBytes: number
}

/** 触发已上传归档预检的请求体；仅已加密归档需要提供 passphrase。 */
export interface BackupRestoreInspectInput {
  uploadId: string
  passphrase?: string
}

/** 离线暂存预检摘要；确认恢复前不触碰运行中的业务数据。 */
export interface BackupRestoreInspection {
  restoreId: string
  encrypted: boolean
  createdAt: string
  expiresAt: string
  manifest: Pick<
    BackupManifest,
    'formatVersion' | 'scopes' | 'keikoVersion' | 'sourcePlatform' | 'sourceArch' | 'createdAt' | 'includesGlobalSkills' | 'counts' | 'warnings'
  >
  scopeSummary?: BackupScopeSummary
  canApply: boolean
  blockers: string[]
  warnings: BackupWarning[]
  /** 默认建议保留目标机当前 Gateway 访问 Token，避免恢复重启后浏览器立刻掉登录。 */
  defaultPreserveGatewayToken: boolean
}

/** 确认提交待重启恢复的请求体。 */
export interface BackupRestoreApplyInput {
  /** 为 true 时跳过覆盖目标机的 `config/gateway-token`，默认 true。 */
  preserveGatewayToken?: boolean
}

/** 已提交、等待下次启动开库前原子生效的恢复事务摘要。 */
export interface PendingBackupRestoreSummary {
  restoreId: string
  stagedAt: string
  appliedAt: string
  sourceVersion: string
  sourceCreatedAt: string
  preserveGatewayToken: boolean
  counts: BackupManifest['counts']
  scopes?: BackupScope[]
}

/** 最近一次启动期原子切换的结果记录；失败时自动保留原数据。 */
export interface BackupRestoreResultRecord {
  version: 1
  restoreId: string
  status: 'succeeded' | 'failed'
  appliedAt: string
  sourceVersion: string
  sourceCreatedAt: string
  preserveGatewayToken: boolean
  scopes?: BackupScope[]
  scopeSummary?: BackupScopeSummary
  rollbackDirectory?: string
  errorCode?: string
  errorMessage?: string
}

/** 当前实例的备份恢复状态，供 Web 页面展示待重启横幅与上次恢复结果。 */
export interface BackupStatusResponse {
  runtimeMode: 'desktop' | 'service'
  supportedScopes?: readonly BackupScope[]
  pendingRestore: PendingBackupRestoreSummary | null
  lastResult: BackupRestoreResultRecord | null
}
