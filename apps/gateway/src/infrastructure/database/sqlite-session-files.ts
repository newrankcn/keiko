import type Database from 'better-sqlite3'
import { createSessionFileRef, parseSessionFilePath, parseSessionKey, type FileAttachment, type SessionFileRunScope, type ToolResult } from '@keiko/protocol'
import { attachmentStorageError } from '../attachment-space.js'

/** 与旧沙盒 mcp_data 分开；该标记只由新的暂存入口写入。 */
export const MANAGED_SESSION_FILE = "json_extract(attachments.metadata, '$.sessionFileVersion') = 1"
export const UNMANAGED_SESSION_FILE = "json_type(attachments.metadata, '$.sessionFileVersion') IS NULL"
export const SESSION_FILE_DIRECTORY = 'session-files'
export const SANDBOX_INPUT_PROJECTION = '.inputs-files'

/** 调用事务从已登记的 MCP 分发事实生成，只用于核对同批暂存交付。 */
export interface McpResultFileSource {
  runId: string
  toolCallId: string
  canonicalName: string
  serverId: string
  output: string
}

/** 通过附件主键、来源调用及其已提交正文定点核对，而不是信任输出文本或扫描历史。 */
export const COMMITTED_SESSION_FILE = `(attachments.state = 'ready' AND ${MANAGED_SESSION_FILE}
  AND json_extract(attachments.metadata, '$.kind') = 'file'
  AND json_extract(attachments.metadata, '$.category') = 'mcp_data'
  AND json_extract(attachments.metadata, '$.id') = attachments.id
  AND json_extract(attachments.metadata, '$.source.kind') = 'mcp'
  AND attachments.storage_key = attachments.id || '.json'
  AND EXISTS (
    SELECT 1 FROM tool_invocations i
    JOIN runs r ON r.id = i.run_id AND r.session_id = attachments.session_id
    JOIN run_events dispatch ON dispatch.tool_invocation_id = i.id AND dispatch.session_id = r.session_id
      AND dispatch.run_id = r.id AND dispatch.type = 'tool.execution_context.dispatch' AND dispatch.seq IS NULL
    JOIN run_events finished ON finished.tool_invocation_id = i.id AND finished.session_id = r.session_id
      AND finished.run_id = r.id AND finished.type = 'tool.finished' AND finished.seq IS NOT NULL
    JOIN run_events body ON body.id = CAST(json_extract(finished.data, '$.resultSourceRef') AS INTEGER)
      AND CAST(body.id AS TEXT) = json_extract(finished.data, '$.resultSourceRef')
      AND body.tool_invocation_id = i.id AND body.session_id = r.session_id AND body.run_id = r.id
      AND body.entry_id IS NOT NULL AND json_extract(body.data, '$.customType') = 'keiko.tool-result.v1'
    WHERE i.run_id = json_extract(attachments.metadata, '$.source.runId')
      AND i.tool_call_id = json_extract(attachments.metadata, '$.source.toolCallId')
      AND i.status = 'succeeded' AND i.started_at IS NOT NULL
      AND i.name = 'mcp/' || json_extract(attachments.metadata, '$.source.serverId') || '/' || json_extract(attachments.metadata, '$.source.toolName')
      AND json_extract(dispatch.data, '$.mcp.serverId') = json_extract(attachments.metadata, '$.source.serverId')
      AND json_extract(finished.data, '$.toolCallId') = i.tool_call_id
      AND json_extract(finished.data, '$.status') = 'succeeded'
      AND json_extract(body.data, '$.data.runId') = i.run_id
      AND json_extract(body.data, '$.data.result.toolCallId') = i.tool_call_id
      AND json_extract(body.data, '$.data.result.status') = 'succeeded'
      AND json_extract(body.data, '$.data.result.fileRef.kind') = 'file'
      AND json_extract(body.data, '$.data.result.fileRef.version') = 1
      AND json_extract(body.data, '$.data.result.fileRef.path') = 'session-file:/' || attachments.id
      AND json_extract(body.data, '$.data.result.fileRef.byteSize') = json_extract(attachments.metadata, '$.byteSize')
  ))`

/** 本次调用须是本地、活动、执行模式一致的可信 Run；异常不暴露资源是否存在。 */
export function assertSessionFileRun(db: Database.Database, scope: SessionFileRunScope): void {
  const record = db.prepare(`SELECT s.session_key AS key FROM runs r JOIN sessions s ON s.id = r.session_id
    WHERE r.id = ? AND s.id = ? AND s.agent_id = ? AND r.status = 'running' AND s.status = 'active' AND s.execution_mode = ?`)
    .get(scope.runId, scope.sessionId, scope.agentId, scope.executionMode) as { key: string } | undefined
  if (!record || parseSessionKey(record.key).kind !== 'local') throw sessionFileUnavailable()
}

/** 旧源调用在同一次编辑事务中失去可见性，文件字节留给事务后回收。 */
export function revokeSessionFilesForRun(db: Database.Database, sessionId: string, runId: string): void {
  if (!db.inTransaction) throw new Error('Session file revocation requires the Run edit transaction')
  db.prepare(`UPDATE attachments SET state = 'deleting' WHERE session_id = ? AND ${MANAGED_SESSION_FILE}
    AND json_extract(metadata, '$.source.runId') = ?`).run(sessionId, runId)
}

/** 已收到远端结果但本地交付失败；不透出磁盘路径、未经确认的引用或异常正文。 */
export function failedMcpFileDelivery(result: ToolResult, error: unknown): ToolResult {
  const code = (attachmentStorageError(error) as NodeJS.ErrnoException | undefined | null)?.code
  return { toolCallId: result.toolCallId, status: 'failed', output: 'MCP 调用已返回，本地未保存结果文件。',
    errorCode: code === 'ATTACHMENT_STORAGE_FULL' ? code : 'MCP_RESULT_DELIVERY_FAILED', isTruncated: false, durationMs: result.durationMs }
}

export function sessionFileUnavailable(): Error {
  return Object.assign(new Error('无法读取指定的会话文件'), { code: 'ATTACHMENT_NOT_FOUND' })
}

/** 全量备份已公布的原件清单；同时拒绝缺少有效附件行的已提交引用。 */
export function snapshotSessionFiles(db: Database.Database): { sessionId: string; key: string; file: FileAttachment }[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").get()) return []
  const rowCount = db.prepare(`SELECT count(*) FROM attachments WHERE ${MANAGED_SESSION_FILE}`).pluck().get()
  // 旧版备份可能先于工具正文索引迁移；没有新元数据时不依赖当时不存在的列。
  const hasToolResults = db.prepare("SELECT 1 FROM pragma_table_info('run_events') WHERE name = 'tool_invocation_id'").get()
  if (!hasToolResults && !rowCount) return []
  const rows = db.prepare(`SELECT session_id, id, storage_key, metadata FROM attachments WHERE ${COMMITTED_SESSION_FILE}`).all() as
    { session_id: string; id: string; storage_key: string; metadata: string }[]
  const files = rows.map((row) => {
    const file = JSON.parse(row.metadata) as FileAttachment
    createSessionFileRef(row.id, file.byteSize)
    return { sessionId: row.session_id, key: row.storage_key, file }
  })
  const expected = new Set(files.map(({ sessionId, file }) => `${sessionId}/${file.id}`))
  const references = db.prepare(`SELECT finished.session_id AS sessionId, json_extract(body.data, '$.data.result.fileRef.path') AS path
    FROM run_events finished JOIN run_events body ON body.id = CAST(json_extract(finished.data, '$.resultSourceRef') AS INTEGER)
    WHERE finished.type = 'tool.finished' AND json_type(body.data, '$.data.result.fileRef') IS NOT NULL`)
    .iterate() as Iterable<{ sessionId: string; path: unknown }>
  for (const { sessionId, path } of references) {
    const id = typeof path === 'string' ? parseSessionFilePath(path) : undefined
    if (!id || !expected.delete(`${sessionId}/${id}`)) throw new Error('备份中的会话文件引用缺少有效的来源或文件记录')
  }
  if (expected.size) throw new Error('备份中的会话文件缺少已提交引用')
  return files
}
