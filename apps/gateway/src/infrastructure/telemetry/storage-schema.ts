import { foreignKey, index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
export { TELEMETRY_FORMAT_VERSION } from './format.js'

/** 观测格式与首次建库时间；singleton=1 的单例约束由迁移入口校验。 */
export const telemetryMetadata = sqliteTable('telemetry_metadata', {
  singleton: integer('singleton').primaryKey(),
  formatVersion: integer('format_version').notNull(),
  createdAt: integer('created_at').notNull(),
})

/** Span 原始快照及保留期索引；不引用业务库。 */
export const telemetrySpans = sqliteTable('telemetry_spans', {
  traceId: text('trace_id').notNull(),
  spanId: text('span_id').notNull(),
  startTimeMs: real('start_time_ms').notNull(),
  endTimeMs: real('end_time_ms').notNull(),
  receivedAt: integer('received_at').notNull(),
  name: text('name').notNull(),
  statusCode: text('status_code').notNull(),
  snapshotJson: text('snapshot_json').notNull(),
}, (table) => [
  primaryKey({ columns: [table.traceId, table.spanId] }),
  index('idx_telemetry_trace_start').on(table.traceId, table.startTimeMs, table.spanId),
  index('idx_telemetry_received').on(table.receivedAt, table.traceId, table.spanId),
])

/** Trace 派生摘要，可由同库 Span 重建。 */
export const telemetryTraces = sqliteTable('telemetry_traces', {
  traceId: text('trace_id').primaryKey(),
  rootSpanId: text('root_span_id'),
  startTimeMs: real('start_time_ms').notNull(),
  endTimeMs: real('end_time_ms').notNull(),
  lastReceivedAt: integer('last_received_at').notNull(),
  spanCount: integer('span_count').notNull(),
  errorCount: integer('error_count').notNull(),
})

/** Span 与业务实体的查询投影，随所属 Span 级联清理。 */
export const telemetrySpanEntities = sqliteTable('telemetry_span_entities', {
  traceId: text('trace_id').notNull(),
  spanId: text('span_id').notNull(),
  entityType: text('entity_type').notNull(),
  entityScope: text('entity_scope').notNull(),
  entityId: text('entity_id').notNull(),
}, (table) => [
  primaryKey({ columns: [table.traceId, table.spanId, table.entityType, table.entityScope, table.entityId] }),
  foreignKey({ columns: [table.traceId, table.spanId], foreignColumns: [telemetrySpans.traceId, telemetrySpans.spanId] }).onDelete('cascade'),
  index('idx_telemetry_span_entities').on(table.entityType, table.entityId, table.entityScope, table.traceId, table.spanId),
])
