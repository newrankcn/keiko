import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { constants, lstatSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CHAT_IMAGE_LIMITS, conversationRecordId, parseSessionInputRecord, parseImageAttachmentIds, parseSessionKey,
  type Attachment, type ImageAttachment, type ImageAttachmentPort, type SessionAttachmentPort, type Session } from '@keiko/protocol'
import { inspectChatImage } from '@keiko/pi-runtime'
import type Database from 'better-sqlite3'
import { assertStorageEnum, stringifyStorageJson } from './database/sqlite-value-validation.js'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import { resolveSessionStorageDirectory, type StoragePaths } from './storage-path.js'

type Identity = Pick<Session, 'id' | 'agentId'>
interface AttachmentRow { id: string; session_id: string; metadata: string; storage_key: string; state: string; created_at: string }

/** 附件只能从 staging 发布或进入清理；校验目标状态后按所属 Session 条件更新。 */
function setAttachmentState(db: Database.Database, sessionId: string, id: string, state: 'ready' | 'deleting'): number {
  assertStorageEnum(state, ['ready', 'deleting'], 'attachment target state')
  return db.prepare("UPDATE attachments SET state = ? WHERE id = ? AND session_id = ? AND state = 'staging'")
    .run(state, id, sessionId).changes
}

/** 文件仅归属 Session；ready 后保留到会话删除，维护只收口未完成的文件写入。 */
export class ImageAttachmentService implements ImageAttachmentPort, SessionAttachmentPort {
  private readonly active = new Map<string, number>()
  private readonly maintenanceAfter = new Map<string, { createdAt: string; id: string }>()
  private timer: ReturnType<typeof setInterval> | null = null
  private current: Promise<void> | null = null
  private stopping = false
  private uploads = 0

  constructor(private readonly paths: StoragePaths, private readonly databases: AgentStoreManager,
    private readonly store: StorageFacade, private readonly coordinator: StorageCoordinator) {}

  /** Session 删除与宿主关闭必须等待所有在途归档、读取和维护退出。 */
  isSessionActive(sessionId: string): boolean { return (this.active.get(sessionId) ?? 0) > 0 }

  /** 用户上传验证实际格式和像素；同字节的独立上传仍有自己的附件身份和文件。 */
  async upload(sessionId: string, bytes: Buffer, mimeType: string, fileName: string): Promise<ImageAttachment> {
    if (this.uploads >= CHAT_IMAGE_LIMITS.maxCount) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '同时上传的图片过多，请稍后重试')
    this.uploads++
    try {
      return await this.usingSession(sessionId, async () => {
        const session = await this.requireSession(sessionId, true)
        const dimensions = await inspectChatImage(bytes, mimeType)
        const attachment: ImageAttachment = { id: `img_${crypto.randomUUID()}`, kind: 'image',
          fileName: fileName.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200) || '图片',
          ...dimensions, byteSize: bytes.length, sha256: digest(bytes) }
        await this.persist(session, bytes, attachment)
        return attachment
      })
    } finally { this.uploads-- }
  }

  /** 受管上下文归档复用本会话相同字节的 ready 文件；不写输入绑定或跨会话共享关系。 */
  async archive(session: Identity, image: { data: string; mimeType: string }): Promise<Attachment> {
    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      if (!/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) throw failure('ATTACHMENT_INVALID', '工具图片类型无效')
      const encoded = image.data.replace(/\s/g, '')
      const bytes = Buffer.from(encoded, 'base64')
      if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) throw failure('ATTACHMENT_INVALID', '工具图片编码无效')
      const sha256 = digest(bytes)
      const existing = db.prepare("SELECT metadata FROM attachments WHERE session_id = ? AND state = 'ready' AND json_extract(metadata, '$.sha256') = ? AND json_extract(metadata, '$.mimeType') = ? ORDER BY created_at, id LIMIT 1")
        .get(session.id, sha256, image.mimeType) as { metadata: string } | undefined
      if (existing) {
        const attachment = JSON.parse(existing.metadata) as Attachment
        await this.load(session, attachment)
        return attachment
      }
      const attachment: Attachment = { id: `img_${crypto.randomUUID()}`, kind: 'image', fileName: `image.${extension(image.mimeType)}`,
        mimeType: image.mimeType, byteSize: bytes.length, sha256 }
      await this.persist(session, bytes, attachment)
      return attachment
    })
  }

  /** 恢复描述只授权同 Session 的精确文件身份，不能用任意路径或同 ID 不同摘要替换。 */
  async load(session: Identity, attachment: Attachment): Promise<{ data: string; mimeType: string }> {
    return this.usingSession(session.id, async () => {
      const result = await this.readFile(session, attachment.id)
      if (result.attachment.sha256 !== attachment.sha256 || result.attachment.mimeType !== attachment.mimeType ||
          result.attachment.byteSize !== attachment.byteSize || result.attachment.kind !== attachment.kind) {
        throw failure('ATTACHMENT_INVALID', '附件恢复描述与文件不一致')
      }
      return { data: result.bytes.toString('base64'), mimeType: result.attachment.mimeType }
    })
  }

  /** 输入只接受同 Session 的 ready 图片，允许跨输入复用，不设置消费或到期状态。 */
  async resolve(sessionId: string, ids: readonly string[]): Promise<readonly ImageAttachment[]> {
    parseImageAttachmentIds(ids)
    if (!ids.length) return []
    const session = await this.requireSession(sessionId, true)
    const attachments: ImageAttachment[] = []
    for (const id of ids) {
      const result = await this.usingSession(sessionId, () => this.readFile(session, id))
      const attachment = result.attachment as ImageAttachment
      if (attachment.kind !== 'image' || !(CHAT_IMAGE_LIMITS.mimeTypes as readonly string[]).includes(attachment.mimeType) ||
          !Number.isInteger(attachment.width) || !Number.isInteger(attachment.height) ||
          attachment.width <= 0 || attachment.height <= 0 || attachment.width * attachment.height > CHAT_IMAGE_LIMITS.maxPixels ||
          attachment.byteSize <= 0 || attachment.byteSize > CHAT_IMAGE_LIMITS.maxFileBytes) {
        throw failure('ATTACHMENT_INVALID', '附件不符合聊天图片输入要求')
      }
      attachments.push(attachment)
    }
    if (attachments.reduce((sum, item) => sum + item.byteSize, 0) > CHAT_IMAGE_LIMITS.maxTotalBytes) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '每条消息的图片合计不能超过 20 MiB')
    return attachments
  }

  /** 引导读取校验当前认领输入的清单，队列状态保留在业务记录中。 */
  async readInput(inputRef: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }> {
    const session = await this.requireSession(sessionId, true)
    const input = this.database(session).prepare("SELECT data FROM run_events WHERE id = ? AND session_id = ? AND type IN ('session.input.queued','session.input.dispatching','session.input.delivered','session.input.cancelled','session.input.failed')")
      .get(conversationRecordId(inputRef), sessionId) as { data: string } | undefined
    const record = input ? parseSessionInputRecord(JSON.parse(input.data)) : null
    if (record?.state !== 'dispatching' || record.delivery !== 'steer' || !record.attachmentIds.includes(attachment.id)) throw failure('ATTACHMENT_INVALID', '图片不属于当前已认领输入')
    return this.load(session, attachment)
  }

  /** 初始输入按 Run 当前正式清单校验；附件表本身不保存 Run 归属。 */
  async read(runId: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }> {
    const run = await this.store.getRun(runId)
    if (!run || run.sessionId !== sessionId || !run.attachments?.some((image) => isDeepStrictEqual(image, attachment))) {
      throw failure('ATTACHMENT_INVALID', '图片不属于当前任务输入')
    }
    return this.load({ id: sessionId, agentId: run.agentId }, attachment)
  }

  /** 鉴权后的 HTTP 图片读取，归属和完整性校验与执行恢复一致。 */
  async content(sessionId: string, id: string): Promise<{ bytes: Buffer; attachment: Attachment }> {
    return this.usingSession(sessionId, async () => this.readFile(await this.requireSession(sessionId), id))
  }

  /** Gateway ready 后仅维护未完成写入，ready 文件不作年龄回收。 */
  start(onError: (error: unknown) => void): void {
    if (this.timer || this.stopping) return
    const tick = () => {
      if (this.current || this.stopping) return
      const current = this.cleanup()
      this.current = current
      void current.catch(onError).finally(() => { if (this.current === current) this.current = null })
    }
    this.timer = setInterval(tick, 60_000)
    this.timer.unref()
    tick()
  }

  /** 等待当前维护退出；HTTP 和 Runtime 停止后仍有文件在途时拒绝关闭数据库。 */
  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.current?.catch(() => undefined)
    if (this.active.size) throw failure('SESSION_BUSY', '附件文件仍在使用中')
  }

  private async persist(session: Identity, bytes: Buffer, attachment: Attachment): Promise<void> {
    const db = this.database(session)
    if (db.inTransaction) throw failure('STORAGE_CONSISTENCY_ERROR', '附件归档必须先于业务事务')
    this.coordinator.assertAdmissionHealthy()
    const storageKey = `${attachment.id}.${extension(attachment.mimeType)}`
    const row: AttachmentRow = { id: attachment.id, session_id: session.id, metadata: stringifyStorageJson(attachment), storage_key: storageKey, state: 'staging', created_at: new Date().toISOString() }
    assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
    // Session 文件门禁已在归档前占用；短同步登记不重入调用方可能持有的全局准入。
    db.prepare("INSERT INTO attachments(id, session_id, metadata, storage_key, state, created_at) VALUES (?, ?, ?, ?, 'staging', ?)")
      .run(attachment.id, session.id, row.metadata, storageKey, row.created_at)
    try {
      const directory = this.directory(session)
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      this.directory(session)
      const temporary = this.temporary(session, attachment.id)
      const file = await fs.open(temporary, 'wx', 0o600)
      try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      // link 以独占方式发布完整文件，不覆盖已有目标；临时名与正式名位于同一文件系统。
      await fs.link(temporary, this.filePath(session, row))
      await fs.unlink(temporary)
      const changed = setAttachmentState(this.database(session), session.id, attachment.id, 'ready')
      if (changed !== 1) throw failure('STORAGE_CONSISTENCY_ERROR', '附件归档登记已变化')
    } catch (error) {
      setAttachmentState(db, session.id, attachment.id, 'deleting')
      await this.removeIncomplete(session, row).catch(() => undefined)
      throw error
    }
  }

  private async readFile(session: Identity, id: string): Promise<{ bytes: Buffer; attachment: Attachment }> {
    parseImageAttachmentIds([id])
    const row = this.database(session).prepare('SELECT * FROM attachments WHERE id = ? AND session_id = ?').get(id, session.id) as AttachmentRow | undefined
    if (row) assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
    if (!row || row.state !== 'ready') throw failure('ATTACHMENT_NOT_FOUND', '附件不存在或尚未就绪')
    const attachment = JSON.parse(row.metadata) as Attachment
    try {
      const file = await fs.open(this.filePath(session, row), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size !== attachment.byteSize) throw failure('ATTACHMENT_INVALID', '附件文件已损坏')
        const bytes = await file.readFile()
        if (digest(bytes) !== attachment.sha256) throw failure('ATTACHMENT_INVALID', '附件文件已损坏')
        return { bytes, attachment }
      } finally { await file.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw failure('ATTACHMENT_NOT_FOUND', '附件文件不存在')
      throw error
    }
  }

  private async cleanup(): Promise<void> {
    let remaining = 100
    let firstError: unknown
    for (const identity of this.databases.listDatabases()) {
      if (!remaining || this.stopping) break
      const agentId = identity.agentId!
      const db = this.databases.getDatabase(agentId)
      const after = this.maintenanceAfter.get(agentId)
      const limit = remaining
      const rows = db.prepare("SELECT * FROM attachments WHERE state <> 'ready' AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?")
        .all(after?.createdAt ?? '', after?.createdAt ?? '', after?.id ?? '', limit) as AttachmentRow[]
      remaining -= rows.length
      const last = rows.at(-1)
      if (last && rows.length === limit) this.maintenanceAfter.set(agentId, { createdAt: last.created_at, id: last.id })
      else this.maintenanceAfter.delete(agentId)
      for (const row of rows) {
        assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
        if (this.stopping || this.isSessionActive(row.session_id)) continue
        const session = { id: row.session_id, agentId }
        if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(session.id)) continue
        try {
          await this.usingSession(session.id, async () => {
            if (row.state === 'staging') {
              try {
                const file = await fs.open(this.filePath(session, row), constants.O_RDONLY | constants.O_NOFOLLOW)
                try {
                  const stat = await file.stat()
                  const metadata = JSON.parse(row.metadata) as Attachment
                  if (!stat.isFile() || stat.size !== metadata.byteSize || digest(await file.readFile()) !== metadata.sha256) throw failure('ATTACHMENT_INVALID', '未完成附件内容不一致')
                } finally { await file.close() }
                setAttachmentState(db, session.id, row.id, 'ready')
                await fs.rm(this.temporary(session, row.id), { force: true })
                return
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code
                if (code !== 'ENOENT' && code !== 'ATTACHMENT_INVALID') throw error
              }
              setAttachmentState(db, session.id, row.id, 'deleting')
            }
            await this.removeIncomplete(session, row)
          })
        } catch (error) { firstError ??= error }
      }
    }
    if (firstError) throw firstError
  }

  private async removeIncomplete(session: Identity, row: AttachmentRow): Promise<void> {
    const db = this.database(session)
    if (!(db.prepare("SELECT 1 FROM attachments WHERE id = ? AND session_id = ? AND state = 'deleting'").get(row.id, session.id))) return
    await fs.rm(this.temporary(session, row.id), { force: true })
    await fs.rm(this.filePath(session, row), { force: true })
    db.prepare("DELETE FROM attachments WHERE id = ? AND session_id = ? AND state = 'deleting'").run(row.id, session.id)
  }

  private database(session: Identity) {
    this.databases.assertAvailable(session.agentId)
    const db = this.databases.getDatabase(session.agentId)
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ? AND agent_id = ?').get(session.id, session.agentId)) throw failure('SESSION_NOT_FOUND', '附件会话不存在')
    return db
  }

  private filePath(session: Identity, row: AttachmentRow): string {
    parseImageAttachmentIds([row.id])
    if (!new RegExp(`^${row.id}\\.[a-z0-9]+$`).test(row.storage_key)) throw failure('ATTACHMENT_INVALID', '附件存储文件名无效')
    return path.join(this.directory(session), row.storage_key)
  }

  private temporary(session: Identity, id: string): string { return path.join(this.directory(session), `.${id}.tmp`) }

  private directory(session: Identity): string {
    const directory = path.join(resolveSessionStorageDirectory(this.paths, session.agentId, session.id), 'attachments')
    try {
      const stat = lstatSync(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('ATTACHMENT_INVALID', '附件目录无效')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return directory
  }

  private async requireSession(id: string, writable = false): Promise<Session> {
    const session = await this.store.getSession(id)
    if (!session) throw failure('SESSION_NOT_FOUND', '会话不存在')
    if (writable) {
      if (parseSessionKey(session.sessionKey).kind !== 'local') throw failure('SESSION_CHANNEL_MISMATCH', '外部会话不能从聊天界面上传图片')
      await this.store.assertSessionUsable(id)
    }
    return session
  }

  private async usingSession<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.stopping) throw failure('GATEWAY_NOT_READY', '附件服务正在关闭')
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    try { return await operation() } finally {
      const count = this.active.get(id)! - 1
      if (count) this.active.set(id, count)
      else this.active.delete(id)
    }
  }
}

function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex') }

/** 后缀只表达实际 MIME；未知工具图片使用 img，用户上传仍严格限定既有格式。 */
function extension(mimeType: string): string {
  const formats: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/tiff': 'tiff', 'image/avif': 'avif', 'image/x-icon': 'ico' }
  return formats[mimeType] ?? 'img'
}

function failure(code: string, message: string): Error { return Object.assign(new Error(message), { code }) }
