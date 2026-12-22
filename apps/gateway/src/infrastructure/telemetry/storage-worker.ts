import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import type { TelemetrySpan, TelemetryQuery, TelemetryTrace } from '@keiko/protocol'
import { migrateStorage } from '../database/storage-initialization.js'
import { ModelStatisticsAccumulator } from './model-statistics.js'
import { entityQueryScope, entityScope, TELEMETRY_ENTITIES } from './entities.js'

const channel = parentPort!
const options = workerData as { file: string; enabled: boolean; historyDays: number }
const STATISTICS_CACHE_LIMIT = 64

let database: Database.Database | undefined
let initialMaintenance: NodeJS.Timeout | undefined
let maintenance: NodeJS.Timeout | undefined
let cleaning: NodeJS.Immediate | undefined
/** 仅缓存已聚合的轻量统计基线（不含 Span 原文），按会话写入与清理精确失效。 */
const statisticsCache = new Map<string, { accumulator: ModelStatisticsAccumulator; earliestReceivedAt: number }>()
const time = (value: readonly [number, number]) => value[0] * 1000 + value[1] / 1e6
const cutoff = () => Math.max(Number.MIN_SAFE_INTEGER, Date.now() - options.historyDays * 86_400_000)

function invalidateSessionStatisticsCache(sessionId: string): void {
  const token = `\0${sessionId}\0`
  for (const key of statisticsCache.keys()) {
    if (key.includes(token)) statisticsCache.delete(key)
  }
}

/** 截断并清洗异常文本，仅向主线程回传可用于日志排障的简短原因。 */
function formatError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause)
  return text.replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 240)
}

/** 调用方持有实例锁；独立执行观测库迁移，失败时保留原库并降级。 */
function open(): 'available' | 'absent' {
  let existing: fs.Stats | undefined
  try { existing = fs.lstatSync(options.file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('TELEMETRY_FORMAT_INVALID')
  if (!options.enabled && !existing) return 'absent'
  const db = database = new Database(options.file, { timeout: 5000 })
  if (process.platform !== 'win32') fs.chmodSync(options.file, 0o600)
  db.pragma('foreign_keys = ON')
  migrateStorage(db, 'telemetry')
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 1000')
  // 首次清理延后到 ready 之后执行，避免启动期清理与 checkpoint 挤占打开超时预算。
  initialMaintenance = setTimeout(() => {
    initialMaintenance = undefined
    try { maintain() } catch (cause) { channel.postMessage({ event: 'diagnostic', reasonCode: 'TELEMETRY_MAINTENANCE_FAILED', detail: formatError(cause) }) }
  }, 5000)
  initialMaintenance.unref()
  maintenance = setInterval(() => { try { maintain() } catch (cause) { channel.postMessage({ event: 'diagnostic', reasonCode: 'TELEMETRY_MAINTENANCE_FAILED', detail: formatError(cause) }) } }, 60_000)
  maintenance.unref()
  return 'available'
}

/** 一批至多 256 个 Span；事实、摘要和业务索引同事务提交，重复不延长寿命。 */
function write(batch: TelemetrySpan[]): void {
  const db = database!
  if (batch.length > 256) throw new Error('TELEMETRY_BATCH_INVALID')
  const insert = db.prepare('INSERT OR IGNORE INTO telemetry_spans VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const insertEntity = db.prepare('INSERT OR IGNORE INTO telemetry_span_entities (trace_id, span_id, entity_type, entity_scope, entity_id) VALUES (?, ?, ?, ?, ?)')
  const summarize = db.prepare(`INSERT INTO telemetry_traces VALUES (?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(trace_id) DO UPDATE SET root_span_id = coalesce(telemetry_traces.root_span_id, excluded.root_span_id),
    start_time_ms = min(telemetry_traces.start_time_ms, excluded.start_time_ms),
    end_time_ms = max(telemetry_traces.end_time_ms, excluded.end_time_ms), last_received_at = excluded.last_received_at,
    span_count = telemetry_traces.span_count + 1, error_count = telemetry_traces.error_count + excluded.error_count`)
  const invalidatedSessions = new Set<string>()
  db.transaction(() => {
    const received = Date.now()
    for (const span of batch) {
      if (!span.endTime) throw new Error('TELEMETRY_BATCH_INVALID')
      const start = time(span.startTime), end = time(span.endTime)
      if (!insert.run(span.context.traceId, span.context.spanId, start, end, received, span.name, span.statusCode, JSON.stringify(span)).changes) continue
      if (span.name === 'keiko.model.request' || span.name === 'keiko.model.compaction') {
        const sessionId = span.attributes['keiko.session.id']
        if (typeof sessionId === 'string' && sessionId) invalidatedSessions.add(sessionId)
      }
      for (const [entity, key] of TELEMETRY_ENTITIES) {
        const values = span.attributes[key], scope = entityScope(entity, span.attributes)
        for (const id of Array.isArray(values) ? values : [values]) {
          if (typeof id === 'string' && id) insertEntity.run(span.context.traceId, span.context.spanId, entity, scope, id)
        }
      }
      summarize.run(span.context.traceId, span.parentContext ? null : span.context.spanId, start, end, received, span.statusCode === 'ERROR' ? 1 : 0)
    }
  })()
  for (const sessionId of invalidatedSessions) invalidateSessionStatisticsCache(sessionId)
}

/** 按已落盘 Span 重建派生摘要；不读取业务库，不补造缺失父区间。 */
function refresh(traceId: string): void {
  const db = database!
  db.prepare('DELETE FROM telemetry_traces WHERE trace_id = ?').run(traceId)
  db.prepare(`INSERT INTO telemetry_traces SELECT trace_id,
    min(CASE WHEN json_extract(snapshot_json, '$.parentContext') IS NULL THEN span_id END),
    min(start_time_ms), max(end_time_ms), max(received_at), count(*), sum(status_code = 'ERROR')
    FROM telemetry_spans WHERE trace_id = ? GROUP BY trace_id`).run(traceId)
}

/** 每轮只清理 256 项，避免清理长事务挤占观测写入与查询。 */
function maintain(): void {
  if (!database || cleaning) return
  if (clean() === 256) {
    cleaning = setImmediate(() => {
      cleaning = undefined
      try { maintain() } catch (cause) { channel.postMessage({ event: 'diagnostic', reasonCode: 'TELEMETRY_MAINTENANCE_FAILED', detail: formatError(cause) }) }
    })
    cleaning.unref()
  }
}

function clean(): number {
  const db = database!
  const expired = db.prepare('SELECT trace_id AS traceId, span_id AS spanId FROM telemetry_spans WHERE received_at <= ? ORDER BY received_at LIMIT 256').all(cutoff()) as { traceId: string; spanId: string }[]
  if (!expired.length) return 0
  db.transaction(() => {
    const remove = db.prepare('DELETE FROM telemetry_spans WHERE trace_id = ? AND span_id = ?')
    for (const row of expired) remove.run(row.traceId, row.spanId)
    for (const id of new Set(expired.map((row) => row.traceId))) refresh(id)
  })()
  statisticsCache.clear()
  db.pragma('wal_checkpoint(PASSIVE)')
  return expired.length
}

/** 系统摘要从未过期事实聚合，清理尚未物理完成也不泄露过期记录。 */
function summary(traceId: string): TelemetryTrace | null {
  const row = database!.prepare(`SELECT trace_id AS traceId,
    min(CASE WHEN json_extract(snapshot_json, '$.parentContext') IS NULL THEN span_id END) AS rootSpanId,
    min(start_time_ms) AS startTime, max(end_time_ms) AS endTime, count(*) AS spanCount,
    sum(status_code = 'ERROR') AS errorCount FROM telemetry_spans WHERE trace_id = ? AND received_at > ? GROUP BY trace_id`).get(traceId, cutoff()) as Omit<TelemetryTrace, 'active' | 'integrity'> | undefined
  return row ? { ...row, active: false, integrity: 'unknown' } : null
}

function list(query: TelemetryQuery & { boundary?: [number, string]; memoryMatches: string[]; memoryKeys: { traceId: string; spanId: string }[] }) {
  const expires = cutoff()
  const conditions = ['m.received_at > ?', 'm.start_time_ms >= ?', 'm.start_time_ms <= ?']
  const parameters: (string | number)[] = [expires, query.from!, query.to!]
  let entityJoin = ''
  for (const [entity, , key] of TELEMETRY_ENTITIES) {
    const id = query[key]
    if (!id) continue
    const scope = entityQueryScope(entity, query)
    if (!entityJoin) {
      // 首个实体条件用 JOIN 驱动 idx_telemetry_span_entities，避免按 runId/sessionId 查询时全表扫描 telemetry_spans。
      entityJoin = 'JOIN telemetry_span_entities e0 ON e0.trace_id = m.trace_id AND e0.span_id = m.span_id'
      conditions.push(`e0.entity_type = ? AND e0.entity_id = ?${scope === undefined ? '' : ' AND e0.entity_scope = ?'}`)
    } else {
      conditions.push(`EXISTS (SELECT 1 FROM telemetry_span_entities c WHERE c.trace_id = m.trace_id AND c.span_id = m.span_id AND c.entity_type = ? AND c.entity_id = ?${scope === undefined ? '' : ' AND c.entity_scope = ?'})`)
    }
    parameters.push(entity, id)
    if (scope !== undefined) parameters.push(scope)
  }
  if (query.spanName) { conditions.push('m.name = ?'); parameters.push(query.spanName) }
  if (query.errorsOnly) conditions.push("m.status_code = 'ERROR'")
  const boundary = query.boundary
  const rows = database!.prepare(`SELECT s.trace_id AS traceId, min(s.start_time_ms) AS startTime FROM telemetry_spans s
    WHERE s.received_at > ? AND s.trace_id IN (SELECT DISTINCT m.trace_id FROM telemetry_spans m ${entityJoin} WHERE ${conditions.join(' AND ')}) GROUP BY s.trace_id ${boundary ? 'HAVING (min(s.start_time_ms) < ? OR (min(s.start_time_ms) = ? AND s.trace_id < ?))' : ''}
    ORDER BY startTime DESC, s.trace_id DESC LIMIT ?`).all(expires, ...parameters, ...(boundary ? [boundary[0], boundary[0], boundary[1]] : []), query.limit! + 1) as { traceId: string }[]
  const ids = new Set([...rows.map((row) => row.traceId), ...query.memoryMatches])
  const known = query.memoryKeys.filter((item) => database!.prepare('SELECT 1 FROM telemetry_spans WHERE trace_id = ? AND span_id = ? AND received_at > ?').get(item.traceId, item.spanId, expires)).map((item) => `${item.traceId}:${item.spanId}`)
  return { traces: [...ids].map((id) => summary(id)).filter((value) => value !== null), known }
}

/** Worker 内流式聚合当前会话；优先复用有界 LRU 持久化基线，已落盘快照优先于传入的待写快照。 */
function sessionStatistics(input: { agentId: string; sessionId: string; modelId: string | null; memory: TelemetrySpan[] }) {
  const expires = cutoff()
  const cacheKey = `${input.agentId}\0${input.sessionId}\0${input.modelId ?? ''}`
  const cached = statisticsCache.get(cacheKey)
  let accumulator: ModelStatisticsAccumulator
  if (cached && cached.earliestReceivedAt > expires) {
    statisticsCache.delete(cacheKey)
    statisticsCache.set(cacheKey, cached)
    accumulator = cached.accumulator.clone()
  } else {
    const baseline = new ModelStatisticsAccumulator(input.agentId, input.sessionId, input.modelId)
    let earliestReceivedAt = Number.POSITIVE_INFINITY
    const rows = database!.prepare(`SELECT s.snapshot_json AS snapshot, s.received_at AS receivedAt FROM telemetry_spans s
      JOIN telemetry_span_entities c ON c.trace_id = s.trace_id AND c.span_id = s.span_id
      WHERE c.entity_type = 'session' AND c.entity_scope = '' AND c.entity_id = ?
        AND s.received_at > ? AND s.name IN ('keiko.model.request', 'keiko.model.compaction')`)
    for (const row of rows.iterate(input.sessionId, expires) as Iterable<{ snapshot: string; receivedAt: number }>) {
      if (row.receivedAt < earliestReceivedAt) earliestReceivedAt = row.receivedAt
      baseline.add(JSON.parse(row.snapshot) as TelemetrySpan)
    }
    statisticsCache.delete(cacheKey)
    statisticsCache.set(cacheKey, { accumulator: baseline, earliestReceivedAt })
    if (statisticsCache.size > STATISTICS_CACHE_LIMIT) {
      const oldestKey = statisticsCache.keys().next().value
      if (oldestKey !== undefined) statisticsCache.delete(oldestKey)
    }
    accumulator = baseline.clone()
  }
  if (input.memory.length > 0) {
    const exists = database!.prepare('SELECT 1 FROM telemetry_spans WHERE trace_id = ? AND span_id = ? AND received_at > ?')
    for (const span of input.memory) {
      if (!exists.get(span.context.traceId, span.context.spanId, expires)) accumulator.add(span)
    }
  }
  return accumulator.finish()
}

/** Run 范围沿可信实体关联取子孙，再加入祖先骨架；跨 Run 子树不可见。 */
function getTrace(args: { traceId: string; runId?: string; boundary?: [number, string]; limit: number;
  memoryEdges: { id: string; parent: string | null; owned: boolean; blocked: boolean }[] }) {
  const db = database!, expires = cutoff()
  const cte = `WITH RECURSIVE edges(id, parent, owned, blocked) AS (
    SELECT s.span_id, json_extract(s.snapshot_json, '$.parentContext.spanId'),
      EXISTS(SELECT 1 FROM telemetry_span_entities c WHERE c.trace_id = s.trace_id AND c.span_id = s.span_id AND c.entity_type = 'run' AND c.entity_scope = '' AND c.entity_id = ?),
      EXISTS(SELECT 1 FROM telemetry_span_entities c WHERE c.trace_id = s.trace_id AND c.span_id = s.span_id AND c.entity_type = 'run' AND c.entity_scope = '' AND c.entity_id <> ?)
      FROM telemetry_spans s WHERE s.trace_id = ? AND s.received_at > ?
    UNION ALL SELECT json_extract(m.value, '$.id'), json_extract(m.value, '$.parent'), json_extract(m.value, '$.owned'), json_extract(m.value, '$.blocked')
      FROM json_each(?) m WHERE NOT EXISTS(SELECT 1 FROM telemetry_spans s WHERE s.trace_id = ? AND s.received_at > ? AND s.span_id = json_extract(m.value, '$.id'))
  ), owned(id) AS (SELECT id FROM edges WHERE owned = 1 AND blocked = 0
    UNION SELECT e.id FROM edges e JOIN owned o ON e.parent = o.id WHERE e.blocked = 0),
  visible(id) AS (SELECT id FROM owned UNION SELECT e.parent FROM edges e JOIN visible v ON e.id = v.id WHERE e.parent IS NOT NULL)`
  const bindings = [args.runId ?? '', args.runId ?? '', args.traceId, expires, JSON.stringify(args.memoryEdges), args.traceId, expires]
  const visible = args.runId ? ' AND s.span_id IN (SELECT id FROM visible)' : ''
  const boundary = args.boundary
  const rows = db.prepare(`${cte} SELECT s.snapshot_json AS snapshot, s.span_id IN (SELECT id FROM owned) AS related
    FROM telemetry_spans s WHERE s.trace_id = ? AND s.received_at > ? ${visible}
    ${boundary ? 'AND (s.start_time_ms > ? OR (s.start_time_ms = ? AND s.span_id > ?))' : ''}
    ORDER BY s.start_time_ms, s.span_id LIMIT ?`).all(...bindings, args.traceId, expires, ...(boundary ? [boundary[0], boundary[0], boundary[1]] : []), args.limit + 1) as { snapshot: string; related: number }[]
  const spans = rows.map((row) => { const span = JSON.parse(row.snapshot) as TelemetrySpan; return args.runId && !row.related ? skeleton(span) : span })
  const aggregate = db.prepare(`${cte} SELECT s.trace_id AS traceId,
    min(CASE WHEN json_extract(s.snapshot_json, '$.parentContext') IS NULL THEN s.span_id END) AS rootSpanId,
    min(s.start_time_ms) AS startTime, max(s.end_time_ms) AS endTime, count(*) AS spanCount,
    sum(s.status_code = 'ERROR' ${args.runId ? 'AND s.span_id IN (SELECT id FROM owned)' : ''}) AS errorCount
    FROM telemetry_spans s WHERE s.trace_id = ? AND s.received_at > ? ${visible} GROUP BY s.trace_id`).get(...bindings, args.traceId, expires) as Omit<TelemetryTrace, 'active' | 'integrity'> | undefined
  const memoryVisibility = args.runId ? db.prepare(`${cte} SELECT id, id IN (SELECT id FROM owned) AS related FROM edges WHERE id IN (SELECT id FROM visible) AND id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`).all(...bindings, JSON.stringify(args.memoryEdges)) as { id: string; related: boolean }[] : []
  const exists = db.prepare('SELECT 1 FROM telemetry_spans WHERE trace_id = ? AND span_id = ? AND received_at > ?')
  const known = args.memoryEdges.filter((edge) => exists.get(args.traceId, edge.id, expires)).map((edge) => `${args.traceId}:${edge.id}`)
  return { trace: aggregate ? { ...aggregate, active: false, integrity: 'unknown' } : null, spans, known, memoryVisibility }
}

/** 祖先仅保留树形与时间，不携带其他业务实体的元数据。 */
function skeleton(span: TelemetrySpan): TelemetrySpan {
  return { ...span, name: 'keiko.ancestor', statusCode: 'UNSET', statusDescription: undefined,
    resource: { attributes: {} }, scope: { name: 'keiko.ancestor', attributes: {} }, attributes: {}, events: [], links: [],
    dropped: { attributes: 0, events: 0, links: 0 }, localDropped: { attributes: 0, events: 0, links: 0 } }
}

try { channel.postMessage({ event: 'ready', storage: open() }) }
catch (cause) {
  try { database?.close() } catch { /* 观察降级不覆盖原始原因。 */ }
  database = undefined
  const code = cause instanceof Error && /^TELEMETRY_[A-Z_]+$/.test(cause.message) ? cause.message : 'TELEMETRY_OPEN_FAILED'
  channel.postMessage({ event: 'ready', storage: 'unavailable', reasonCode: code, detail: formatError(cause) })
}

channel.on('message', (message: { id: number; operation: string; input: any }) => {
  const { id, operation, input } = message
  try {
    if (operation === 'close') {
      if (initialMaintenance) clearTimeout(initialMaintenance)
      if (maintenance) clearInterval(maintenance)
      if (cleaning) clearImmediate(cleaning)
      database?.close(); database = undefined
      channel.postMessage({ id, ok: true }); channel.close(); return
    }
    if (!database) {
      if (operation === 'list') { channel.postMessage({ id, ok: true, data: { traces: [], known: [] } }); return }
      if (operation === 'backup') { channel.postMessage({ id, ok: true, data: false }); return }
      throw new Error('TELEMETRY_UNAVAILABLE')
    }
    if (operation === 'backup') {
      const destinationPath = typeof input?.destinationPath === 'string' ? input.destinationPath : ''
      if (!destinationPath) throw new Error('TELEMETRY_COMMAND_INVALID')
      void database.backup(destinationPath).then(
        () => channel.postMessage({ id, ok: true, data: true }),
        (cause) => channel.postMessage({ id, ok: false, reasonCode: 'TELEMETRY_UNAVAILABLE', detail: formatError(cause) }),
      )
      return
    }
    let data: unknown
    if (operation === 'write') write(input)
    else if (operation === 'list') data = list(input)
    else if (operation === 'sessionStatistics') data = sessionStatistics(input)
    else if (operation === 'trace') data = getTrace(input)
    else if (operation === 'span') {
      const row = database.prepare('SELECT snapshot_json AS snapshot FROM telemetry_spans WHERE trace_id = ? AND span_id = ? AND received_at > ?').get(input.traceId, input.spanId, cutoff()) as { snapshot: string } | undefined
      data = row ? JSON.parse(row.snapshot) : null
    }
    else if (operation === 'clear') {
      database.transaction(() => { database!.exec('DELETE FROM telemetry_span_entities; DELETE FROM telemetry_spans; DELETE FROM telemetry_traces;') })()
      statisticsCache.clear()
    }
    else throw new Error('TELEMETRY_COMMAND_INVALID')
    channel.postMessage({ id, ok: true, data })
  } catch (cause) { channel.postMessage({ id, ok: false, reasonCode: 'TELEMETRY_UNAVAILABLE', detail: formatError(cause) }) }
})
