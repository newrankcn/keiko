import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { constants, lstatSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { attachmentStorageError, checkAttachmentSpace } from './attachment-space.js'
import { AttachmentDocumentReader } from './attachment-document-reader.js'
import { CHAT_STAGING_MS, assertMessageAttachmentSource, deliveredAttachment, isAcceptedAttachmentList, messageAttachments,
  type StoredChatAttachment } from './database/sqlite-chat-attachments.js'
import { sanitizeSandboxFileName, validateAndHashIdempotencyKey, type SandboxFileStore } from './sandbox/sandbox-file-store.js'
import { ATTACHMENT_DOCUMENT_TOOL_NAME, CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_MIME_TYPES, SANDBOX_CHAT_ATTACHMENT_LIMITS, detectChatDocumentFormat,
  inspectChatBytes, isFileAttachmentId, parseChatAttachmentIds, parseChatAttachments, projectChatAttachment,
  type ChatAttachment, type ChatAttachmentPort, type ChatAttachmentReadContext, type ChatAttachmentReuse, type ChatDocumentReadOptions,
  type ChatDocumentReadResult, type ChatFileAttachment, CHAT_IMAGE_LIMITS, conversationRecordId, parseSessionInputRecord, parseImageAttachmentIds, parseSessionKey,
  type Attachment, type ChannelInboundImageReader, type ImageAttachment, type ImageInputModelError,
  type SessionAttachmentPort, type Session } from '@keiko/protocol'
import { inspectChatImage } from '@keiko/pi-runtime'
import type Database from 'better-sqlite3'
import { assertStorageEnum, stringifyStorageJson } from './database/sqlite-value-validation.js'
import type { AgentStoreManager } from './database/agent-store-manager.js'
import type { StorageFacade } from './database/storage-facade.js'
import type { StorageCoordinator } from './database/storage-coordinator.js'
import { resolveSessionStorageDirectory, type StoragePaths } from './storage-path.js'

type Identity = Pick<Session, 'id' | 'agentId'>
interface AttachmentRow { id: string; session_id: string; metadata: string; storage_key: string; state: string; created_at: string }
const CHANNEL_IMAGE_PREPARATION_TIMEOUT_MS = 30_000

/** 附件只能从 staging 发布或进入清理；校验目标状态后按所属 Session 条件更新。 */
function setAttachmentState(db: Database.Database, sessionId: string, id: string, state: 'ready' | 'deleting'): number {
  assertStorageEnum(state, ['ready', 'deleting'], 'attachment target state')
  return db.prepare("UPDATE attachments SET state = ? WHERE id = ? AND session_id = ? AND state = 'staging'")
    .run(state, id, sessionId).changes
}

/** 共用聊天副本与原生图片的只读归档；只有新版聊天副本受消息引用生命周期控制。 */
export class ChatAttachmentService implements ChatAttachmentPort, SessionAttachmentPort {
  private readonly active = new Map<string, number>()
  private readonly maintenanceAfter = new Map<string, { sessionId: string; createdAt: string; id: string }>()
  private timer: ReturnType<typeof setInterval> | null = null
  private current: Promise<void> | null = null
  private stopping = false
  private uploads = 0
  private readonly documents = new AttachmentDocumentReader()

  /** 只在受限解析器随宿主完整交付时声明新文档类型。 */
  get supportsDocuments(): boolean { return this.documents.available }

  constructor(private readonly paths: StoragePaths, private readonly databases: AgentStoreManager,
    private readonly store: StorageFacade, private readonly coordinator: StorageCoordinator,
    private readonly modelError: (agentId: string, sessionModelId?: string | null) => ImageInputModelError | undefined,
    private readonly files?: SandboxFileStore) {}

  /** Session 删除与宿主关闭必须等待所有在途归档、读取和维护退出。 */
  isSessionActive(sessionId: string): boolean { return (this.active.get(sessionId) ?? 0) > 0 }

  /** 扩展仍只可向本地会话上传。 */
  upload(sessionId: string, bytes: Buffer, mimeType: string, fileName: string): Promise<ChatAttachment> {
    return this.uploadChat(sessionId, bytes, mimeType, fileName, false)
  }

  /** 仅 Desktop/Web 本地消息开放经结构验证的 PDF/Excel，扩展入口不扩权。 */
  uploadFromWeb(sessionId: string, bytes: Buffer, mimeType: string, fileName: string, key?: string): Promise<ChatAttachment> {
    return this.uploadChat(sessionId, bytes, mimeType, fileName, true, key)
  }

  private async uploadChat(sessionId: string, bytes: Buffer, mimeType: string, fileName: string, fromWeb: boolean, key?: string): Promise<ChatAttachment> {
    if (!bytes.length) throw failure('ATTACHMENT_INVALID', '不能添加空文件')
    if (bytes.length > CHAT_ATTACHMENT_LIMITS.maxFileBytes) throw failure('ATTACHMENT_TOO_LARGE', '单个附件不能超过 10 MiB')
    if (this.uploads >= CHAT_ATTACHMENT_LIMITS.maxCount) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '同时上传的附件过多，请稍后重试')
    this.uploads++
    try {
      return await this.usingSession(sessionId, async () => {
        const session = await this.requireSession(sessionId, fromWeb ? 'chat-write' : 'local-write')
        const local = parseSessionKey(session.sessionKey).kind === 'local'
        const sandbox = local && session.executionMode === 'sandbox'
        const documentFormat = local && fromWeb ? detectChatDocumentFormat(bytes) : undefined
        const kind = documentFormat ? 'file' : local && (!sandbox || fromWeb) ? inspectChatBytes(bytes, fileName) : 'image'
        if (fromWeb && kind === 'image') {
          const code = this.modelError(session.agentId, session.modelId)
          if (code) throw failure(code, code === 'MODEL_IMAGE_UNSUPPORTED'
            ? '当前模型不支持图片，请选择支持视觉的模型' : '当前会话没有可用模型，请先选择已启用的模型')
        }
        const common = { fileName: sanitizeSandboxFileName(fileName), byteSize: bytes.length, sha256: digest(bytes) }
        const attachment: ChatAttachment = kind === 'file'
          ? { ...common, id: 'fil_' + crypto.randomUUID(), kind, mimeType: documentFormat ? CHAT_DOCUMENT_MIME_TYPES[documentFormat] : 'text/plain',
              ...(documentFormat ? { documentFormat } : {}) }
          : { ...common, id: 'img_' + crypto.randomUUID(), kind, ...await inspectChatImage(bytes, local ? undefined : mimeType) }
        if (!local) {
          await this.persist(session, bytes, attachment)
          return attachment
        }
        const keyHash = key === undefined ? undefined : validateAndHashIdempotencyKey(key, 'chat.upload')
        const db = this.database(session)
        const findPrevious = (): ChatAttachment | undefined => {
          if (!keyHash) return undefined
          const previous = db.prepare(`SELECT metadata FROM attachments WHERE session_id = ? AND json_extract(metadata, '$.chatCopy') = 1 AND json_extract(metadata, '$.idempotencyKeyHash') = ?
            AND (state = 'ready' OR (state = 'staging' AND created_at > ?)) LIMIT 1`)
            .get(sessionId, keyHash, new Date(Date.now() - CHAT_STAGING_MS).toISOString()) as { metadata: string } | undefined
          if (!previous) return undefined
          const meta = JSON.parse(previous.metadata) as StoredChatAttachment
          if (meta.fileName !== common.fileName || meta.sha256 !== common.sha256 || meta.mimeType !== attachment.mimeType || meta.kind !== kind ||
              meta.documentFormat !== documentFormat || (sandbox && kind === 'file' && meta.chatFileAdmission !== 1)) {
            throw failure('IDEMPOTENCY_CONFLICT', '上传键已绑定其他附件')
          }
          if (meta.uploadComplete === false) throw failure('SESSION_BUSY', '附件仍在上传，请稍后重试')
          return projectChatAttachment(meta)
        }
        const previous = findPrevious()
        if (previous) return previous
        if (documentFormat) {
          // 结构验证不占写事务；验证完成还要复核是否已有并发请求登记了相同键。
          await this.documents.inspect(documentFormat, bytes)
          await this.store.assertSessionUsable(session.id)
          const accepted = findPrevious()
          if (accepted) return accepted
        }
        const pending = db.prepare(`SELECT COUNT(*) FROM attachments WHERE session_id = ? AND state <> 'ready' AND state = 'staging'
          AND created_at > ? AND json_extract(metadata, '$.chatCopy') = 1`).pluck().get(sessionId, new Date(Date.now() - CHAT_STAGING_MS).toISOString()) as number
        if (pending >= 64) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '待发送的临时附件过多，请稍后重试')
        await this.stage(session, bytes, attachment, false, { chatCopy: true, uploadComplete: false,
          ...(keyHash ? { idempotencyKeyHash: keyHash } : {}), ...(kind === 'file' ? { chatFileAdmission: 1, category: 'upload', source: { kind: 'upload' } } : {}),
          ...(sandbox && kind === 'file' ? { sandboxChat: true } : {}) })
        return attachment
      })
    } finally { this.uploads-- }
  }

  /** 在锁外顺序准备企微原图，保持会话门禁直到发布或清理结束；publish 只能在原收件事务内执行。 */
  async prepareChannelImages(session: Identity, ids: readonly string[], read: ChannelInboundImageReader, isCurrent: () => boolean,
    finish: (publish: () => void) => Promise<void>): Promise<void> {
    parseImageAttachmentIds(ids)
    const signal = AbortSignal.timeout(CHANNEL_IMAGE_PREPARATION_TIMEOUT_MS)
    const assertCurrent = () => {
      if (!isCurrent()) throw failure('CHANNEL_IMAGE_PREPARATION_INTERRUPTED', '渠道图片回调已失效')
      if (signal.aborted) throw failure('CHANNEL_IMAGE_DOWNLOAD_FAILED', '渠道图片准备超时')
    }
    await this.usingSession(session.id, async () => {
      const staged: AttachmentRow[] = []
      let remaining: number = CHAT_IMAGE_LIMITS.maxTotalBytes
      try {
        for (const [index, id] of ids.entries()) {
          assertCurrent()
          const maxBytes = Math.min(remaining, CHAT_IMAGE_LIMITS.maxFileBytes)
          if (!maxBytes) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '每条消息的图片合计不能超过 20 MiB')
          let payload: Uint8Array
          try { payload = await read(index, maxBytes, signal) } catch (error) {
            if (remaining < CHAT_IMAGE_LIMITS.maxFileBytes && (error as NodeJS.ErrnoException | null)?.code === 'ATTACHMENT_TOO_LARGE') {
              throw failure('ATTACHMENT_LIMIT_EXCEEDED', '每条消息的图片合计不能超过 20 MiB')
            }
            throw error
          }
          assertCurrent()
          if (payload.byteLength > remaining) throw failure('ATTACHMENT_LIMIT_EXCEEDED', '每条消息的图片合计不能超过 20 MiB')
          if (payload.byteLength > CHAT_IMAGE_LIMITS.maxFileBytes) throw failure('ATTACHMENT_TOO_LARGE', '单张图片不能超过 10 MiB')
          const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
          const dimensions = await inspectChatImage(bytes)
          assertCurrent()
          const attachment: ImageAttachment = { id, kind: 'image', fileName: `图片-${index + 1}.${extension(dimensions.mimeType)}`,
            ...dimensions, byteSize: bytes.length, sha256: digest(bytes) }
          staged.push(await this.stage(session, bytes, attachment, true))
          remaining -= bytes.length
        }
        await finish(() => {
          assertCurrent()
          const db = this.database(session)
          if (!db.inTransaction) throw failure('STORAGE_CONSISTENCY_ERROR', '渠道图片必须与原收件同时发布')
          const publish = db.prepare(`UPDATE attachments SET state = 'ready', metadata = json_remove(metadata, '$.channelStaging')
            WHERE id = ? AND session_id = ? AND state = 'staging' AND json_extract(metadata, '$.channelStaging') = 1`)
          for (const row of staged) if (publish.run(row.id, session.id).changes !== 1) {
            throw failure('STORAGE_CONSISTENCY_ERROR', '待发布的渠道附件已变化')
          }
        })
      } catch (error) {
        for (const row of staged) await this.discardStaging(session, row).catch(() => undefined)
        throw error
      }
    })
  }

  /** 归档不能重入存储准入锁。首条输入按创建事件定位，引导按当前认领定位，均不扫描历史附件。 */
  inputAttachments(session: Identity, runId: string, inputRef?: string): readonly ChatAttachment[] {
    const db = this.database(session)
    if (inputRef !== undefined) {
      const input = this.claimedSteer(db, session.id, inputRef)
      if (input.runId !== runId) throw failure('ATTACHMENT_INVALID', '引导不属于当前任务')
      return messageAttachments(db, session.id, input.attachmentIds)
    }
    const row = db.prepare(`SELECT b.data FROM run_events c JOIN run_events b
      ON b.id = CAST(json_extract(c.data, '$.inputSourceRef') AS INTEGER) AND b.session_id = c.session_id AND b.run_id = c.run_id
      WHERE c.session_id = ? AND c.run_id = ? AND c.type = 'run.created'
      AND b.type = 'custom.host_message' AND json_extract(b.data, '$.data.role') = 'user'`)
      .get(session.id, runId) as { data: string } | undefined
    if (!row) throw failure('ATTACHMENT_INVALID', '找不到原始任务输入')
    return parseChatAttachments(JSON.parse(row.data).data.attachments, 'sandbox')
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
      const existing = db.prepare("SELECT metadata FROM attachments WHERE session_id = ? AND state = 'ready' AND json_extract(metadata, '$.kind') = 'image' AND json_extract(metadata, '$.sha256') = ? AND json_extract(metadata, '$.mimeType') = ? ORDER BY created_at, id LIMIT 1")
        .get(session.id, sha256, image.mimeType) as { metadata: string } | undefined
      const match = existing ? JSON.parse(existing.metadata) as Attachment & { chatCopy?: boolean } : undefined
      // 未送达队列项还可被撤回，不能让在途归档依赖尚无正式消息保护的聊天副本。
      if (match && (!match.chatCopy || deliveredAttachment(db, session.id, match.id))) {
        await this.load(session, match)
        return { id: match.id, kind: match.kind, byteSize: match.byteSize, mimeType: match.mimeType,
          sha256: match.sha256, fileName: match.fileName }
      }
      const attachment: Attachment = { id: `img_${crypto.randomUUID()}`, kind: 'image', fileName: `image.${extension(image.mimeType)}`,
        mimeType: image.mimeType, byteSize: bytes.length, sha256 }
      await this.persist(session, bytes, attachment)
      return attachment
    })
  }

  /** 恢复描述只授权同 Session 的精确文件身份，不能用任意路径或同 ID 不同摘要替换。 */
  async load(session: Identity, attachment: Attachment): Promise<{ data: string; mimeType: string }> {
    if (attachment.kind !== 'image') throw failure('ATTACHMENT_INVALID', '原生图片槽位不能加载文本附件')
    return this.usingSession(session.id, async () => {
      const result = await this.readFile(session, attachment.id)
      if (result.attachment.sha256 !== attachment.sha256 || result.attachment.mimeType !== attachment.mimeType ||
          result.attachment.byteSize !== attachment.byteSize || result.attachment.kind !== attachment.kind) {
        throw failure('ATTACHMENT_INVALID', '附件恢复描述与文件不一致')
      }
      return { data: result.bytes.toString('base64'), mimeType: result.attachment.mimeType }
    })
  }

  /** 文件 I/O 在受理事务前完成；旧沙盒限制只适用于 Gateway 核实的原清单。 */
  async resolve(sessionId: string, ids: readonly string[], local = false, reuse?: ChatAttachmentReuse): Promise<readonly ChatAttachment[]> {
    parseChatAttachmentIds(ids)
    if (!ids.length) return []
    const session = await this.requireSession(sessionId, 'chat-write')
    const sandbox = session.executionMode === 'sandbox'
    if (!local || parseSessionKey(session.sessionKey).kind !== 'local') parseImageAttachmentIds(ids)
    return this.usingSession(sessionId, async () => {
      const db = this.database(session)
      const existing = sandbox && local && reuse !== undefined && isAcceptedAttachmentList(db, sessionId, ids, reuse)
      const exists = db.prepare(`SELECT 1 FROM attachments WHERE session_id = ? AND id = ? AND (state = 'ready'
        OR (? AND state = 'staging' AND created_at > ? AND json_extract(metadata, '$.chatCopy') = 1 AND json_extract(metadata, '$.uploadComplete') = 1))`)
      const cutoff = new Date(Date.now() - CHAT_STAGING_MS).toISOString()
      const unavailableAttachmentIds = ids.filter((id) => !exists.get(sessionId, id, existing ? 0 : 1, cutoff))
      if (unavailableAttachmentIds.length) throw Object.assign(failure('ATTACHMENT_NOT_FOUND', '附件已失效，请重试以重新上传'), { unavailableAttachmentIds })
      const items: ChatAttachment[] = []
      for (const id of ids) {
        const { bytes, attachment } = await this.readFile(session, id, existing ? 'accepted' : 'submit')
        if (attachment.id !== id) throw failure('ATTACHMENT_INVALID', '附件身份不符')
        assertMessageAttachmentSource(attachment, sandbox, !existing)
        if (attachment.kind === 'file' && !existing && !attachment.documentFormat && inspectChatBytes(bytes, attachment.fileName) !== 'file') {
          throw failure('ATTACHMENT_INVALID', '附件不是 UTF-8 文本')
        }
        items.push(projectChatAttachment(attachment))
      }
      return parseChatAttachments(items, existing ? 'sandbox' : 'host')
    })
  }

  /** 文本工具接口保持不变，旧沙盒原始数据仍由 Python 读取。 */
  async readText(context: ChatAttachmentReadContext, id: string, signal: AbortSignal): Promise<string> {
    return this.withDeliveredFile(context, id, signal, async (item, load, sandbox) => {
      if (item.documentFormat) throw failure('ATTACHMENT_INVALID', `PDF 和 Excel 请用 ${ATTACHMENT_DOCUMENT_TOOL_NAME} 读取`)
      const dataFileError = () => failure('ATTACHMENT_INVALID', '此附件不适合按文本读取，请通过沙盒 Python 按附件路径处理')
      if (sandbox && item.byteSize > CHAT_ATTACHMENT_LIMITS.maxFileBytes) throw dataFileError()
      const bytes = await load()
      try {
        if (inspectChatBytes(bytes, item.fileName) !== 'file') throw failure('ATTACHMENT_INVALID', '附件不是 UTF-8 文本')
      } catch (error) {
        if (sandbox) throw dataFileError()
        throw error
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    })
  }

  /** 文档只读取带宿主格式标记的正式用户附件；不授予旧数据、工作区或工具产物读取权限。 */
  async readDocument(context: ChatAttachmentReadContext, id: string, options: ChatDocumentReadOptions, budget: number, signal: AbortSignal): Promise<ChatDocumentReadResult> {
    return this.withDeliveredFile(context, id, signal, async (item, load) => {
      if (!item.documentFormat) throw failure('ATTACHMENT_INVALID', '仅支持已验证并送达的 PDF 或 Excel 附件')
      return this.documents.read(item.documentFormat, await load(), options, budget, signal)
    })
  }

  /** 正式消息授予读取；取字节前、取字节后及返回前均核对活动 Run 与不变的附件身份。 */
  private async withDeliveredFile<T>(context: ChatAttachmentReadContext, id: string, signal: AbortSignal,
    read: (item: ChatFileAttachment, load: () => Promise<Buffer>, sandbox: boolean) => Promise<T>): Promise<T> {
    const session = await this.requireSession(context.sessionId)
    if (!isFileAttachmentId(id) || session.agentId !== context.agentId || parseSessionKey(session.sessionKey).kind !== 'local') {
      throw failure('ATTACHMENT_INVALID', '仅限读取当前本地会话的附件')
    }
    return this.usingSession(session.id, async () => {
      const db = this.database(session)
      const authorize = (): ChatFileAttachment => {
        signal.throwIfAborted()
        const item = deliveredAttachment(db, session.id, id)
        if (!item || item.kind !== 'file' || !db.prepare("SELECT 1 FROM runs WHERE id = ? AND session_id = ? AND status = 'running'").get(context.runId, session.id)) {
          throw failure('ATTACHMENT_NOT_FOUND', '当前任务没有可读取的已送达附件')
        }
        return item
      }
      const item = authorize()
      const load = async () => {
        const { bytes, attachment } = await this.readFile(session, id)
        if (!isDeepStrictEqual(authorize(), projectChatAttachment(attachment))) throw failure('ATTACHMENT_INVALID', '附件身份或内容已变化')
        return bytes
      }
      const result = await read(item, load, session.executionMode === 'sandbox')
      if (!isDeepStrictEqual(authorize(), item)) throw failure('ATTACHMENT_INVALID', '附件身份或内容已变化')
      return result
    })
  }

  private claimedSteer(db: Database.Database, sessionId: string, inputRef: string) {
    const input = db.prepare("SELECT data FROM run_events WHERE id = ? AND session_id = ? AND type = 'session.input.dispatching'")
      .get(conversationRecordId(inputRef), sessionId) as { data: string } | undefined
    const record = input ? parseSessionInputRecord(JSON.parse(input.data)) : null
    if (record?.state !== 'dispatching' || record.delivery !== 'steer') throw failure('ATTACHMENT_INVALID', '引导输入未被认领')
    return record
  }

  /** 引导读取校验当前认领输入的清单，队列状态保留在业务记录中。 */
  async readInput(inputRef: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }> {
    const session = await this.requireSession(sessionId, 'chat-write')
    const record = this.claimedSteer(this.database(session), sessionId, inputRef)
    if (!record.attachmentIds.includes(attachment.id)) throw failure('ATTACHMENT_INVALID', '图片不属于当前已认领输入')
    return this.load(session, attachment)
  }

  /** 初始输入按 Run 当前正式清单校验；附件表本身不保存 Run 归属。 */
  async read(runId: string, sessionId: string, attachment: ImageAttachment): Promise<{ data: string; mimeType: string }> {
    const run = await this.store.getRun(runId)
    if (!run || run.sessionId !== sessionId || !run.attachments?.some((item) => isDeepStrictEqual(item, attachment))) {
      throw failure('ATTACHMENT_INVALID', '图片不属于当前任务输入')
    }
    return this.load({ id: sessionId, agentId: run.agentId }, attachment)
  }

  /** 鉴权后的附件读取，归属和完整性校验与执行恢复一致。 */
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
    const row = await this.stage(session, bytes, attachment)
    try {
      if (setAttachmentState(this.database(session), session.id, attachment.id, 'ready') !== 1) {
        throw failure('STORAGE_CONSISTENCY_ERROR', '附件归档登记已变化')
      }
    } catch (error) {
      await this.discardStaging(session, row).catch(() => undefined)
      throw error
    }
  }

  /** staging 文件对读取者不可见；渠道标记使维护不能在重启后单独发布其中一张。 */
  private async stage(session: Identity, bytes: Buffer, attachment: Attachment, channelStaging = false, chat?: Record<string, unknown>): Promise<AttachmentRow> {
    const db = this.database(session)
    if (db.inTransaction) throw failure('STORAGE_CONSISTENCY_ERROR', '附件归档必须先于业务事务')
    this.coordinator.assertAdmissionHealthy()
    const storageKey = `${attachment.id}.${extension(attachment.mimeType)}`
    const metadata = channelStaging ? { ...attachment, channelStaging: true } : { ...attachment, ...chat }
    const row: AttachmentRow = { id: attachment.id, session_id: session.id, metadata: stringifyStorageJson(metadata), storage_key: storageKey, state: 'staging', created_at: new Date().toISOString() }
    // Session 文件门禁已在归档前占用；短同步登记不重入调用方可能持有的全局准入。
    db.prepare("INSERT INTO attachments(id, session_id, metadata, storage_key, state, created_at) VALUES (?, ?, ?, ?, 'staging', ?)")
      .run(attachment.id, session.id, row.metadata, storageKey, row.created_at)
    try {
      const directory = this.directory(session)
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      this.directory(session)
      await checkAttachmentSpace(directory, bytes.length)
      const temporary = this.temporary(session, attachment.id)
      const file = await fs.open(temporary, 'wx', 0o600)
      try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      // link 以独占方式落盘完整文件，不覆盖已有目标；只有 ready 行可对外读取。
      await fs.link(temporary, this.filePath(session, row))
      await fs.unlink(temporary)
      if (chat) db.prepare("UPDATE attachments SET metadata = json_set(metadata, '$.uploadComplete', 1) WHERE id = ? AND state = 'staging'").run(row.id)
      return row
    } catch (error) {
      await this.discardStaging(session, row).catch(() => undefined)
      throw error
    }
  }

  private async discardStaging(session: Identity, row: AttachmentRow): Promise<void> {
    setAttachmentState(this.database(session), session.id, row.id, 'deleting')
    await this.removeIncomplete(session, row)
  }

  private async readFile(session: Identity, id: string, access: 'read' | 'submit' | 'accepted' = 'read'): Promise<{ bytes: Buffer; attachment: StoredChatAttachment }> {
    parseChatAttachmentIds([id])
    const row = this.database(session).prepare('SELECT * FROM attachments WHERE id = ? AND session_id = ?').get(id, session.id) as AttachmentRow | undefined
    if (row) assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
    const meta = row ? JSON.parse(row.metadata) as StoredChatAttachment : undefined
    if (!row || !meta || row.state !== 'ready' && !(access === 'submit' && row.state === 'staging' && meta.chatCopy && meta.uploadComplete &&
        Date.parse(row.created_at) > Date.now() - CHAT_STAGING_MS)) throw failure('ATTACHMENT_NOT_FOUND', '附件不存在或尚未就绪')
    const maxBytes = access === 'accepted' && meta.kind === 'file' && meta.sandboxChat
      ? SANDBOX_CHAT_ATTACHMENT_LIMITS.maxFileBytes : CHAT_ATTACHMENT_LIMITS.maxFileBytes
    if (access !== 'read' && meta.byteSize > maxBytes) throw failure('ATTACHMENT_TOO_LARGE', `单个附件不能超过 ${maxBytes / (1024 ** 2)} MiB`)
    if (isFileAttachmentId(id) && !meta.chatCopy) {
      if (!this.files) throw failure('ATTACHMENT_NOT_FOUND', '会话文件服务不可用')
      return this.files.readFileContent(session.id, id)
    }
    if (meta.id !== id || (meta.kind === 'file') !== isFileAttachmentId(id)) throw failure('ATTACHMENT_INVALID', '附件身份不符')
    const attachment = access === 'read' && meta.chatCopy ? projectChatAttachment(meta) : meta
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
      const rows = db.prepare(`SELECT * FROM attachments WHERE state <> 'ready'
        AND (session_id, created_at, id) > (?, ?, ?)
        AND (id GLOB 'img_*' OR json_extract(metadata, '$.chatCopy') = 1)
        AND (state = 'deleting' OR created_at <= ? OR json_extract(metadata, '$.chatCopy') IS NULL)
        ORDER BY session_id, created_at, id LIMIT ?`)
        .all(after?.sessionId ?? '', after?.createdAt ?? '', after?.id ?? '', new Date(Date.now() - CHAT_STAGING_MS).toISOString(), limit) as AttachmentRow[]
      remaining -= rows.length
      const last = rows.at(-1)
      if (last && rows.length === limit) this.maintenanceAfter.set(agentId, { sessionId: last.session_id, createdAt: last.created_at, id: last.id })
      else this.maintenanceAfter.delete(agentId)
      for (const row of rows) {
        assertStorageEnum(row.state, ['staging', 'ready', 'deleting'], 'attachment state')
        if (this.stopping || this.isSessionActive(row.session_id)) continue
        const session = { id: row.session_id, agentId }
        if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(session.id)) continue
        try {
          await this.usingSession(session.id, async () => {
            if ((JSON.parse(row.metadata) as { chatCopy?: boolean }).chatCopy) {
              if (row.state === 'staging' && Date.parse(row.created_at) > Date.now() - CHAT_STAGING_MS) return
              if (row.state === 'staging') setAttachmentState(db, session.id, row.id, 'deleting')
              await this.removeIncomplete(session, row)
              return
            }
            const metadata = row.state === 'staging' ? JSON.parse(row.metadata) as Attachment & { channelStaging?: true } : undefined
            // 渠道 staging 缺少同批提交时不可复活；启动时原输入已按中断关闭。
            if (metadata && !metadata.channelStaging) {
              try {
                const file = await fs.open(this.filePath(session, row), constants.O_RDONLY | constants.O_NOFOLLOW)
                try {
                  const stat = await file.stat()
                  if (!stat.isFile() || stat.size !== metadata.byteSize || digest(await file.readFile()) !== metadata.sha256) throw failure('ATTACHMENT_INVALID', '未完成附件内容不一致')
                } finally { await file.close() }
                setAttachmentState(db, session.id, row.id, 'ready')
                await fs.rm(this.temporary(session, row.id), { force: true })
                return
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code
                if (code !== 'ENOENT' && code !== 'ATTACHMENT_INVALID') throw error
              }
            }
            if (row.state === 'staging') setAttachmentState(db, session.id, row.id, 'deleting')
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
    const meta = JSON.parse(row.metadata) as Attachment & { sandboxChat?: true }
    if (meta.sandboxChat) this.files?.removeMessageFileProjection(session, meta)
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
    parseChatAttachmentIds([row.id])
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

  private async requireSession(id: string, access: 'read' | 'local-write' | 'chat-write' = 'read'): Promise<Session> {
    const session = await this.store.getSession(id)
    if (!session) throw failure('SESSION_NOT_FOUND', '会话不存在')
    if (access !== 'read') {
      if (access === 'local-write' && parseSessionKey(session.sessionKey).kind !== 'local') {
        throw failure('SESSION_CHANNEL_MISMATCH', '当前入口不能向外部会话上传附件')
      }
      await this.store.assertSessionUsable(id)
    }
    return session
  }

  private async usingSession<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.stopping) throw failure('GATEWAY_NOT_READY', '附件服务正在关闭')
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    try { return await operation() } catch (error) { throw attachmentStorageError(error) } finally {
      const count = this.active.get(id)! - 1
      if (count) this.active.set(id, count)
      else this.active.delete(id)
    }
  }
}

function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex') }

/** 后缀只表达实际 MIME；未知工具图片使用 img，用户上传仍严格限定既有格式。 */
function extension(mimeType: string): string {
  const formats: Record<string, string> = { 'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/tiff': 'tiff', 'image/avif': 'avif', 'image/x-icon': 'ico' }
  return Object.entries(CHAT_DOCUMENT_MIME_TYPES).find(([, type]) => type === mimeType)?.[0] ?? formats[mimeType] ?? 'img'
}

function failure(code: string, message: string): Error { return Object.assign(new Error(message), { code }) }
