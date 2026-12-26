import { stringifyStorageJson } from './sqlite-value-validation.js'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'
import { isDeepStrictEqual } from 'node:util'
import { PI_ENTRY_RECORD_TYPES, sessionRecordMetadata, CONVERSATION_CONTEXT_ANCESTOR_TYPE, assertSessionRecord, conversationRecordId, parseContentReferences, editCommandSpans, type CommandSpan, type ContentReference, type ConversationEntry, type ConversationEntryRecord,
  type ConversationEntryStoragePort, type NotificationEventPayload, type Session, type TransactionCommitNotice } from '@keiko/protocol'
import type Database from 'better-sqlite3'
import type { AgentStoreManager } from './agent-store-manager.js'
import { assertStoredRecord, deleteConversationEntries } from './sqlite-record-validation.js'

type Identity = Pick<Session, 'id' | 'agentId'>
interface EntryRow { sourceRef: string; sessionId: string; runId: string | null; seq: number | null; type: string; timestamp: string; data: string }

/** 同一最外层 SQLite 事务提交后汇聚的唤醒范围。 */
export interface MergedCommitNotice {
  /** 是否可能影响会话列表概览；只要嵌套链中任一写入未显式排除即置为 true。 */
  affectsOverview: boolean
  /** 已知受影响的会话集合；null 表示广播给所属 Agent 下的全部会话订阅者。 */
  sessionIds: ReadonlySet<string> | null
  /** 整个事务是否仅包含流式正文/思考增量；只要混入任一非 delta 写入即降级为 false。 */
  deltasOnly: boolean
  /** 本次事务中产生、待提交后派发的离散业务通知事件（回滚时自动丢弃）。 */
  notifications?: readonly NotificationEventPayload[]
}

/** 原生 Entry 使用已有 Agent 连接，所有正文追加都参与调用方的同一业务事务。 */
export class SqliteConversationEntries implements ConversationEntryStoragePort {
  private readonly pendingNotices = new Map<string, {
    affectsOverview: boolean
    sessionIds: Set<string> | null
    deltasOnly: boolean
    notifications: NotificationEventPayload[]
  }>()

  constructor(private readonly manager: AgentStoreManager, private readonly onCommit: (agentId: string, notice: MergedCommitNotice) => void = () => {}) {}

  /** 在当前外层 SQLite 事务中暂存通知事件；仅最外层事务提交后由 onCommit 统一发布，回滚自动丢弃。 */
  stageNotification(agentId: string, event: NotificationEventPayload): boolean {
    const pending = this.pendingNotices.get(agentId)
    if (!pending) return false
    pending.notifications.push(event)
    return true
  }

  transaction<T>(agentId: string, mutation: () => T, notice?: TransactionCommitNotice): T {
    const db = this.manager.getDatabase(agentId)
    const outer = !db.inTransaction
    if (!outer) {
      const pending = this.pendingNotices.get(agentId)
      if (pending) mergeCommitNotice(pending, notice)
      return mutation()
    }
    const merged = {
      affectsOverview: notice?.affectsOverview !== false,
      sessionIds: notice?.sessionId ? new Set([notice.sessionId]) : null,
      deltasOnly: notice?.deltasOnly === true,
      notifications: [] as NotificationEventPayload[],
    }
    this.pendingNotices.set(agentId, merged)
    try {
      const result = db.transaction(mutation).immediate()
      this.pendingNotices.delete(agentId)
      this.onCommit(agentId, merged)
      return result
    } finally {
      this.pendingNotices.delete(agentId)
    }
  }

  session(identity: Identity): Pick<Session, 'id' | 'createdAt'> {
    const row = this.database(identity).prepare('SELECT id, created_at AS createdAt FROM sessions WHERE id = ?')
      .get(identity.id) as Pick<Session, 'id' | 'createdAt'> | undefined
    if (!row) throw consistencyError('Conversation Session is missing')
    return row
  }

  /**
   * 只在 SQLite 内定位活动父链及压缩边界，不把已摘要的旧正文传入宿主。
   * 轻量占位保留全部原生 ID/父链；当前 Run、保留区间与模型状态仍使用原始 Entry。
   * 没有完整系统检查点或有效保留边界时不裁剪，避免改变 Pi 上下文语义。
   */
  readContext(identity: Identity, runId: string): readonly ConversationEntryRecord[] {
    const rows = this.database(identity).prepare(`WITH RECURSIVE branch(id, parent_id) AS (
      SELECT id, parent_entry_id FROM run_events WHERE id = (
        SELECT id FROM run_events WHERE session_id = @sessionId AND entry_id IS NOT NULL ORDER BY id DESC LIMIT 1
      )
      UNION ALL
      SELECT parent.id, parent.parent_entry_id FROM run_events parent JOIN branch child
        ON parent.session_id = @sessionId AND parent.entry_id IS NOT NULL
          AND parent.entry_id = child.parent_id AND parent.id < child.id
    ), checkpoint AS (
      SELECT entry.id, entry.data FROM branch JOIN run_events entry ON entry.id = branch.id
      WHERE json_extract(entry.data, '$.type') = 'compaction' ORDER BY entry.id DESC LIMIT 1
    ), retained AS (
      SELECT CASE WHEN json_extract(checkpoint.data, '$.firstKeptEntryId') = json_extract(checkpoint.data, '$.id')
        THEN checkpoint.id ELSE (
          SELECT entry.id FROM branch JOIN run_events entry ON entry.id = branch.id
          WHERE json_extract(entry.data, '$.id') = json_extract(checkpoint.data, '$.firstKeptEntryId')
            AND entry.id < checkpoint.id
        ) END AS first_id FROM checkpoint
      WHERE json_type(checkpoint.data, '$.systemMessage') = 'object'
        AND json_extract(checkpoint.data, '$.systemMessage.role') = 'system'
    ), boundary AS (
      SELECT coalesce((SELECT min(first_id, coalesce((
        SELECT min(entry.id) FROM branch JOIN run_events entry ON entry.id = branch.id WHERE entry.run_id = @runId
      ), first_id)) FROM retained WHERE first_id IS NOT NULL), 0) AS first_id
    ), previous_assistant AS (
      SELECT max(entry.id) AS id,
        max(CASE WHEN json_extract(entry.data, '$.message.api') IS NOT 'pi-virtual' THEN entry.id END) AS physical_id
      FROM branch JOIN run_events entry ON entry.id = branch.id CROSS JOIN boundary
      WHERE entry.id < boundary.first_id AND json_extract(entry.data, '$.type') = 'message'
        AND json_extract(entry.data, '$.message.role') = 'assistant'
    )
    SELECT CAST(entry.id AS TEXT) AS sourceRef, entry.session_id AS sessionId, entry.run_id AS runId,
      entry.seq, entry.type, entry.timestamp,
      CASE WHEN entry.id < boundary.first_id
        AND entry.id IS NOT previous_assistant.id AND entry.id IS NOT previous_assistant.physical_id AND (
        json_extract(entry.data, '$.type') IN ('message', 'custom_message', 'compaction', 'branch_summary', 'context_edit') OR
        (json_extract(entry.data, '$.type') = 'custom' AND json_extract(entry.data, '$.customType') IN
          ('keiko.host-message', 'keiko.tool-call.v1', 'keiko.tool-result.v1'))
      ) THEN json_object('id', json_extract(entry.data, '$.id'), 'parentId', json_extract(entry.data, '$.parentId'),
        'type', 'custom', 'timestamp', json_extract(entry.data, '$.timestamp'), 'customType', @ancestorType)
      ELSE entry.data END AS data
    FROM run_events entry CROSS JOIN boundary CROSS JOIN previous_assistant
    WHERE entry.session_id = @sessionId AND entry.entry_id IS NOT NULL ORDER BY entry.id`)
      .iterate({ sessionId: identity.id, runId, ancestorType: CONVERSATION_CONTEXT_ANCESTOR_TYPE }) as Iterable<EntryRow>
    const entries: ConversationEntryRecord[] = []
    // 逐行转换，避免同时持有全量 SQL JSON 字符串和解析后的执行快照。
    for (const row of rows) entries.push(mapEntry(row, identity.id))
    return entries
  }

  read(identity: Identity, query: Parameters<ConversationEntryStoragePort['read']>[1]): readonly ConversationEntryRecord[] {
    const db = this.database(identity)
    if (query.sourceRefs?.length === 0) return []
    const predicates = ["session_id = ?", "entry_id IS NOT NULL"]
    const parameters: Array<string | bigint | number> = [identity.id]
    if (query.runId !== undefined) { predicates.push('run_id = ?'); parameters.push(query.runId) }
    if (query.entryId !== undefined) { predicates.push("entry_id = ?"); parameters.push(query.entryId) }
    if (query.committedToolCallId !== undefined) {
      if (!query.runId) throw consistencyError('Tool content lookup requires a Run')
      predicates.push(`id IN (SELECT CAST(json_extract(e.data, '$.messageCommit.sourceRef') AS INTEGER) FROM run_events e
        WHERE e.session_id = ? AND e.run_id = ? AND e.type = 'message.committed' AND json_extract(e.data, '$.messageCommit') IS NOT NULL
          AND json_extract(e.data, '$.messageCommit.role') = 'assistant'
          AND EXISTS (SELECT 1 FROM json_each(e.data, '$.messageCommit.toolNames') names WHERE names.key = ?))`)
      parameters.push(identity.id, query.runId, query.committedToolCallId)
    }
    if (query.afterId !== undefined) { predicates.push('id > ?'); parameters.push(query.afterId === '0' ? 0n : conversationRecordId(query.afterId)) }
    if (query.sourceRefs) {
      // SQLite 变量数量有上限；调用端的页大小不构成无限批次。
      const unique = [...new Set(query.sourceRefs)]
      if (unique.length > 256) return unique.flatMap((_, index) => index % 256 === 0
        ? this.read(identity, { ...query, sourceRefs: unique.slice(index, index + 256) }) : [])
      predicates.push(`id IN (${unique.map(() => '?').join(',')})`)
      parameters.push(...unique.map(conversationRecordId))
    }
    if (query.contentOnly) predicates.push("type IN ('pi.message','custom.host_message','custom.tool_call','custom.tool_result')")
    const limit = query.latest ? 1 : query.limit
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 256)) throw consistencyError('Invalid Entry page size')
    // 正文引用和原生身份走定点索引，不为单条读取逐类探测。
    if (query.sourceRefs || query.entryId !== undefined || query.latest && query.runId === undefined) {
      const rows = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data FROM run_events
        WHERE ${predicates.join(' AND ')} ORDER BY id ${query.latest ? 'DESC' : 'ASC'}${limit === undefined ? '' : ' LIMIT ?'}`)
        .all(...parameters, ...(limit === undefined ? [] : [limit])) as EntryRow[]
      return rows.map((row) => mapEntry(row, identity.id))
    }
    const types = query.contentOnly ? ['pi.message', 'custom.host_message', 'custom.tool_call', 'custom.tool_result'] : PI_ENTRY_RECORD_TYPES
    const candidates = types.flatMap((type) => db.prepare(`SELECT CAST(id AS TEXT) AS id FROM run_events
      WHERE ${predicates.join(' AND ')} AND type = ? ORDER BY id ${query.latest ? 'DESC' : 'ASC'}${limit === undefined ? '' : ' LIMIT ?'}`)
      .all(...parameters, type, ...(limit === undefined ? [] : [limit])) as { id: string }[])
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0) * (query.latest ? -1 : 1))
    const ids = (limit === undefined ? candidates : candidates.slice(0, limit)).map(({ id }) => id)
    const rows: EntryRow[] = []
    for (let offset = 0; offset < ids.length; offset += 256) {
      const batch = ids.slice(offset, offset + 256)
      rows.push(...db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data FROM run_events
        WHERE session_id = ? AND id IN (${batch.map(() => '?').join(',')}) ORDER BY id ${query.latest ? 'DESC' : 'ASC'}`)
        .all(identity.id, ...batch.map(conversationRecordId)) as EntryRow[])
    }
    return rows.map((row) => mapEntry(row, identity.id))
  }

  append(identity: Identity, runId: string | null, entries: readonly ConversationEntry[]): readonly ConversationEntryRecord[] {
    const db = this.database(identity)
    this.assertTransaction(db)
    const find = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId, seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? LIMIT 2`)
    const insert = db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, data_id, entry_id, parent_entry_id, timestamp, data)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS sourceRef`)
    return entries.map((entry) => {
      if (entry.type === 'custom' && entry.customType === CONVERSATION_CONTEXT_ANCESTOR_TYPE) {
        throw consistencyError('Context ancestor placeholders cannot be persisted')
      }
      const envelope = { sessionId: identity.id, runId, seq: null, type: 'pi.entry', timestamp: entry.timestamp, data: entry }
      assertSessionRecord(envelope)

      const serialized = stringifyStorageJson(entry)
      const matches = find.all(identity.id, entry.id) as EntryRow[]
      if (matches.length > 1) throw consistencyError('Duplicate Pi Entry identity')
      const prior = matches[0]
      if (prior) {
        if (prior.runId !== runId || !isDeepStrictEqual(JSON.parse(prior.data), JSON.parse(serialized))) throw consistencyError('Pi Entry identity changed')
        return mapEntry(prior, identity.id)
      }
      if (entry.type === 'custom_message' && entry.customType === 'keiko.user-input') {
        const inputRef = (entry.details as { inputRef: string }).inputRef
        const record = new SqliteSessionInputs(db).get(inputRef, identity.id).record
        if (record.runId !== runId || record.state !== 'dispatching' || record.delivery !== 'steer') throw consistencyError('Pi steering Entry has no claimed input')
      }
      assertStoredRecord(db, envelope)
      const metadata = sessionRecordMetadata(envelope)
      if (metadata.type === 'custom.user_input' && db.prepare("SELECT 1 FROM run_events WHERE session_id = ? AND type = ? AND data_id = ? LIMIT 1").get(identity.id, metadata.type, metadata.dataId)) throw consistencyError('Steering input already has a Pi Entry')
      const row = insert.get(identity.id, runId, metadata.type, metadata.dataId, metadata.entryId, metadata.parentEntryId, entry.timestamp, serialized) as { sourceRef: string }
      return { sourceRef: conversationRecordId(row.sourceRef).toString(), runId, entry }
    })
  }

  /** 业务引用须先移除；保留旧祖先和其他 Run 的宿主记录，并按原生依赖逆序修剪。 */
  replaceInput(identity: Identity, runId: string, sourceRef: string, input: string, references?: readonly ContentReference[], attachments?: readonly import('@keiko/protocol').ImageAttachment[], commandSpans?: readonly CommandSpan[]): void {
    const db = this.database(identity)
    this.assertTransaction(db)
    const rows = this.read(identity, {})
    const index = rows.findIndex((row) => row.sourceRef === sourceRef)
    const original = rows[index]
    const data = original?.entry.data as { runId?: string; role?: string; content?: string } | undefined
    if (!original || original.runId !== runId || original.entry.type !== 'custom' ||
        !['keiko.host-message'].includes(String(original.entry.customType)) || data?.runId !== runId || data.role !== 'user') {
      throw consistencyError('Run input cannot be replaced')
    }
    const marker = rows.findIndex((row) => row.entry.type === 'custom' &&
      row.entry.customType === 'keiko.run' && (row.entry.data as { runId?: string })?.runId === runId)
    const boundary = marker < 0 ? index + 1 : Math.min(index + 1, marker)
    const kept = rows.slice(0, boundary)
    const removed = rows.slice(boundary).filter((row) => row.runId === runId && row !== original)
    const retained = rows.slice(boundary).filter((row) => row.runId !== runId || row === original)
    let parentId = kept.at(-1)?.entry.id ?? null
    for (const row of retained) {
      if (row.entry.type !== 'custom' || !['keiko.host-message', 'keiko.tool-call.v1', 'keiko.tool-result.v1'].includes(String(row.entry.customType))) {
        throw consistencyError('Edit would remove another execution context')
      }
      const entry = { ...row.entry, parentId }
      assertStoredRecord(db, { sessionId: identity.id, runId: row.runId, seq: null, type: 'pi.entry', timestamp: entry.timestamp,
        data: entry }, row.sourceRef)
      db.prepare("UPDATE run_events SET parent_entry_id = ?, data = json_set(data, '$.parentId', ?) WHERE id = ?")
        .run(parentId, parentId, conversationRecordId(row.sourceRef))
      row.entry = entry
      parentId = row.entry.id
    }
    // 先解除旧 alias，再检查其原生目标是否仍被其他记录引用。
    const nextReferences = parseContentReferences(references === undefined ? (data as { references?: unknown }).references : references)
    if (typeof input !== 'string') throw consistencyError('Replacement input is not text')
    const nextAttachments = attachments ?? (data as { attachments?: readonly import('@keiko/protocol').ImageAttachment[] }).attachments ?? []
    const nextSpans = editCommandSpans({ input: data.content ?? null, commandSpans: (data as { commandSpans?: readonly CommandSpan[] }).commandSpans }, input, commandSpans)
    const nextData = { ...data, content: input, references: nextReferences, attachments: nextAttachments, commandSpans: nextSpans } as Record<string, unknown>
    delete nextData.reference
    if (!nextSpans.length) delete nextData.commandSpans
    assertStoredRecord(db, { sessionId: identity.id, runId, seq: null, type: 'pi.entry', timestamp: original.entry.timestamp,
      data: { ...original.entry, data: nextData } }, sourceRef)
    db.prepare("UPDATE run_events SET data = json_set(data, '$.data', json(?)) WHERE id = ?")
      .run(stringifyStorageJson(nextData), conversationRecordId(sourceRef))
    deleteConversationEntries(db, identity.id, removed.map((row) => row.sourceRef))
  }

  private database(identity: Identity): Database.Database {
    this.manager.assertAvailable(identity.agentId)
    return this.manager.getDatabase(identity.agentId)
  }

  private assertTransaction(db: Database.Database): void {
    if (!db.inTransaction) throw consistencyError('Conversation mutation requires a business transaction')
  }
}

function mapEntry(row: EntryRow, sessionId: string): ConversationEntryRecord {
  const entry = JSON.parse(row.data) as ConversationEntry
  if (row.sessionId !== sessionId) throw consistencyError('Pi Entry belongs to another Session')
  assertSessionRecord({ ...row, type: entry.customType === CONVERSATION_CONTEXT_ANCESTOR_TYPE ? 'pi.entry' : row.type, data: entry })
  return { sourceRef: row.sourceRef, runId: row.runId, entry }
}

function consistencyError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'STORAGE_CONSISTENCY_ERROR' })
}

function mergeCommitNotice(
  target: { affectsOverview: boolean; sessionIds: Set<string> | null; deltasOnly: boolean },
  incoming?: TransactionCommitNotice,
): void {
  if (incoming?.affectsOverview !== false) target.affectsOverview = true
  if (incoming?.deltasOnly !== true) target.deltasOnly = false
  if (incoming?.sessionId) {
    target.sessionIds?.add(incoming.sessionId)
  } else {
    target.sessionIds = null
  }
}
