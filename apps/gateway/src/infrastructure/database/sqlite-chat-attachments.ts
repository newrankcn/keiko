import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { parseChatAttachmentIds, parseChatAttachments, projectChatAttachment, type Attachment, type ChatAttachment } from '@keiko/protocol'

/** 只有新聊天副本按引用回收。写入完成前即使知道 ID 也不能受理。 */
export const CHAT_STAGING_MS = 60 * 60_000

/** 按 ID 原序读取可信元数据。只有消息受理事务能将完整暂存项转为 ready。 */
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
    const item = JSON.parse(row.metadata) as Attachment & { category?: string; source?: { kind: string }; chatCopy?: true; sandboxChat?: true }
    if (item.id !== id || item.kind === 'file' && (item.category !== 'upload' || item.source?.kind !== 'upload' ||
        Boolean(item.sandboxChat) !== sandbox || sandbox && !item.chatCopy)) {
      throw Object.assign(new Error('只能引用本会话的用户上传附件'), { code: 'ATTACHMENT_INVALID' })
    }
    return projectChatAttachment(item)
  }), sandbox ? 'sandbox' : 'host')
}

/** 不把文件的内部来源、幂等摘要和存储字段与公开消息比较。 */
export function acceptMessageAttachments(db: Database.Database, sessionId: string, items: readonly ChatAttachment[]): void {
  const actual = messageAttachments(db, sessionId, items.map((item) => item.id), true)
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
