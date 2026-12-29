import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { constants, lstatSync, mkdirSync, linkSync, unlinkSync, rmSync } from 'node:fs'
import path from 'node:path'
import {
  FILE_ATTACHMENT_LIMITS,
  isFileAttachmentId,
  type FileAttachment,
  type FileAttachmentCategory,
  type FileAttachmentSource,
  type SandboxFileStorePort,
  type Session,
  type StagedSandboxFileRef,
} from '@keiko/protocol'
import type Database from 'better-sqlite3'
import { assertStorageEnum, stringifyStorageJson } from '../database/sqlite-value-validation.js'
import type { AgentStoreManager } from '../database/agent-store-manager.js'
import type { StorageFacade } from '../database/storage-facade.js'
import type { StorageCoordinator } from '../database/storage-coordinator.js'
import { resolveSessionStorageDirectory, type StoragePaths } from '../storage-path.js'

type Identity = Pick<Session, 'id' | 'agentId'>

interface AttachmentRow {
  id: string
  session_id: string
  metadata: string
  storage_key: string
  state: string
  created_at: string
}

interface StoredFileMetadata extends FileAttachment {
  /** 标记该暂存记录必须由工具结果或上传事务显式提交，崩溃后后台维护不得自动转 ready。 */
  txStaging?: true
}

/**
 * 会话级通用与沙盒文件存储服务：
 * - 直接复用 Agent 库既有 `attachments` 表（`id = fil_<uuid>`, `metadata.kind = 'file'`），零新表；
 * - 物理目录与聊天图片分离：暂存落 `sessions/<id>/sandbox/.staging/`，原子提交移至 `sessions/<id>/sandbox/files/`；
 * - 容器仅只读挂载 `sandbox/files/` 为 `/inputs`，确保暂存文件与聊天图片绝不暴露给沙盒脚本。
 */
export class SandboxFileStore implements SandboxFileStorePort {
  private readonly active = new Map<string, number>()
  private stopping = false

  constructor(
    private readonly paths: StoragePaths,
    private readonly databases: AgentStoreManager,
    private readonly store: StorageFacade,
    private readonly coordinator: StorageCoordinator,
  ) {}

  /** Session 删除与宿主关闭必须等待在途文件操作退出。 */
  isSessionActive(sessionId: string): boolean {
    return (this.active.get(sessionId) ?? 0) > 0
  }

  /** 确保并返回会话的只读已提交文件目录（供 bwrap --ro-bind /inputs 挂载）。 */
  ensureCommittedFilesDirectory(session: Identity): string {
    const dir = this.filesDirectory(session)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.assertRealDirectory(dir)
    return dir
  }

  /** 列出指定会话全部已提交（ready）的通用/沙盒文件附件。 */
  async listFiles(sessionId: string): Promise<readonly FileAttachment[]> {
    const session = await this.requireSession(sessionId, 'read')
    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      const rows = db.prepare(
        "SELECT * FROM attachments WHERE session_id = ? AND id LIKE 'fil_%' AND state = 'ready' ORDER BY created_at ASC, id ASC",
      ).all(session.id) as AttachmentRow[]
      return rows.map((row) => stripInternalMetadata(JSON.parse(row.metadata) as StoredFileMetadata))
    })
  }

  /** 任务前上传数据文件并立即在 SQLite IMMEDIATE 事务内原子发布为 ready；支持 Idempotency-Key 去重。 */
  async uploadFile(input: {
    sessionId: string
    fileName: string
    mimeType: string
    bytes: Buffer
    idempotencyKey?: string
  }): Promise<FileAttachment> {
    const session = await this.requireSession(input.sessionId, 'write')
    if (input.bytes.byteLength > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
      throw failure('ATTACHMENT_TOO_LARGE', `单文件大小不能超过 ${Math.floor(FILE_ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024))} MiB`)
    }
    const cleanName = sanitizeSandboxFileName(input.fileName)
    const mimeType = normalizeMimeType(input.mimeType)
    const sha256 = digest(input.bytes)
    const idempotencyKeyHash = input.idempotencyKey !== undefined
      ? validateAndHashIdempotencyKey(input.idempotencyKey)
      : undefined

    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      if (idempotencyKeyHash) {
        const existing = findReadyByIdempotencyKey(db, session.id, idempotencyKeyHash)
        if (existing) {
          if (existing.sha256 !== sha256 || existing.fileName !== cleanName) {
            throw failure('IDEMPOTENCY_CONFLICT', '相同的 Idempotency-Key 已绑定不同文件内容')
          }
          return existing
        }
      }

      const staged = await this.stageRawFile({
        session,
        category: 'upload',
        fileName: cleanName,
        mimeType,
        bytes: input.bytes,
        sha256,
        source: { kind: 'upload' },
        idempotencyKeyHash,
      })

      try {
        return await this.coordinator.withAdmission(async () => {
          const commitTx = db.transaction(() => {
            if (idempotencyKeyHash) {
              const concurrent = findReadyByIdempotencyKey(db, session.id, idempotencyKeyHash)
              if (concurrent) {
                if (concurrent.sha256 !== sha256 || concurrent.fileName !== cleanName) {
                  throw failure('IDEMPOTENCY_CONFLICT', '相同的 Idempotency-Key 已绑定不同文件内容')
                }
                return { attachment: concurrent, duplicate: true }
              }
            }
            const [committed] = this.commitStagedFilesInTransaction(session, [staged.fileId])
            if (!committed) throw failure('SANDBOX_FILE_DELIVERY_FAILED', '文件提交失败')
            return { attachment: committed, duplicate: false }
          })
          const result = commitTx.immediate()
          if (result.duplicate) {
            await this.discardStagedFiles(session, [staged.fileId]).catch(() => undefined)
          }
          return result.attachment
        })
      } catch (error) {
        await this.discardStagedFiles(session, [staged.fileId]).catch(() => undefined)
        throw error
      }
    })
  }

  /** 将已脱敏的完整 MCP structuredContent 暂存为只读 JSON 文件；需由工具结果事务同事务发布。 */
  async stageMcpStructuredResult(input: {
    agentId: string
    sessionId: string
    runId: string
    toolCallId: string
    serverId: string
    toolName: string
    value: unknown
    displayName?: string
  }): Promise<StagedSandboxFileRef> {
    const jsonText = JSON.stringify(input.value, null, 2) ?? 'null'
    const bytes = Buffer.from(jsonText, 'utf8')
    if (bytes.byteLength > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
      throw failure('SANDBOX_QUOTA_EXCEEDED', 'MCP 结构化结果超过单文件 50 MiB 上限')
    }
    const baseName = input.displayName ?? `mcp_${input.serverId}_${input.toolName}.json`
    const cleanName = sanitizeSandboxFileName(baseName.endsWith('.json') ? baseName : `${baseName}.json`)
    const summary = summarizeStructuredData(input.value, bytes.byteLength)
    return this.usingSession(input.sessionId, () =>
      this.stageRawFile({
        session: { id: input.sessionId, agentId: input.agentId },
        category: 'mcp_data',
        fileName: cleanName,
        mimeType: 'application/json',
        bytes,
        sha256: digest(bytes),
        source: {
          kind: 'mcp',
          runId: input.runId,
          toolCallId: input.toolCallId,
          serverId: input.serverId,
          toolName: input.toolName,
        },
        summary,
      }),
    )
  }

  /** 将沙盒执行脚本或 /outputs/ 报告产物暂存至同盘 .staging，由工具结果事务原子发布。 */
  async stageSandboxOutputFile(input: {
    agentId: string
    sessionId: string
    runId: string
    toolCallId: string
    category: Extract<FileAttachmentCategory, 'script' | 'report'>
    fileName: string
    mimeType: string
    bytes: Buffer
    summary?: Record<string, unknown>
  }): Promise<StagedSandboxFileRef> {
    if (input.bytes.byteLength > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
      throw failure('SANDBOX_QUOTA_EXCEEDED', '沙盒产物超过单文件 50 MiB 上限')
    }
    const cleanName = sanitizeSandboxFileName(input.fileName)
    const mimeType = normalizeMimeType(input.mimeType)
    return this.usingSession(input.sessionId, () =>
      this.stageRawFile({
        session: { id: input.sessionId, agentId: input.agentId },
        category: input.category,
        fileName: cleanName,
        mimeType,
        bytes: input.bytes,
        sha256: digest(input.bytes),
        source: {
          kind: 'script',
          runId: input.runId,
          toolCallId: input.toolCallId,
        },
        summary: input.summary,
      }),
    )
  }

  /**
   * 在当前 Agent SQLite 事务内原子发布暂存文件：
   * 校验配额 -> 分配无冲突扁平安全名 -> 同盘 hardlink 独占发布到 `sandbox/files/` -> 更新 `attachments.state = 'ready'`。
   */
  commitStagedFilesInTransaction(session: Identity, fileIds: readonly string[]): readonly FileAttachment[] {
    if (!fileIds.length) return []
    const db = this.database(session)
    if (!db.inTransaction) {
      throw failure('STORAGE_CONSISTENCY_ERROR', '沙盒文件发布必须在 Agent SQLite 事务内执行')
    }
    const filesDir = this.ensureCommittedFilesDirectory(session)
    const readyRows = db.prepare(
      "SELECT storage_key, metadata FROM attachments WHERE session_id = ? AND id LIKE 'fil_%' AND state = 'ready'",
    ).all(session.id) as Array<{ storage_key: string; metadata: string }>

    const usedNames = new Set(readyRows.map((row) => row.storage_key))
    let totalCount = readyRows.length
    let totalBytes = readyRows.reduce((sum, row) => {
      try { return sum + ((JSON.parse(row.metadata) as FileAttachment).byteSize || 0) }
      catch { return sum }
    }, 0)

    const publishedPaths: string[] = []
    const committed: FileAttachment[] = []
    const stagingToUnlink: string[] = []
    const now = new Date().toISOString()

    try {
      for (const fileId of fileIds) {
        if (!isFileAttachmentId(fileId)) {
          throw failure('ATTACHMENT_INVALID', `无效的沙盒文件 ID: ${fileId}`)
        }
        const row = db.prepare(
          "SELECT * FROM attachments WHERE id = ? AND session_id = ? AND state = 'staging'",
        ).get(fileId, session.id) as AttachmentRow | undefined
        if (!row) {
          throw failure('SANDBOX_FILE_DELIVERY_FAILED', `待发布的暂存文件不存在或状态已变化: ${fileId}`)
        }
        const meta = JSON.parse(row.metadata) as StoredFileMetadata
        if (totalCount + 1 > FILE_ATTACHMENT_LIMITS.maxSessionFiles) {
          throw failure('SANDBOX_QUOTA_EXCEEDED', `单会话文件数不能超过 ${FILE_ATTACHMENT_LIMITS.maxSessionFiles} 个`)
        }
        if (totalBytes + meta.byteSize > FILE_ATTACHMENT_LIMITS.maxSessionTotalBytes) {
          throw failure('SANDBOX_QUOTA_EXCEEDED', `单会话文件总大小不能超过 ${Math.floor(FILE_ATTACHMENT_LIMITS.maxSessionTotalBytes / (1024 * 1024))} MiB`)
        }

        const stagedPath = this.stagingFilePath(session, fileId)
        const finalFlatName = allocateUniqueFlatName(meta.fileName, usedNames)
        const targetPath = path.join(filesDir, finalFlatName)

        // 同盘 hardlink 独占发布，绝不覆盖已有文件
        linkSync(stagedPath, targetPath)
        publishedPaths.push(targetPath)
        stagingToUnlink.push(stagedPath)
        usedNames.add(finalFlatName)
        totalCount += 1
        totalBytes += meta.byteSize

        const { txStaging: _txStaging, ...cleanBase } = meta
        const readyMeta: FileAttachment = {
          ...cleanBase,
          virtualPath: `/inputs/${finalFlatName}`,
          committedAt: now,
        }
        const updated = db.prepare(
          "UPDATE attachments SET state = 'ready', storage_key = ?, metadata = ? WHERE id = ? AND session_id = ? AND state = 'staging'",
        ).run(finalFlatName, stringifyStorageJson(readyMeta), fileId, session.id)
        if (updated.changes !== 1) {
          throw failure('STORAGE_CONSISTENCY_ERROR', '沙盒文件状态提交失败')
        }
        committed.push(readyMeta)
      }
    } catch (error) {
      // 回滚前清理本次已硬链接的目标路径，避免事务回滚后在 files/ 留下孤立可见文件
      for (const target of publishedPaths) {
        try { unlinkSync(target) } catch { /* ignore */ }
      }
      throw error
    }

    for (const staged of stagingToUnlink) {
      try { unlinkSync(staged) } catch { /* ignore */ }
    }
    return committed
  }

  /** 丢弃尚未进入 ready 的暂存文件。 */
  async discardStagedFiles(session: Identity, fileIds: readonly string[]): Promise<void> {
    if (!fileIds.length) return
    const db = this.database(session)
    for (const fileId of fileIds) {
      if (!isFileAttachmentId(fileId)) continue
      db.prepare("DELETE FROM attachments WHERE id = ? AND session_id = ? AND state <> 'ready'")
        .run(fileId, session.id)
      await fs.rm(this.stagingFilePath(session, fileId), { force: true }).catch(() => undefined)
    }
  }

  /** 按 ID 读取已提交文件字节与元数据，强制 O_NOFOLLOW 与 SHA-256 校验。 */
  async readFileContent(sessionId: string, fileId: string): Promise<{ bytes: Buffer; attachment: FileAttachment }> {
    if (!isFileAttachmentId(fileId)) {
      throw failure('ATTACHMENT_INVALID', '无效的文件附件 ID')
    }
    const session = await this.requireSession(sessionId, 'read')
    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      const row = db.prepare('SELECT * FROM attachments WHERE id = ? AND session_id = ?').get(fileId, session.id) as AttachmentRow | undefined
      if (row) assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
      if (!row || row.state !== 'ready') {
        throw failure('ATTACHMENT_NOT_FOUND', '文件不存在或尚未提交')
      }
      const attachment = stripInternalMetadata(JSON.parse(row.metadata) as StoredFileMetadata)
      const targetPath = this.committedFilePath(session, row.storage_key)
      try {
        const handle = await fs.open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || stat.size !== attachment.byteSize) {
            throw failure('ATTACHMENT_INVALID', '文件大小与元数据不一致')
          }
          const bytes = await handle.readFile()
          if (digest(bytes) !== attachment.sha256) {
            throw failure('ATTACHMENT_INVALID', '文件完整性校验失败')
          }
          return { bytes, attachment }
        } finally {
          await handle.close()
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw failure('ATTACHMENT_NOT_FOUND', '文件不存在')
        }
        throw error
      }
    })
  }

  /** Gateway 启动对账：清理全部未完成暂存记录与孤立 `.staging/` 文件。 */
  async reconcileOnStartup(): Promise<void> {
    for (const identity of this.databases.listDatabases()) {
      const agentId = identity.agentId
      if (!agentId) continue
      const db = this.databases.getDatabase(agentId)
      const pending = db.prepare(
        "SELECT id, session_id FROM attachments WHERE id LIKE 'fil_%' AND state <> 'ready'",
      ).all() as Array<{ id: string; session_id: string }>
      for (const row of pending) {
        const session = { id: row.session_id, agentId }
        await fs.rm(this.stagingFilePath(session, row.id), { force: true }).catch(() => undefined)
        db.prepare("DELETE FROM attachments WHERE id = ? AND session_id = ? AND state <> 'ready'")
          .run(row.id, row.session_id)
      }
      // 顺手清扫已打开 Agent 下所有 session 目录内残留的孤立 .staging 文件
      const sessionsRows = db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>
      for (const { id: sessionId } of sessionsRows) {
        const stagingDir = this.stagingDirectory({ id: sessionId, agentId })
        try {
          const entries = await fs.readdir(stagingDir)
          for (const entry of entries) {
            rmSync(path.join(stagingDir, entry), { force: true, recursive: true })
          }
        } catch {
          // 目录不存在时忽略
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.active.size > 0) {
      throw failure('SESSION_BUSY', '会话沙盒文件仍在使用中')
    }
  }

  private async stageRawFile(input: {
    session: Identity
    category: FileAttachmentCategory
    fileName: string
    mimeType: string
    bytes: Buffer
    sha256: string
    source: FileAttachmentSource
    summary?: Record<string, unknown>
    idempotencyKeyHash?: string
  }): Promise<StagedSandboxFileRef> {
    const db = this.database(input.session)
    if (db.inTransaction) {
      throw failure('STORAGE_CONSISTENCY_ERROR', '沙盒文件暂存必须先于业务事务')
    }
    this.coordinator.assertAdmissionHealthy()

    const fileId = `fil_${crypto.randomUUID()}`
    const stagingDir = this.stagingDirectory(input.session)
    await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 })
    this.assertRealDirectory(stagingDir)

    const stagingPath = this.stagingFilePath(input.session, fileId)
    const createdAt = new Date().toISOString()
    const metadata: StoredFileMetadata = {
      id: fileId,
      kind: 'file',
      category: input.category,
      fileName: input.fileName,
      virtualPath: `/inputs/${input.fileName}`,
      mimeType: input.mimeType,
      byteSize: input.bytes.byteLength,
      sha256: input.sha256,
      source: input.source,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.idempotencyKeyHash ? { idempotencyKeyHash: input.idempotencyKeyHash } : {}),
      txStaging: true,
    }

    db.prepare(
      "INSERT INTO attachments(id, session_id, metadata, storage_key, state, created_at) VALUES (?, ?, ?, ?, 'staging', ?)",
    ).run(fileId, input.session.id, stringifyStorageJson(metadata), `${fileId}.bin`, createdAt)

    try {
      const handle = await fs.open(stagingPath, 'wx', 0o600)
      try {
        await handle.writeFile(input.bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      return {
        fileId,
        category: input.category,
        virtualPath: metadata.virtualPath,
        fileName: input.fileName,
        mimeType: input.mimeType,
        byteSize: input.bytes.byteLength,
        sha256: input.sha256,
        ...(input.summary ? { summary: input.summary } : {}),
      }
    } catch (error) {
      await this.discardStagedFiles(input.session, [fileId]).catch(() => undefined)
      throw error
    }
  }

  private database(session: Identity): Database.Database {
    this.databases.assertAvailable(session.agentId)
    const db = this.databases.getDatabase(session.agentId)
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ? AND agent_id = ?').get(session.id, session.agentId)) {
      throw failure('SESSION_NOT_FOUND', '会话不存在')
    }
    return db
  }

  private async requireSession(id: string, access: 'read' | 'write'): Promise<Session> {
    const session = await this.store.getSession(id)
    if (!session) throw failure('SESSION_NOT_FOUND', '会话不存在')
    if (access === 'write') {
      await this.store.assertSessionUsable(id)
    }
    return session
  }

  private sandboxRoot(session: Identity): string {
    return path.join(resolveSessionStorageDirectory(this.paths, session.agentId, session.id), 'sandbox')
  }

  private filesDirectory(session: Identity): string {
    return path.join(this.sandboxRoot(session), 'files')
  }

  private stagingDirectory(session: Identity): string {
    return path.join(this.sandboxRoot(session), '.staging')
  }

  private stagingFilePath(session: Identity, fileId: string): string {
    if (!isFileAttachmentId(fileId)) throw failure('ATTACHMENT_INVALID', '无效的暂存文件 ID')
    return path.join(this.stagingDirectory(session), `${fileId}.bin`)
  }

  private committedFilePath(session: Identity, storageKey: string): string {
    if (!storageKey || storageKey.includes('/') || storageKey.includes('\\') || storageKey === '.' || storageKey === '..' || storageKey.includes('\0')) {
      throw failure('ATTACHMENT_INVALID', '文件存储键非法')
    }
    return path.join(this.filesDirectory(session), storageKey)
  }

  private assertRealDirectory(dir: string): void {
    try {
      const stat = lstatSync(dir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw failure('ATTACHMENT_INVALID', '沙盒文件目录无效')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  private async usingSession<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.stopping) throw failure('GATEWAY_NOT_READY', '沙盒文件服务正在关闭')
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    try {
      return await operation()
    } finally {
      const count = (this.active.get(id) ?? 1) - 1
      if (count > 0) this.active.set(id, count)
      else this.active.delete(id)
    }
  }
}

/** 清洗用户或工具提交的文件名为安全的扁平文件名，拒绝路径穿越、控制字符与特殊名称。 */
export function sanitizeSandboxFileName(raw: string): string {
  const base = path.posix.basename(String(raw ?? '').replaceAll('\\', '/')).trim()
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'file.bin'
  }
  if (cleaned.length <= FILE_ATTACHMENT_LIMITS.maxFileNameLength) return cleaned
  const ext = path.posix.extname(cleaned)
  const stemLimit = Math.max(1, FILE_ATTACHMENT_LIMITS.maxFileNameLength - ext.length)
  return `${cleaned.slice(0, stemLimit)}${ext}`
}

/** 在当前会话已有文件名集合中分配不冲突的扁平文件名，绝不覆盖既有文件。 */
function allocateUniqueFlatName(desired: string, used: ReadonlySet<string>): string {
  if (!used.has(desired)) return desired
  const ext = path.posix.extname(desired)
  const stem = ext ? desired.slice(0, -ext.length) : desired
  for (let index = 2; index <= 10_000; index++) {
    const suffix = `_${index}${ext}`
    const maxStem = Math.max(1, FILE_ATTACHMENT_LIMITS.maxFileNameLength - suffix.length)
    const candidate = `${stem.slice(0, maxStem)}${suffix}`
    if (!used.has(candidate)) return candidate
  }
  return `file_${crypto.randomUUID().slice(0, 8)}${ext}`
}

/** 生成不含原始内容全文的非敏感结构化摘要（行数、键名与大小），供模型定位大表结构。 */
export function summarizeStructuredData(value: unknown, byteSize: number): Record<string, unknown> {
  if (Array.isArray(value)) {
    const sample = value.find((item) => item && typeof item === 'object' && !Array.isArray(item)) as Record<string, unknown> | undefined
    return {
      format: 'json',
      rootType: 'array',
      itemCount: value.length,
      ...(sample ? { sampleKeys: Object.keys(sample).slice(0, 30) } : {}),
      byteSize,
    }
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).slice(0, 30)
    const arraySizes: Record<string, number> = {}
    for (const key of keys) {
      if (Array.isArray(record[key])) arraySizes[key] = (record[key] as unknown[]).length
    }
    return {
      format: 'json',
      rootType: 'object',
      keys,
      ...(Object.keys(arraySizes).length ? { arraySizes } : {}),
      byteSize,
    }
  }
  return { format: 'json', rootType: typeof value, byteSize }
}

function findReadyByIdempotencyKey(db: Database.Database, sessionId: string, keyHash: string): FileAttachment | null {
  const row = db.prepare(
    "SELECT metadata FROM attachments WHERE session_id = ? AND id LIKE 'fil_%' AND state = 'ready' AND json_extract(metadata, '$.idempotencyKeyHash') = ? LIMIT 1",
  ).get(sessionId, keyHash) as { metadata: string } | undefined
  return row ? stripInternalMetadata(JSON.parse(row.metadata) as StoredFileMetadata) : null
}

function stripInternalMetadata(meta: StoredFileMetadata): FileAttachment {
  const { txStaging: _txStaging, ...clean } = meta
  return clean
}

function validateAndHashIdempotencyKey(key: string): string {
  if (typeof key !== 'string' || !key.length || key.length > 256 || key.trim() !== key || /[\u0000-\u001f\u007f]/.test(key)) {
    throw failure('INVALID_ARGUMENTS', 'Idempotency-Key 必须是 1–256 字符的稳定标识')
  }
  return crypto.createHash('sha256').update(`sandbox.file.upload:${key}`).digest('hex')
}

function normalizeMimeType(raw: string): string {
  const cleaned = String(raw ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (!cleaned || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleaned)) {
    return 'application/octet-stream'
  }
  return cleaned
}

function digest(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function failure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
