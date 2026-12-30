import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { constants, lstatSync, mkdirSync, linkSync, unlinkSync, rmSync, readdirSync } from 'node:fs'
import path from 'node:path'
import {
  FILE_ATTACHMENT_LIMITS,
  isFileAttachmentId,
  projectChatAttachment,
  sandboxChatFilePath,
  type FileAttachment,
  type FileAttachmentCategory,
  type FileAttachmentSource,
  type SandboxFileStorePort,
  type Session, type SessionFilePage,
  type StagedSandboxFileRef,
} from '@keiko/protocol'
import type { SessionFileSearchQuery } from '@keiko/protocol/gateway'
import type Database from 'better-sqlite3'
import { attachmentStorageError, checkAttachmentSpace } from '../attachment-space.js'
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
  chatCopy?: true
}

const DELIVERED_CHAT_FILE = `json_extract(metadata, '$.chatCopy') = 1
  AND json_extract(metadata, '$.sandboxChat') = 1 AND json_extract(metadata, '$.sandboxDelivered') = 1`

/**
 * 会话级通用与沙盒文件存储服务：
 * - 直接复用 Agent 库既有 `attachments` 表（`id = fil_<uuid>`, `metadata.kind = 'file'`），零新表；
 * - 物理目录与对话附件分离：暂存落 `sessions/<id>/sandbox/.staging/`，原子提交移至 `sessions/<id>/sandbox/files/`；
 * - `/inputs` 保留独立文件；`/attachments` 是已送达消息附件的可重建只读投影，不包含草稿和待发消息。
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
    this.assertRealDirectory(this.sandboxRoot(session))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.assertRealDirectory(dir)
    return dir
  }

  /** 在解释器拉起或恢复前重建只读文件名投影；只从已正式送达的本会话记录链接字节。 */
  prepareMessageFilesDirectory(session: Identity): string {
    const dir = this.messageFilesDirectory(session)
    const originals = path.join(resolveSessionStorageDirectory(this.paths, session.agentId, session.id), 'attachments')
    this.assertRealDirectory(this.sandboxRoot(session))
    this.assertRealDirectory(originals)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.assertRealDirectory(dir)
    const rows = this.database(session).prepare(`SELECT id, metadata, storage_key FROM attachments
      WHERE session_id = ? AND id GLOB 'fil_*' AND state = 'ready' AND (${DELIVERED_CHAT_FILE})
      AND EXISTS (SELECT 1 FROM sessions WHERE id = attachments.session_id AND execution_mode = 'sandbox')`)
      .iterate(session.id) as Iterable<Pick<AttachmentRow, 'id' | 'metadata' | 'storage_key'>>
    const stale = new Set(readdirSync(dir))
    for (const row of rows) {
      const file = projectSessionFile(JSON.parse(row.metadata))
      if (file.id !== row.id || !isFileAttachmentId(row.id) || !new RegExp(`^${row.id}\\.[a-z0-9]+$`).test(row.storage_key)) {
        throw failure('ATTACHMENT_INVALID', '沙盒消息附件身份不符')
      }
      const name = path.posix.basename(file.virtualPath)
      const source = path.join(originals, row.storage_key)
      const target = path.join(dir, name)
      const stat = lstatSync(source, { bigint: true, throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size !== BigInt(file.byteSize)) throw failure('ATTACHMENT_NOT_FOUND', '已送达的沙盒消息附件不可用')
      const existing = lstatSync(target, { bigint: true, throwIfNoEntry: false })
      if (!existing || !existing.isFile() || existing.dev !== stat.dev || existing.ino !== stat.ino) {
        if (existing) unlinkSync(target)
        linkSync(source, target)
      }
      stale.delete(name)
    }
    for (const name of stale) unlinkSync(path.join(dir, name))
    return dir
  }

  /** 清理聊天副本时移除其投影；不存在时无需创建目录。 */
  removeMessageFileProjection(session: Identity, file: Pick<FileAttachment, 'id' | 'fileName'>): void {
    const dir = this.messageFilesDirectory(session)
    this.assertRealDirectory(this.sandboxRoot(session))
    this.assertRealDirectory(dir)
    rmSync(path.join(dir, path.posix.basename(sandboxChatFilePath(file))), { force: true })
  }

  /** 列出已提交资源及沙盒会话中已正式送达的消息文件。 */
  async listFiles(sessionId: string): Promise<readonly FileAttachment[]> {
    const session = await this.requireSession(sessionId, 'read')
    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      const rows = db.prepare(`SELECT metadata FROM attachments WHERE ${sessionFilePredicate(session)} ORDER BY created_at ASC, id ASC`)
        .all(session.id) as Pick<AttachmentRow, 'metadata'>[]
      return rows.map((row) => projectSessionFile(JSON.parse(row.metadata)))
    })
  }

  /** 按显示名检索已交付文件；游标与搜索同范围，返回最新的有界结果。 */
  async listFilePage(sessionId: string, query: SessionFileSearchQuery): Promise<SessionFilePage> {
    const { limit = 30, cursor, search } = query
    if (search !== undefined && (typeof search !== 'string' || search.length > 256 || search.includes('\0'))) {
      throw failure('INVALID_ARGUMENTS', '文件搜索词无效或超过 256 字符')
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || cursor !== undefined && !isFileAttachmentId(cursor)) {
      throw failure('INVALID_ARGUMENTS', '文件列表游标无效或分页大小不在 1–100 之间')
    }
    const session = await this.requireSession(sessionId, 'read')
    const db = this.database(session)
    const term = search?.trim()
    const where = sessionFilePredicate(session) + (term ? " AND instr(lower(json_extract(metadata, '$.fileName')), lower(?)) > 0" : '')
    const args = term ? [sessionId, term] : [sessionId]
    const anchor = cursor ? db.prepare('SELECT created_at FROM attachments WHERE ' + where + ' AND id = ?').get(...args, cursor) as { created_at: string } | undefined : undefined
    if (cursor && !anchor) throw failure('INVALID_ARGUMENTS', '文件列表游标失效，请刷新')
    const rows = db.prepare('SELECT id, metadata FROM attachments WHERE ' + where +
      (anchor ? ' AND (created_at, id) < (?, ?)' : '') + ' ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(...args, ...(anchor ? [anchor.created_at, cursor] : []), limit + 1) as AttachmentRow[]
    return { items: rows.slice(0, limit).map((row) => projectSessionFile(JSON.parse(row.metadata))),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null }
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
    const mimeType = normalizeSandboxFileMimeType(input.mimeType)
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
    const mimeType = normalizeSandboxFileMimeType(input.mimeType)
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
   * 校验单件限制 -> 分配无冲突扁平安全名 -> 同盘 hardlink 独占发布到 `sandbox/files/` -> 更新 `attachments.state = 'ready'`。
   */
  commitStagedFilesInTransaction(session: Identity, fileIds: readonly string[]): readonly FileAttachment[] {
    if (!fileIds.length) return []
    const db = this.database(session)
    if (!db.inTransaction) {
      throw failure('STORAGE_CONSISTENCY_ERROR', '沙盒文件发布必须在 Agent SQLite 事务内执行')
    }
    const publishedPaths: string[] = []
    const committed: FileAttachment[] = []
    const stagingToUnlink: string[] = []
    const now = new Date().toISOString()

    try {
      const filesDir = this.ensureCommittedFilesDirectory(session)
      // 调用方会捕获发布失败并提交失败的工具结果，因此本批次需要独立保存点。
      db.transaction(() => {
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
          if (!meta.txStaging || meta.chatCopy || meta.id !== fileId || meta.byteSize > FILE_ATTACHMENT_LIMITS.maxFileBytes) {
            throw failure('ATTACHMENT_INVALID', '不是有效的沙盒暂存文件')
          }
          const stagedPath = this.stagingFilePath(session, fileId)
          // MCP 的文本投影在暂存时已生成；同名数据集也必须始终指向自己的稳定路径。
          const finalFlatName = meta.category === 'mcp_data' ? fileId + '.json' : publishExclusive(filesDir, stagedPath, meta.fileName)
          if (meta.category === 'mcp_data') linkSync(stagedPath, path.join(filesDir, finalFlatName))
          publishedPaths.push(path.join(filesDir, finalFlatName))
          stagingToUnlink.push(stagedPath)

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
      })()
    } catch (error) {
      // 回滚前清理本次已硬链接的目标路径，避免事务回滚后在 files/ 留下孤立可见文件
      for (const target of publishedPaths) {
        try { unlinkSync(target) } catch { /* ignore */ }
      }
      throw attachmentStorageError(error)
    }

    // 外层使用同步 SQLite 事务，微任务执行时结果已确定。若提交本身失败，撤销本批链接。
    queueMicrotask(() => {
      if (!db.open) return
      try {
        const saved = db.prepare("SELECT 1 FROM attachments WHERE id = ? AND session_id = ? AND state = 'ready'")
          .get(committed[0]!.id, session.id)
        for (const target of saved ? stagingToUnlink : publishedPaths) {
          try { unlinkSync(target) } catch { /* 启动对账清理 */ }
        }
      } catch { /* 存储关闭期间不推断提交结果 */ }
    })
    return committed
  }

  /** 丢弃尚未进入 ready 的暂存文件。 */
  async discardStagedFiles(session: Identity, fileIds: readonly string[]): Promise<void> {
    if (!fileIds.length) return
    const db = this.database(session)
    for (const fileId of fileIds) {
      if (!isFileAttachmentId(fileId)) continue
      // 仅处理本会话自己的暂存行。删除前保留原 inode，以便核对系统中断时遗留的未提交硬链接。
      const pending = db.prepare(`SELECT 1 FROM attachments WHERE id = ? AND session_id = ? AND state <> 'ready'
        AND json_extract(metadata, '$.chatCopy') IS NULL`).get(fileId, session.id)
      if (!pending) continue
      const staged = this.stagingFilePath(session, fileId)
      const original = await fs.lstat(staged, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (original?.isFile() && original.nlink > 1n) {
        // 只有发布后中断或回滚时 unlink 失败才需检查目录；正常写入与启动不扫描已保存文件。
        const directory = this.filesDirectory(session)
        this.assertRealDirectory(directory)
        for await (const entry of await fs.opendir(directory)) {
          if (!entry.isFile() || entry.name === '.' || entry.name === '..') continue
          const target = this.committedFilePath(session, entry.name)
          const linked = await fs.lstat(target, { bigint: true })
          if (original.dev === linked.dev && original.ino === linked.ino &&
              !db.prepare("SELECT 1 FROM attachments WHERE session_id = ? AND storage_key = ? AND state = 'ready'").get(session.id, entry.name)) {
            await fs.unlink(target)
          }
        }
      }
      await fs.rm(staged, { force: true })
      db.prepare("DELETE FROM attachments WHERE id = ? AND session_id = ? AND state <> 'ready' AND json_extract(metadata, '$.chatCopy') IS NULL")
        .run(fileId, session.id)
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
      const meta = JSON.parse(row.metadata) as StoredFileMetadata
      if (meta.id !== fileId || meta.kind !== 'file') throw failure('ATTACHMENT_INVALID', '文件记录不匹配')
      if (meta.chatCopy) throw failure('ATTACHMENT_NOT_FOUND', '对话副本不属于沙盒文件')
      const attachment = stripInternalMetadata(meta)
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
        "SELECT id, session_id FROM attachments WHERE id GLOB 'fil_*' AND state <> 'ready' AND json_extract(metadata, '$.chatCopy') IS NULL",
      ).all() as Array<{ id: string; session_id: string }>
      for (const row of pending) {
        const session = { id: row.session_id, agentId }
        await this.discardStagedFiles(session, [row.id])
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
    await checkAttachmentSpace(stagingDir, input.bytes.length)

    const stagingPath = this.stagingFilePath(input.session, fileId)
    const createdAt = new Date().toISOString()
    const metadata: StoredFileMetadata = {
      id: fileId,
      kind: 'file',
      category: input.category,
      fileName: input.fileName,
      virtualPath: '/inputs/' + (input.category === 'mcp_data' ? fileId + '.json' : input.fileName),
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

  private messageFilesDirectory(session: Identity): string {
    return path.join(this.sandboxRoot(session), '.message-files')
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
    } catch (error) { throw attachmentStorageError(error) } finally {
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
  const ext = path.posix.extname(cleaned).slice(0, 32)
  const stemLimit = FILE_ATTACHMENT_LIMITS.maxFileNameLength - ext.length
  return Buffer.from(cleaned.slice(0, stemLimit) + ext).toString('utf8')
}

/** 以硬链接的独占结果判定重名，不扫描历史，也不覆盖数据库外的同名文件。 */
function publishExclusive(directory: string, staged: string, desired: string): string {
  const ext = path.posix.extname(desired).slice(0, 32)
  const stem = path.posix.parse(desired).name
  for (let index = 1; index <= 8; index++) {
    const suffix = index === 1 ? '' : '_' + (index < 5 ? index : crypto.randomUUID())
    let name = stem.slice(0, FILE_ATTACHMENT_LIMITS.maxFileNameLength - suffix.length - ext.length)
    while (Buffer.byteLength(name + suffix + ext) > 255) name = name.slice(0, -1)
    const candidate = Buffer.from(name + suffix + ext).toString('utf8')
    try {
      linkSync(staged, path.join(directory, candidate))
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw failure('SANDBOX_FILE_DELIVERY_FAILED', '同名文件冲突，请重试')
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

/** 沙盒展示同一份已送达消息文件；宿主仍沿用独立资源索引和查询。 */
function sessionFilePredicate(session: Session): string {
  const independent = "json_extract(metadata, '$.chatCopy') IS NULL"
  const scope = session.executionMode === 'sandbox' ? `(${independent} OR (${DELIVERED_CHAT_FILE}))` : independent
  return `session_id = ? AND id GLOB 'fil_*' AND state = 'ready' AND ${scope}`
}

function projectSessionFile(meta: StoredFileMetadata & { sandboxChat?: true; sandboxDelivered?: number }): FileAttachment {
  if (meta.chatCopy && meta.sandboxChat && meta.sandboxDelivered === 1) {
    const file = projectChatAttachment(meta)
    if (file.kind !== 'file' || meta.category !== 'upload' || meta.source?.kind !== 'upload') {
      throw failure('ATTACHMENT_INVALID', '无效的沙盒消息附件')
    }
    return { ...file, category: 'upload', source: { kind: 'upload' }, virtualPath: sandboxChatFilePath(file) }
  }
  return stripInternalMetadata(meta)
}

function stripInternalMetadata(meta: StoredFileMetadata): FileAttachment {
  const { txStaging: _txStaging, chatCopy: _chatCopy, ...clean } = meta
  return clean
}

export function validateAndHashIdempotencyKey(key: string, purpose = 'sandbox.file.upload'): string {
  if (typeof key !== 'string' || !key.length || key.length > 256 || key.trim() !== key || /[\u0000-\u001f\u007f]/.test(key)) {
    throw failure('INVALID_ARGUMENTS', 'Idempotency-Key 必须是 1–256 字符的稳定标识')
  }
  return crypto.createHash('sha256').update(`${purpose}:${key}`).digest('hex')
}

/** MIME 只是附件描述，不作脚本执行许可或内联预览依据。 */
export function normalizeSandboxFileMimeType(raw: string): string {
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
