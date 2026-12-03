import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import type {
  ChannelDeliveryStatus,
  ChannelIngestStatus,
  PeerKind,
} from '@keiko/protocol'
import {
  runApprovals,
  runQuestions,
  sessionTaskGroups,
  channelSessionRoutes,
  attachments,
  projects,
  vaultItems,
  users,
  roles,
  userRoles,
  runEvents,
  runs,
  sessions,
  toolInvocations,
} from './schema.js'

/** 收发消息共表，输入固定引用同库事件，输出经父输入解析原 Session/Run。 */
export const agentChannelMessages = sqliteTable('channel_messages', {
  seq: integer('seq').primaryKey(),
  id: text('id').notNull().unique(),
  direction: integer('direction').$type<0 | 1>().notNull(),
  kind: text('kind').$type<'text' | 'command' | 'status' | 'approval'>().notNull(),
  replyToId: text('reply_to_id').references((): import('drizzle-orm/sqlite-core').AnySQLiteColumn => agentChannelMessages.id, { onDelete: 'cascade' }),
  channelType: text('channel_type').notNull(),
  accountId: text('account_id').notNull(),
  messageId: text('message_id').notNull(),
  peerKind: text('peer_kind').$type<PeerKind>().notNull(),
  peerId: text('peer_id').notNull(),
  senderId: text('sender_id'),
  sessionId: text('session_id'),
  eventId: text('event_id'),
  status: text('status').$type<ChannelIngestStatus | ChannelDeliveryStatus>().notNull(),
  resultCode: text('result_code'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  uniqueIndex('idx_channel_messages_identity').on(table.channelType, table.accountId, table.direction, table.messageId),
  index('idx_channel_messages_queue').on(table.direction, table.sessionId, table.status, table.seq),
  index('idx_channel_messages_replies').on(table.replyToId, table.seq),
  index('idx_channel_messages_delivery').on(table.direction, table.status, table.seq),
  index('idx_channel_messages_account').on(table.channelType,table.accountId,table.direction,table.status,table.seq),
  index('idx_channel_messages_session').on(table.sessionId,table.seq),
  index('idx_channel_messages_terminal').on(table.direction,table.updatedAt,table.seq),
])

/** 共享 Job 只存整体状态及不可变参数，具体结果结构由业务代码负责。 */
export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey().notNull(),
  type: text('type').notNull(),
  status: text('status').$type<import('@keiko/protocol').JobStatus>().notNull().default('queued'),
  args: text('args', { mode: 'json' }).$type<import('@keiko/protocol').JobJson>().notNull().default(sql`'{}'`),
  result: text('result', { mode: 'json' }).$type<import('@keiko/protocol').JobJson>(),
  executeAt: text('execute_at').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  index('idx_jobs_schedule').on(table.status, table.executeAt, table.createdAt, table.id),
  index('idx_jobs_type_created').on(table.type, sql`${table.createdAt} desc`, sql`${table.id} desc`),
  index('idx_jobs_created').on(sql`${table.createdAt} desc`, sql`${table.id} desc`),
])

/** 扩展安装版本与控制事实；运行实例状态不进入此表。 */
export const extensions = sqliteTable('extensions', {
  extensionId: text('extension_id').primaryKey(),
  record: text('record').notNull(),
  version: text('version'),
})

/** 全局业务库 使用的 Drizzle 映射。 */
export const globalDatabaseSchema = {
  projects,
  vaultItems,
  users,
  roles,
  userRoles,
  jobs,
  extensions,
}

/** Agent 事实库 使用的 Drizzle 映射；不含全局账号外键。 */
export const agentDatabaseSchema = {
  sessions,
  runs,
  attachments,
  toolInvocations,
  runApprovals,
  runQuestions,
  sessionTaskGroups,
  runEvents,
  channelSessionRoutes,
  agentChannelMessages,
}
