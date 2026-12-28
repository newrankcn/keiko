import { stringifyStorageJson } from './sqlite-value-validation.js'
import { SqliteSessionInputs } from './sqlite-session-inputs.js'
import { isDeepStrictEqual } from 'node:util'
import {
  CONVERSATION_CONTEXT_ANCESTOR_TYPE,
  CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
  PI_ENTRY_RECORD_TYPES,
  assertSessionRecord,
  conversationRecordId,
  editCommandSpans,
  editContentReferences,
  foldConversationContextPrefixEntries,
  isSyntheticContextPrefixEntryId,
  parseConversationContextAnchor,
  sessionRecordMetadata,
  type CommandSpan,
  type ContentReference,
  type ConversationContextAnchor,
  type ConversationContextPrefixEntry,
  type ConversationContextReadOptions,
  type ConversationContextWatermark,
  type ConversationContextWindow,
  type ConversationEntry,
  type ConversationEntryRecord,
  type ConversationEntryStoragePort,
  type NotificationEventPayload,
  type Session,
  type TransactionCommitNotice,
} from '@keiko/protocol'
import type Database from 'better-sqlite3'
import type { AgentStoreManager } from './agent-store-manager.js'
import { assertStoredRecord, deleteConversationEntries } from './sqlite-record-validation.js'

type Identity = Pick<Session, 'id' | 'agentId'>
interface EntryRow {
  sourceRef: string
  sessionId: string
  runId: string | null
  seq: number | null
  type: string
  timestamp: string
  dataId?: string | null
  entryId?: string | null
  parentEntryId?: string | null
  data: string
}

interface SkeletonRow {
  sourceRef: string
  type: string
  entryId: string
  parentEntryId: string | null
  data: string | null
}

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

/** 原生 Entry 使用已有 Agent 连接，所有正文与锚点追加都参与调用方的同一业务事务。 */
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

  /** O(1) 读取会话最新 Pi Entry 水位与目标分支叶子位置，命中部分与定点索引。 */
  readContextWatermark(identity: Identity, leafEntryId?: string | null): ConversationContextWatermark {
    const db = this.database(identity)
    const latest = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, entry_id AS entryId FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL ORDER BY id DESC LIMIT 1`)
      .get(identity.id) as { sourceRef: string; entryId: string } | undefined
    if (!latest) return { latestRowId: null, leafRowId: null, leafEntryId: null }
    if (leafEntryId === null) {
      return { latestRowId: latest.sourceRef, leafRowId: null, leafEntryId: null }
    }
    if (leafEntryId === undefined || leafEntryId === latest.entryId) {
      return { latestRowId: latest.sourceRef, leafRowId: latest.sourceRef, leafEntryId: latest.entryId }
    }
    const target = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, entry_id AS entryId FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? ORDER BY id DESC LIMIT 1`)
      .get(identity.id, leafEntryId) as { sourceRef: string; entryId: string } | undefined
    if (!target) throw consistencyError('Target branch leaf entry is missing')
    return { latestRowId: latest.sourceRef, leafRowId: target.sourceRef, leafEntryId: target.entryId }
  }

  /**
   * 沿当前活跃分支叶子反向早停装载有界执行窗口（O(K)）：
   * 1) 严格沿 parent_entry_id 走本分支祖先链，天然支持多分支隔离；
   * 2) 遇到具完整 systemMessage 且满足 currentRun 恢复边界的最新 compaction 后，
   *    到达 firstKeptEntryId 即停，并通过 idx_run_events_data_record O(1) 读取对应锚点；
   * 3) 兼容无持久化锚点的存量老检查点：使用轻骨架只读回溯折叠前置状态，返回同样 O(K) 窗口；
   * 4) 无安全检查点时完整返回该活跃分支记录，不改变 Pi 语义。
   */
  readContextWindow(
    identity: Identity,
    runId: string,
    options?: ConversationContextReadOptions,
  ): ConversationContextWindow {
    const db = this.database(identity)
    const latest = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, entry_id AS entryId FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL ORDER BY id DESC LIMIT 1`)
      .get(identity.id) as { sourceRef: string; entryId: string } | undefined
    if (!latest) {
      return {
        latestRowId: null,
        leafRowId: null,
        leafEntryId: null,
        boundaryRowId: null,
        truncated: false,
        prefixEntries: [],
        entries: [],
      }
    }
    if (options?.leafEntryId === null) {
      return {
        latestRowId: latest.sourceRef,
        leafRowId: null,
        leafEntryId: null,
        boundaryRowId: null,
        truncated: false,
        prefixEntries: [],
        entries: [],
      }
    }

    const findByRowId = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE id = ? AND session_id = ? AND entry_id IS NOT NULL LIMIT 1`)
    const findByEntryId = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? ORDER BY id DESC LIMIT 1`)
    const findParentByEntryId = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? AND id < ? ORDER BY id DESC LIMIT 1`)
    const findEntryRowId = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? AND id < ? ORDER BY id DESC LIMIT 1`)
    const findAnchor = db.prepare(`SELECT data FROM run_events
      WHERE session_id = ? AND type = ? AND data_id = ? ORDER BY id DESC LIMIT 1`)

    const leafRow = options?.leafEntryId !== undefined && options.leafEntryId !== latest.entryId
      ? findByEntryId.get(identity.id, options.leafEntryId) as EntryRow | undefined
      : findByRowId.get(conversationRecordId(latest.sourceRef), identity.id) as EntryRow | undefined
    if (!leafRow) throw consistencyError('Target branch leaf entry is missing')

    const runMinRow = db.prepare(`SELECT CAST(min(id) AS TEXT) AS minId FROM run_events
      WHERE session_id = ? AND run_id = ? AND entry_id IS NOT NULL`)
      .get(identity.id, runId) as { minId: string | null } | undefined
    const currentRunMinId = runMinRow?.minId ? conversationRecordId(runMinRow.minId) : null

    const collected: ConversationEntryRecord[] = []
    let candidate: { compactionEntryId: string; firstKeptEntryId: string; firstKeptRowId: bigint } | null = null
    let truncated = false
    let prefixEntries: readonly ConversationContextPrefixEntry[] = []

    let currentRow: EntryRow | undefined = leafRow
    while (currentRow) {
      const currentRowId = conversationRecordId(currentRow.sourceRef)
      const record = mapEntry(currentRow, identity.id)
      collected.push(record)

      if (candidate && currentRowId < candidate.firstKeptRowId) {
        // firstKeptEntryId 不在当前活跃分支链上，放弃该无效截断候选并继续回溯。
        candidate = null
      }

      if (!candidate && currentRow.type === 'pi.compaction' && isSafeCompactionEntry(record.entry)) {
        const firstKeptEntryId = record.entry.firstKeptEntryId as string
        let firstKeptRowId: bigint | null = null
        if (firstKeptEntryId === record.entry.id) {
          firstKeptRowId = currentRowId
        } else {
          const kept = findEntryRowId.get(identity.id, firstKeptEntryId, currentRowId) as { sourceRef: string } | undefined
          if (kept) firstKeptRowId = conversationRecordId(kept.sourceRef)
        }
        // 仅当当前 Run 的全部记录都落在该边界之后（或未落库）时，才允许在此处截断，避免状态倒置。
        if (firstKeptRowId !== null && (currentRunMinId === null || firstKeptRowId <= currentRunMinId)) {
          candidate = {
            compactionEntryId: record.entry.id,
            firstKeptEntryId,
            firstKeptRowId,
          }
        }
      }

      if (candidate && record.entry.id === candidate.firstKeptEntryId) {
        const anchorRow = findAnchor.get(
          identity.id,
          CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
          candidate.compactionEntryId,
        ) as { data: string } | undefined
        if (anchorRow) {
          const anchor = parseConversationContextAnchor(JSON.parse(anchorRow.data))
          if (anchor.firstKeptEntryId === candidate.firstKeptEntryId) {
            truncated = true
            prefixEntries = anchor.prefixEntries
            break
          }
        }
        // 存量老检查点尚无持久化锚点：只读扫描更早祖先的状态骨架并折叠，仍保证内存窗口 O(K)。
        truncated = true
        prefixEntries = record.entry.parentId
          ? this.foldLegacyAncestorPrefix(db, identity.id, record.entry.parentId, currentRowId)
          : []
        break
      }

      const parentEntryId = record.entry.parentId
      if (!parentEntryId) break
      currentRow = findParentByEntryId.get(identity.id, parentEntryId, currentRowId) as EntryRow | undefined
    }

    collected.reverse()
    return {
      latestRowId: latest.sourceRef,
      leafRowId: leafRow.sourceRef,
      leafEntryId: leafRow.entryId ?? collected.at(-1)?.entry.id ?? null,
      boundaryRowId: collected[0]?.sourceRef ?? null,
      truncated,
      prefixEntries,
      entries: collected,
    }
  }

  /** 读取指定行 ID 之后追加的 Pi Entry，用于热缓存 O(Δ) 增量追平。 */
  readEntriesAfter(identity: Identity, afterRowId: string, limit = 65): readonly ConversationEntryRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw consistencyError('Invalid Entry page size')
    const after = afterRowId === '0' ? 0n : conversationRecordId(afterRowId)
    const rows = this.database(identity).prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND id > ?
      ORDER BY id ASC LIMIT ?`)
      .all(identity.id, after, limit) as EntryRow[]
    return rows.map((row) => mapEntry(row, identity.id))
  }

  /** 在当前立即写事务内幂等保存绑定到指定 compaction Entry 的不可变上下文锚点。 */
  saveContextAnchor(identity: Identity, runId: string | null, anchor: ConversationContextAnchor): void {
    const db = this.database(identity)
    this.assertTransaction(db)
    const timestamp = new Date().toISOString()
    const envelope = {
      sessionId: identity.id,
      runId,
      seq: null,
      type: CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE,
      timestamp,
      data: anchor,
    }
    assertStoredRecord(db, envelope)
    const serialized = stringifyStorageJson(anchor)
    const matches = db.prepare(`SELECT CAST(id AS TEXT) AS id, run_id AS runId, data FROM run_events
      WHERE session_id = ? AND type = ? AND data_id = ? LIMIT 2`)
      .all(identity.id, CONVERSATION_CONTEXT_ANCHOR_RECORD_TYPE, anchor.compactionEntryId) as Array<{
        id: string; runId: string | null; data: string
      }>
    if (matches.length > 1) throw consistencyError('Duplicate conversation context anchor')
    const prior = matches[0]
    if (prior) {
      if (prior.runId !== runId || !isDeepStrictEqual(JSON.parse(prior.data), JSON.parse(serialized))) {
        throw consistencyError('Conversation context anchor changed')
      }
      return
    }
    const metadata = sessionRecordMetadata(envelope)
    db.prepare(`INSERT INTO run_events (session_id, run_id, seq, type, data_id, entry_id, parent_entry_id, timestamp, data)
      VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?)`)
      .run(identity.id, runId, metadata.type, metadata.dataId, timestamp, serialized)
  }

  /** 沿父链按需读取从 fromEntryId 到 stopAtEntryId（不含）的有序真实 Entry，供跨边界分支摘要使用。 */
  readBranchRange(
    identity: Identity,
    fromEntryId: string,
    stopAtEntryId: string | null,
  ): readonly ConversationEntryRecord[] {
    if (stopAtEntryId !== null && fromEntryId === stopAtEntryId) return []
    const db = this.database(identity)
    const findStart = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? ORDER BY id DESC LIMIT 1`)
    const findParent = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? AND id < ? ORDER BY id DESC LIMIT 1`)
    const collected: ConversationEntryRecord[] = []
    let current = findStart.get(identity.id, fromEntryId) as EntryRow | undefined
    while (current) {
      const record = mapEntry(current, identity.id)
      if (stopAtEntryId !== null && record.entry.id === stopAtEntryId) break
      collected.push(record)
      if (!record.entry.parentId) break
      current = findParent.get(
        identity.id,
        record.entry.parentId,
        conversationRecordId(current.sourceRef),
      ) as EntryRow | undefined
    }
    collected.reverse()
    return collected
  }

  read(identity: Identity, query: Parameters<ConversationEntryStoragePort['read']>[1]): readonly ConversationEntryRecord[] {
    const db = this.database(identity)
    if (query.sourceRefs?.length === 0) return []
    const predicates = ['session_id = ?', 'entry_id IS NOT NULL']
    const parameters: Array<string | bigint | number> = [identity.id]
    if (query.runId !== undefined) { predicates.push('run_id = ?'); parameters.push(query.runId) }
    if (query.entryId !== undefined) { predicates.push('entry_id = ?'); parameters.push(query.entryId) }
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
    if (query.sourceRefs || query.entryId !== undefined || (query.latest && query.runId === undefined)) {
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
      if (
        isSyntheticContextPrefixEntryId(entry.id) ||
        isSyntheticContextPrefixEntryId(entry.parentId) ||
        (entry.type === 'custom' && entry.customType === CONVERSATION_CONTEXT_ANCESTOR_TYPE)
      ) {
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
      if (metadata.type === 'custom.user_input' && db.prepare('SELECT 1 FROM run_events WHERE session_id = ? AND type = ? AND data_id = ? LIMIT 1').get(identity.id, metadata.type, metadata.dataId)) throw consistencyError('Steering input already has a Pi Entry')
      const row = insert.get(identity.id, runId, metadata.type, metadata.dataId, metadata.entryId, metadata.parentEntryId, entry.timestamp, serialized) as { sourceRef: string }
      return { sourceRef: conversationRecordId(row.sourceRef).toString(), runId, entry }
    })
  }

  /**
   * 仅扫描最后一轮起点之后的尾段记录（O(K_run)），避免随会话总长度全量读取。
   * 业务引用须先移除；保留旧祖先和其他 Run 的宿主记录，并按原生依赖逆序修剪。
   */
  replaceInput(
    identity: Identity,
    runId: string,
    sourceRef: string,
    input: string,
    references?: readonly ContentReference[],
    attachments?: readonly import('@keiko/protocol').ImageAttachment[],
    commandSpans?: readonly CommandSpan[],
  ): void {
    const db = this.database(identity)
    this.assertTransaction(db)
    const sourceRefId = conversationRecordId(sourceRef)
    const originalRow = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE id = ? AND session_id = ? AND entry_id IS NOT NULL LIMIT 1`)
      .get(sourceRefId, identity.id) as EntryRow | undefined
    const original = originalRow ? mapEntry(originalRow, identity.id) : undefined
    const data = original?.entry.data as { runId?: string; role?: string; content?: string;
      references?: readonly ContentReference[]; commandSpans?: readonly CommandSpan[] } | undefined
    if (!original || original.runId !== runId || original.entry.type !== 'custom' ||
        !['keiko.host-message'].includes(String(original.entry.customType)) || data?.runId !== runId || data.role !== 'user') {
      throw consistencyError('Run input cannot be replaced')
    }

    const markerRow = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef FROM run_events
      WHERE session_id = ? AND run_id = ? AND type = 'custom.run' AND entry_id IS NOT NULL
      ORDER BY id ASC LIMIT 1`)
      .get(identity.id, runId) as { sourceRef: string } | undefined
    const markerId = markerRow ? conversationRecordId(markerRow.sourceRef) : null
    const tailStartId = markerId !== null && markerId <= sourceRefId ? markerId : sourceRefId + 1n

    const preceding = db.prepare(`SELECT entry_id AS entryId FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND id < ?
      ORDER BY id DESC LIMIT 1`)
      .get(identity.id, tailStartId) as { entryId: string } | undefined
    const tailRows = (db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, session_id AS sessionId, run_id AS runId,
      seq, type, timestamp, data_id AS dataId, entry_id AS entryId, parent_entry_id AS parentEntryId, data
      FROM run_events WHERE session_id = ? AND entry_id IS NOT NULL AND id >= ?
      ORDER BY id ASC`)
      .all(identity.id, tailStartId) as EntryRow[]).map((row) => mapEntry(row, identity.id))

    const removed = tailRows.filter((row) => row.runId === runId && row.sourceRef !== sourceRef)
    const retained = tailRows.filter((row) => row.runId !== runId || row.sourceRef === sourceRef)
    let parentId = preceding?.entryId ?? null
    for (const row of retained) {
      if (row.entry.type !== 'custom' || !['keiko.host-message', 'keiko.tool-call.v1', 'keiko.tool-result.v1'].includes(String(row.entry.customType))) {
        throw consistencyError('Edit would remove another execution context')
      }
      const entry = { ...row.entry, parentId }
      assertStoredRecord(db, {
        sessionId: identity.id,
        runId: row.runId,
        seq: null,
        type: 'pi.entry',
        timestamp: entry.timestamp,
        data: entry,
      }, row.sourceRef)
      db.prepare("UPDATE run_events SET parent_entry_id = ?, data = json_set(data, '$.parentId', ?) WHERE id = ?")
        .run(parentId, parentId, conversationRecordId(row.sourceRef))
      row.entry = entry
      if (row.sourceRef === sourceRef) original.entry = entry
      parentId = row.entry.id
    }
    // 先解除旧 alias，再检查其原生目标是否仍被其他记录引用。
    if (typeof input !== 'string') throw consistencyError('Replacement input is not text')
    const nextAttachments = attachments ?? (data as { attachments?: readonly import('@keiko/protocol').ImageAttachment[] }).attachments ?? []
    const previous = { input: data.content ?? null, commandSpans: data.commandSpans, references: data.references }
    const nextSpans = editCommandSpans(previous, input, commandSpans)
    const nextReferences = editContentReferences(previous, input, references, nextSpans)
    const nextData = { ...data, content: input, references: nextReferences, attachments: nextAttachments, commandSpans: nextSpans } as Record<string, unknown>
    delete nextData.reference
    if (!nextSpans.length) delete nextData.commandSpans
    assertStoredRecord(db, {
      sessionId: identity.id,
      runId,
      seq: null,
      type: 'pi.entry',
      timestamp: original.entry.timestamp,
      data: { ...original.entry, data: nextData },
    }, sourceRef)
    db.prepare("UPDATE run_events SET data = json_set(data, '$.data', json(?)) WHERE id = ?")
      .run(stringifyStorageJson(nextData), sourceRefId)
    deleteConversationEntries(db, identity.id, removed.map((row) => row.sourceRef))
  }

  /**
   * 兼容升级前无持久化锚点的存量压缩检查点：
   * 沿父链仅提取少量状态类记录的 JSON，跳过普通消息/工具大正文并在内存中折叠为常数级前缀。
   */
  private foldLegacyAncestorPrefix(
    db: Database.Database,
    sessionId: string,
    startParentEntryId: string,
    beforeRowId: bigint,
  ): readonly ConversationContextPrefixEntry[] {
    const findSkeleton = db.prepare(`SELECT CAST(id AS TEXT) AS sourceRef, type, entry_id AS entryId,
      parent_entry_id AS parentEntryId,
      CASE
        WHEN type IN ('pi.thinking_level_change', 'pi.model_change', 'pi.session_info', 'custom.run') THEN data
        WHEN type = 'pi.message' AND json_extract(data, '$.message.role') = 'assistant' THEN data
        WHEN type = 'pi.custom' AND json_extract(data, '$.customType') IN ('pi.virtual-model-state', 'codemode-store') THEN data
        ELSE NULL
      END AS data
      FROM run_events
      WHERE session_id = ? AND entry_id IS NOT NULL AND entry_id = ? AND id < ?
      ORDER BY id DESC LIMIT 1`)

    const stateEntries: ConversationEntry[] = []
    let parentId: string | null = startParentEntryId
    let upperRowId = beforeRowId
    while (parentId) {
      const row = findSkeleton.get(sessionId, parentId, upperRowId) as SkeletonRow | undefined
      if (!row) break
      if (row.data !== null) {
        stateEntries.push(JSON.parse(row.data) as ConversationEntry)
      }
      upperRowId = conversationRecordId(row.sourceRef)
      parentId = row.parentEntryId
    }
    stateEntries.reverse()
    return foldConversationContextPrefixEntries(stateEntries)
  }

  private database(identity: Identity): Database.Database {
    this.manager.assertAvailable(identity.agentId)
    return this.manager.getDatabase(identity.agentId)
  }

  private assertTransaction(db: Database.Database): void {
    if (!db.inTransaction) throw consistencyError('Conversation mutation requires a business transaction')
  }
}

function isSafeCompactionEntry(entry: ConversationEntry): boolean {
  if (entry.type !== 'compaction') return false
  if (typeof entry.firstKeptEntryId !== 'string' || entry.firstKeptEntryId.length === 0) return false
  const systemMessage = entry.systemMessage
  return systemMessage !== null &&
    typeof systemMessage === 'object' &&
    !Array.isArray(systemMessage) &&
    (systemMessage as { role?: unknown }).role === 'system'
}

function mapEntry(row: EntryRow, sessionId: string): ConversationEntryRecord {
  const entry = JSON.parse(row.data) as ConversationEntry
  if (row.sessionId !== sessionId) throw consistencyError('Pi Entry belongs to another Session')
  assertSessionRecord({ ...row, data: entry })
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
