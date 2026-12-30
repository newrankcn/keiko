import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { conversationRecordId, parseChatAttachmentIds, parseChatAttachments, parseSessionInputRecord, projectChatAttachment,
  type Attachment, type ChatAttachment, type ChatAttachmentReuse, type ChatDocumentFormat } from '@keiko/protocol'

/** 只有新聊天副本按引用回收。写入完成前即使知道 ID 也不能受理。 */
export const CHAT_STAGING_MS = 60 * 60_000

/** 已存聊天文件元数据。新版准入标记不会回填；独立文件没有聊天副本标记。 */
export type StoredChatAttachment = Attachment & { category?: string; source?: { kind: string }; chatCopy?: boolean;
  uploadComplete?: boolean; sandboxChat?: boolean; chatFileAdmission?: 1; documentFormat?: ChatDocumentFormat }

/** 准入和受理共用归属校验，旧沙盒任意字节只能在原清单继续使用。 */
export function assertMessageAttachmentSource(item: StoredChatAttachment, sandbox: boolean, submitting: boolean): void {
  if (item.kind !== 'file') return
  if (item.category !== 'upload' || item.source?.kind !== 'upload' || Boolean(item.sandboxChat) !== sandbox ||
      (sandbox && !item.chatCopy) || (item.documentFormat !== undefined && (!item.chatCopy || item.chatFileAdmission !== 1))) {
    throw Object.assign(new Error('只能引用本会话的用户上传附件'), { code: 'ATTACHMENT_INVALID' })
  }
  if (submitting && sandbox && item.chatFileAdmission !== 1) {
    throw Object.assign(new Error('新消息请重新添加旧版沙盒文件，原消息和已受理队列不受影响'), { code: 'ATTACHMENT_INVALID' })
  }
}

/** 仅 Gateway 的真实记录可证明是同一有序清单，不信任请求自述的旧版本或文件 ID。 */
export function isAcceptedAttachmentList(db: Database.Database, sessionId: string, ids: readonly string[], reuse: ChatAttachmentReuse): boolean {
  if (reuse.kind === 'edit-run') {
    const body = db.prepare(`SELECT b.data FROM run_events r JOIN run_events b
      ON b.id = CAST(json_extract(r.data, '$.inputSourceRef') AS INTEGER) AND b.session_id = r.session_id AND b.run_id = r.run_id
      JOIN run_events c ON c.run_id = r.run_id AND c.session_id = r.session_id AND c.type = 'message.committed'
      AND json_extract(c.data, '$.messageCommit.role') = 'user' AND CAST(json_extract(c.data, '$.messageCommit.sourceRef') AS INTEGER) = b.id
      WHERE r.session_id = ? AND r.run_id = ? AND r.type = 'run.created' AND b.type = 'custom.host_message'
      AND json_extract(b.data, '$.data.role') = 'user'`).get(sessionId, reuse.runId) as { data: string } | undefined
    if (!body) return false
    const stored = parseChatAttachments(JSON.parse(body.data).data.attachments, 'sandbox')
    return isDeepStrictEqual(ids, stored.map((item) => item.id))
  }
  const state = reuse.kind === 'edit-input' ? 'queued' : 'dispatching'
  const row = db.prepare('SELECT data FROM run_events WHERE session_id = ? AND id = ? AND type = ?')
    .get(sessionId, conversationRecordId(reuse.inputRef), `session.input.${state}`) as { data: string } | undefined
  if (!row) return false
  const record = parseSessionInputRecord(JSON.parse(row.data))
  return record.state === state && record.revision === reuse.revision && isDeepStrictEqual(ids, record.attachmentIds) &&
    !record.channelImagesPending && (reuse.kind === 'edit-input' || (record.delivery === (reuse.steerRunId ? 'steer' : 'queue') && record.runId === (reuse.steerRunId ?? null)))
}

/** 新消息按统一限额受理并发布暂存文件；非受理读取只接受已 ready 的原清单。 */
export function messageAttachments(db: Database.Database, sessionId: string, ids: readonly string[], accept = false): readonly ChatAttachment[] {
  if (!ids.length) return []
  const sandbox = db.prepare('SELECT execution_mode FROM sessions WHERE id = ?').pluck().get(sessionId) === 'sandbox'
  const select = db.prepare(`SELECT state, metadata FROM attachments WHERE id = ? AND session_id = ?`)
  return parseChatAttachments(parseChatAttachmentIds(ids).map((id) => {
    const row = select.get(id, sessionId) as { state: string; metadata: string } | undefined
    if (row?.state === 'staging' && accept && db.inTransaction) {
      const published = db.prepare(`UPDATE attachments SET state = 'ready', metadata = json_remove(metadata, '$.uploadComplete')
        WHERE id = ? AND session_id = ? AND state = 'staging' AND created_at > ?
        AND json_extract(metadata, '$.chatCopy') = 1 AND json_extract(metadata, '$.uploadComplete') = 1`)
        .run(id, sessionId, new Date(Date.now() - CHAT_STAGING_MS).toISOString())
      if (published.changes === 1) row.state = 'ready'
    }
    if (row?.state !== 'ready') throw Object.assign(new Error('附件不存在、已过期或尚未就绪'), { code: 'ATTACHMENT_NOT_FOUND', unavailableAttachmentIds: [id] })
    const item = JSON.parse(row.metadata) as StoredChatAttachment
    if (item.id !== id) throw Object.assign(new Error('附件身份不符'), { code: 'ATTACHMENT_INVALID' })
    assertMessageAttachmentSource(item, sandbox, accept)
    return projectChatAttachment(item)
  }), !accept && sandbox ? 'sandbox' : 'host')
}

/** 已核对为原清单的重放不发布暂存项，其余写入应用新准入规则。 */
export function acceptMessageAttachments(db: Database.Database, sessionId: string, items: readonly ChatAttachment[], existing = false): void {
  const actual = messageAttachments(db, sessionId, items.map((item) => item.id), !existing)
  if (!isDeepStrictEqual(actual, items)) throw Object.assign(new Error('附件描述已变化'), { code: 'ATTACHMENT_INVALID' })
}

/** 与正式消息同事务登记沙盒文件可见性；仅受理或入队不能设置该标记。 */
export function markSandboxChatAttachmentsDelivered(db: Database.Database, sessionId: string, items: readonly ChatAttachment[]): void {
  const files = items.filter((item) => item.kind === 'file')
  if (!files.length) return
  if (!db.inTransaction) throw Object.assign(new Error('沙盒附件可见性必须与消息同事务发布'), { code: 'STORAGE_CONSISTENCY_ERROR' })
  const mark = db.prepare(`UPDATE attachments SET metadata = json_set(metadata, '$.sandboxDelivered', 1)
    WHERE session_id = ? AND id = ? AND state = 'ready' AND json_extract(metadata, '$.chatCopy') = 1
    AND json_extract(metadata, '$.sandboxChat') = 1`)
  for (const item of files) {
    if (mark.run(sessionId, item.id).changes !== 1) throw Object.assign(new Error('沙盒消息附件来源已变化'), { code: 'ATTACHMENT_INVALID' })
  }
}

/** 仅由正式用户提交授权读取。队列、工具结果、原生模型提示词均不能单独授予权限。 */
export function deliveredAttachment(db: Database.Database, sessionId: string, id: string): ChatAttachment | undefined {
  const row = db.prepare(`SELECT b.data FROM run_events c JOIN run_events b
    ON b.id = CAST(json_extract(c.data, '$.messageCommit.sourceRef') AS INTEGER)
    AND b.session_id = c.session_id AND b.run_id = c.run_id
    WHERE c.session_id = ? AND c.type = 'message.committed' AND json_extract(c.data, '$.messageCommit.role') = 'user'
    AND b.type = 'custom.host_message' AND json_extract(b.data, '$.data.role') = 'user'
    AND EXISTS (SELECT 1 FROM json_each(b.data, '$.data.attachments') a WHERE json_extract(a.value, '$.id') = ?) LIMIT 1`)
    .get(sessionId, id) as { data: string } | undefined
  return row ? parseChatAttachments(JSON.parse(row.data).data.attachments, 'sandbox').find((item) => item.id === id) : undefined
}

/** 在替换/取消的同一事务内撤销最后引用；文件删除由提交后的维护任务重试。 */
export function releaseRemovedAttachments(db: Database.Database, sessionId: string, before: readonly string[], after: readonly string[]): void {
  for (const id of before) {
    if (after.includes(id) || !db.prepare(`SELECT 1 FROM attachments WHERE id = ? AND session_id = ? AND state = 'ready'
      AND json_extract(metadata, '$.chatCopy') = 1`).get(id, sessionId)) continue
    if (deliveredAttachment(db, sessionId, id)) continue
    db.prepare(`UPDATE attachments SET metadata = json_remove(metadata, '$.sandboxDelivered') WHERE id = ? AND session_id = ?
      AND json_extract(metadata, '$.sandboxDelivered') = 1`).run(id, sessionId)
    const dependency = db.prepare(`SELECT 1 FROM run_events e WHERE e.session_id = ? AND (
      (e.type IN ('session.input.queued','session.input.dispatching','session.input.failed') AND
        EXISTS (SELECT 1 FROM json_each(e.data,'$.attachmentIds') WHERE value = ?)) OR
      (e.type = 'custom.tool_result' AND EXISTS (SELECT 1 FROM json_each(e.data,'$.data.result.attachments') WHERE json_extract(value,'$.id') = ?)) OR
      (e.type IN ('pi.message','pi.custom_message','custom.user_input','custom.resume','custom.continuation') AND
        EXISTS (SELECT 1 FROM json_each(e.data,'$.keikoAttachments.bindings') WHERE json_extract(value,'$.attachment.id') = ?))
    ) LIMIT 1`).get(sessionId, id, id, id)
    if (!dependency) db.prepare("UPDATE attachments SET state = 'deleting' WHERE id = ? AND session_id = ? AND state = 'ready'").run(id, sessionId)
  }
}
