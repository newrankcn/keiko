import { stringifyStorageJson } from './sqlite-value-validation.js'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import {
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  PI_ENTRY_RECORD_TYPES,
  assertSessionRecord,
  conversationRecordId,
  isPiEntryRecordType,
  isToolContextRecordType,
  parseConversationContextAnchor,
  sessionRecordMetadata,
  type ConversationEntry,
  type SessionRecordEnvelope,
} from '@keiko/protocol'

/** 在写入所属的同步事务内核验归属与 JSON 引用；更新时传入稳定行 ID，禁止父链指向后续记录。 */
export function assertStoredRecord(db: Database.Database, record: SessionRecordEnvelope, sourceRef?: string): void {
  assertTransaction(db)
  assertSessionRecord(record)
  const data = record.data as Record<string, unknown>
  if (record.runId !== null && !db.prepare('SELECT 1 FROM runs WHERE id = ? AND session_id = ?').get(record.runId, record.sessionId)) {
    throw consistencyError('Record belongs to another Session or has no Run')
  }
  // 同一完成事件可多次引用同一大正文，单次校验只查询和解析一次。
  const bodies = new Map<string, { sourceRef: string; toolInvocationId: string | null; entry: ConversationEntry }>()
  const readBody = (reference: unknown) => {
    if (typeof reference !== 'string') throw consistencyError('Content reference is not a canonical record ID')
    const cached = bodies.get(reference)
    if (cached) return cached
    const row = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, run_id AS runId, tool_invocation_id AS toolInvocationId, data
      FROM run_events WHERE id = ? AND session_id = ? AND entry_id IS NOT NULL`)
      .get(conversationRecordId(reference), record.sessionId) as {
        sourceRef: string; runId: string | null; toolInvocationId: string | null; data: string
      } | undefined
    if (!row || row.runId !== record.runId) throw consistencyError('Content reference belongs to another Run or is missing')
    const body = { sourceRef: row.sourceRef, toolInvocationId: row.toolInvocationId, entry: JSON.parse(row.data) as ConversationEntry }
    bodies.set(reference, body)
    return body
  }
  if ((record.type === 'pi.entry' || isPiEntryRecordType(record.type))) {
    const entry = data as ConversationEntry
    for (const key of ['parentId', 'targetId', 'firstKeptEntryId', 'fromId'] as const) {
      const target = entry[key]
      if (target == null || key === 'fromId' && target === 'root' && entry.type === 'branch_summary') continue
      if (key === 'firstKeptEntryId' && entry.type === 'compaction' && target === entry.id) continue
      if (typeof target !== 'string' || !db.prepare(`SELECT 1 FROM run_events
        WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ?
          AND (? IS NULL OR id < CAST(? AS INTEGER))`)
        .get(record.sessionId, target, sourceRef ?? null, sourceRef ?? null)) {
        throw consistencyError(`Pi Entry has an invalid ${key}`)
      }
    }
    const payload = object(entry.data)
    if (entry.type === 'custom' && ['keiko.run', 'keiko.host-message', 'keiko.tool-call.v1', 'keiko.tool-result.v1'].includes(String(entry.customType)) &&
        (typeof payload.runId !== 'string' || payload.runId !== record.runId)) {
      throw consistencyError('Host Entry belongs to another Run')
    }
    if (['keiko.host-message'].includes(String(entry.customType)) && payload.reference !== undefined) {
      const body = readBody(payload.reference)
      if (sourceRef && conversationRecordId(body.sourceRef) >= conversationRecordId(sourceRef) ||
          typeof payload.role !== 'string' || payload.role !== entryRole(body.entry)) {
        throw consistencyError('Host message has an invalid alias or role')
      }
    }
  }
  if (record.type === CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE) {
    const anchor = parseConversationContextAnchor(data)
    const compactionRow = db.prepare(`SELECT CAST(id AS TEXT) AS id, data FROM run_events
      WHERE session_id = ? AND type = 'pi.compaction' AND entry_id = ? LIMIT 1`)
      .get(record.sessionId, anchor.compactionEntryId) as { id: string; data: string } | undefined
    if (!compactionRow) throw consistencyError('Context anchor has no matching compaction Entry')
    const compactionData = object(JSON.parse(compactionRow.data))
    if (compactionData.firstKeptEntryId !== anchor.firstKeptEntryId) {
      throw consistencyError('Context anchor boundary differs from compaction Entry')
    }
    if (anchor.firstKeptEntryId !== anchor.compactionEntryId && !db.prepare(`SELECT 1 FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? AND id < CAST(? AS INTEGER) LIMIT 1`)
      .get(record.sessionId, anchor.firstKeptEntryId, compactionRow.id)) {
      throw consistencyError('Context anchor firstKeptEntryId is invalid')
    }
  }
  if (record.type === 'session.idempotency' && !db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(data.targetSessionId)) {
    throw consistencyError('Creation key has no Session')
  }
  if (record.seq === null && data.messageCommit !== undefined) throw consistencyError('Internal records cannot commit public messages')
  if (record.seq !== null) {
    for (const reference of [data.inputSourceRef, object(data.messageCommit).sourceRef, data.resultSourceRef]) {
      if (reference !== undefined) readBody(reference)
    }
    if (data.messageCommit !== undefined) {
      const commit = object(data.messageCommit)
      const body = readBody(commit.sourceRef)
      if (!['user', 'assistant', 'tool'].includes(String(commit.role)) || commit.role !== entryRole(body.entry) ||
          commit.role === 'tool' && (typeof commit.toolCallId !== 'string' || commit.toolCallId !== entryToolCallId(body.entry))) {
        throw consistencyError('Message commit role or tool call differs from its body')
      }
    }
    if (data.resultSourceRef !== undefined) {
      const body = readBody(data.resultSourceRef)
      if (body.entry.type !== 'custom' || body.entry.customType !== 'keiko.tool-result.v1' ||
          typeof data.toolCallId !== 'string' || entryToolCallId(body.entry) !== data.toolCallId) {
        throw consistencyError('Tool result reference differs from its call')
      }
    }
    if (record.type === 'run.created' && data.planImplementation === undefined && entryRole(readBody(data.inputSourceRef).entry) !== 'user') {
      throw consistencyError('Run creation requires a user input body or a plan implementation target')
    }
  }
  const toolEvent = ['tool.started', 'tool.authorization', 'tool.finished'].includes(record.type)
  if (toolEvent && !record.toolInvocationId) throw consistencyError('Tool event has no invocation identity')
  if (record.toolInvocationId != null) {
    const invocation = db.prepare('SELECT tool_call_id AS toolCallId FROM tool_invocations WHERE id = ? AND run_id = ?')
      .get(record.toolInvocationId, record.runId) as { toolCallId: string } | undefined
    const entry = data as ConversationEntry
    const matches = toolEvent ? data.toolCallId === invocation?.toolCallId
      : (record.type === 'tool.execution_context' || isToolContextRecordType(record.type)) ? true
        : (record.type === 'pi.entry' || isPiEntryRecordType(record.type)) && entry.type === 'custom' &&
          ['keiko.tool-call.v1', 'keiko.tool-result.v1'].includes(String(entry.customType)) && entryToolCallId(entry) === invocation?.toolCallId
    if (!invocation || !matches) throw consistencyError('Tool record differs from its invocation')
    if (record.type === 'tool.started') {
      const body = readBody(data.inputSourceRef)
      const message = object(body.entry.message)
      const native = body.entry.type === 'message' && message.role === 'assistant' && Array.isArray(message.content) &&
        message.content.some((item: unknown) => object(item).type === 'toolCall' && object(item).id === invocation.toolCallId)
      const dedicated = body.entry.type === 'custom' && body.entry.customType === 'keiko.tool-call.v1' && body.toolInvocationId === record.toolInvocationId
      if (!native && !dedicated) throw consistencyError('Tool start has no matching input body')
    }
    if (record.type === 'tool.finished') {
      const body = readBody(data.resultSourceRef)
      if (body.entry.type !== 'custom' || body.entry.customType !== 'keiko.tool-result.v1' || body.toolInvocationId !== record.toolInvocationId) {
        throw consistencyError('Tool finish has no matching result body')
      }
    }
  }
}

/** 在统一写事务中批量核对保留记录的引用，再删除整批 Entry；不逐条重复扫描历史。 */
export function deleteConversationEntries(db: Database.Database, sessionId: string, sourceRefs: readonly string[]): void {
  assertTransaction(db)
  if (!sourceRefs.length) return
  const removed = new Set(sourceRefs)
  const rows = db.prepare(`SELECT CAST(id AS TEXT) AS id, entry_id AS entryId FROM run_events
    WHERE session_id = ? AND entry_id IS NOT NULL AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`)
    .all(sessionId, JSON.stringify(sourceRefs)) as { id: string; entryId: string }[]
  if (rows.length !== removed.size) throw consistencyError('Conversation Entry to delete is missing')
  const entryIds = new Set(rows.map((row) => row.entryId))
  let minRemovedId = conversationRecordId(rows[0]!.id)
  for (let index = 1; index < rows.length; index += 1) {
    const candidate = conversationRecordId(rows[index]!.id)
    if (candidate < minRemovedId) minRemovedId = candidate
  }
  const types = [...PI_ENTRY_RECORD_TYPES, 'run.created', 'tool.started', 'tool.finished', 'message.committed']
  // 写入事务保证全部正向/父链引用只指向更早行 ID，因此只需核对 minRemovedId 之后的后续记录。
  const query = db.prepare(`SELECT CAST(id AS TEXT) AS id,
    json_extract(data, '$.inputSourceRef') AS inputRef, json_extract(data, '$.resultSourceRef') AS resultRef,
    json_extract(data, '$.messageCommit.sourceRef') AS messageRef, json_extract(data, '$.data.reference') AS aliasRef,
    parent_entry_id AS parentId, json_extract(data, '$.targetId') AS targetId,
    json_extract(data, '$.firstKeptEntryId') AS keptId, json_extract(data, '$.fromId') AS fromId
    FROM run_events WHERE session_id = ? AND type = ? AND id > ?`)
  for (const type of types) {
    for (const row of query.iterate(sessionId, type, minRemovedId) as Iterable<Record<string, string | null>>) {
      if (removed.has(row.id!)) continue
      if (['inputRef', 'resultRef', 'messageRef', 'aliasRef'].some((key) => row[key] != null && removed.has(row[key]!)) ||
          ['parentId', 'targetId', 'keptId', 'fromId'].some((key) => row[key] != null && entryIds.has(row[key]!))) {
        throw consistencyError('Conversation Entry is still referenced')
      }
    }
  }
  // 绑定到被删 compaction Entry 的派生上下文锚点同事务级联清理，避免遗留孤立锚点。
  db.prepare(`DELETE FROM run_events
    WHERE session_id = ? AND type = ? AND data_id IN (SELECT value FROM json_each(?))`)
    .run(sessionId, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, JSON.stringify([...entryIds]))
  db.prepare('DELETE FROM run_events WHERE session_id = ? AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
    .run(sessionId, JSON.stringify(sourceRefs))
}

/** 记录身份、分类和工具正文查重与插入共用已取得写锁的事务，重复事实返回原 ID。 */
export function insertStoredRecord(db: Database.Database, record: SessionRecordEnvelope): string {
  assertStoredRecord(db, record)
  const metadata = sessionRecordMetadata(record)
  const fixedToolTypes = ['tool.started', 'tool.finished', 'tool.execution_context.definition', 'tool.execution_context.dispatch']
  let prior: { id: string; runId: string | null; data: string }[] = []
  if (metadata.type === 'message.committed') {
    prior = db.prepare(`SELECT CAST(id AS TEXT) AS id, run_id AS runId, data FROM run_events
      WHERE session_id = ? AND type = ? AND data_id = ? LIMIT 2`).all(record.sessionId, metadata.type, metadata.dataId) as typeof prior
  } else if (record.toolInvocationId && fixedToolTypes.includes(metadata.type)) {
    prior = db.prepare(`SELECT CAST(id AS TEXT) AS id, run_id AS runId, data FROM run_events
      WHERE tool_invocation_id = ? AND session_id = ? AND type = ? LIMIT 2`)
      .all(record.toolInvocationId, record.sessionId, metadata.type) as typeof prior
  }
  if (prior.length > 1) throw consistencyError('Stored fact identity is duplicated')
  if (prior[0]) {
    if (prior[0].runId !== record.runId || !isDeepStrictEqual(JSON.parse(prior[0].data), record.data)) throw consistencyError('Stored fact identity changed')
    return prior[0].id
  }
  const row = db.prepare(`INSERT INTO run_events(session_id, run_id, tool_invocation_id, seq, type, data_id, entry_id, parent_entry_id, timestamp, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`)
    .get(record.sessionId, record.runId, record.toolInvocationId ?? null, record.seq, metadata.type,
      metadata.dataId, metadata.entryId, metadata.parentEntryId, record.timestamp, stringifyStorageJson(record.data)) as { id: string }
  return conversationRecordId(row.id).toString()
}

/** 共享多调用的原生助手正文不绑定单个调用；专属正文只允许首次绑定且必须匹配调用归属。 */
export function bindToolEntry(db: Database.Database, sourceRef: string, invocationId: string): void {
  assertTransaction(db)
  const row = db.prepare(`SELECT session_id AS sessionId, run_id AS runId, tool_invocation_id AS toolInvocationId,
    seq, type, timestamp, data FROM run_events WHERE id = ?`).get(conversationRecordId(sourceRef)) as
    Omit<SessionRecordEnvelope, 'data'> & { data: string } | undefined
  if (!row || !isPiEntryRecordType(row.type)) throw consistencyError('Tool body is missing')
  const entry = JSON.parse(row.data) as ConversationEntry
  if (entry.type !== 'custom' || !['keiko.tool-call.v1', 'keiko.tool-result.v1'].includes(String(entry.customType))) return
  if (row.toolInvocationId != null && row.toolInvocationId !== invocationId) throw consistencyError('Tool body cannot be rebound')
  const duplicates = db.prepare('SELECT CAST(id AS TEXT) AS id FROM run_events WHERE tool_invocation_id = ? AND session_id = ? AND type = ? LIMIT 2')
    .all(invocationId, row.sessionId, row.type) as { id: string }[]
  if (duplicates.some(({ id }) => id !== sourceRef) || duplicates.length > 1) throw consistencyError('Tool body identity is duplicated')
  assertStoredRecord(db, { ...row, toolInvocationId: invocationId, data: entry }, sourceRef)
  db.prepare('UPDATE run_events SET tool_invocation_id = ? WHERE id = ? AND tool_invocation_id IS NULL')
    .run(invocationId, conversationRecordId(sourceRef))
}

function entryRole(entry: ConversationEntry): unknown {
  if (entry.type === 'message') {
    const role = object(entry.message).role
    return role === 'toolResult' ? 'tool' : role
  }
  if (entry.type === 'custom') return entry.customType === 'keiko.tool-result.v1' ? 'tool' : object(entry.data).role
  return undefined
}

function entryToolCallId(entry: ConversationEntry): unknown {
  const payload = object(entry.data)
  if (entry.type === 'message') return object(entry.message).toolCallId
  if (entry.customType === 'keiko.tool-call.v1') return object(payload.call).toolCallId
  if (entry.customType === 'keiko.tool-result.v1') return object(payload.result).toolCallId
  return payload.toolCallId
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function assertTransaction(db: Database.Database): void {
  if (!db.inTransaction) throw consistencyError('Record validation requires the business transaction')
}

function consistencyError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
