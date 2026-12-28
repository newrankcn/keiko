import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import type {
  ChannelAccount,
  ChannelInboxMessageKind,
  ChannelOutboxStatus,
  PeerKind,
} from '@keiko/protocol'
import {
  runApprovals,
  runQuestions,
  sessionTaskGroups,
  channelSessionRoutes,
  attachments,
  projects,
  automations,
  automationLogs,
  vaultItems,
  users,
  roles,
  userRoles,
  runEvents,
  runs,
  sessions,
  toolInvocations,
} from './schema.js'

/** 全局库中的渠道账号注册表；账号 ID 不可变，Secret 仍由独立凭据存储维护。 */
export const channelAccounts = sqliteTable('channel_accounts', {
  channelType: text('channel_type').notNull(),
  accountId: text('account_id').notNull(),
  status: text('status').$type<ChannelAccount['status']>().notNull(),
  createdAt: text('created_at').notNull(),
  retiredAt: text('retired_at'),
}, (table) => [
  primaryKey({ columns: [table.channelType, table.accountId] }),
  check('chk_channel_accounts_status', sql`${table.status} IN ('active', 'disabled', 'retired')`),
  check('chk_channel_accounts_retired_at', sql`(${table.status} = 'retired') = (${table.retiredAt} IS NOT NULL)`),
])

/** 分别记住两张消息表的分配水位，清理历史后也不会复用已发放的 seq。 */
export const channelMessageSequences = sqliteTable('channel_message_sequences', {
  name: text('name').primaryKey().notNull(),
  lastSeq: integer('last_seq').notNull(),
}, (table) => [
  check('chk_channel_message_sequences_name', sql`${table.name} IN ('inbox', 'outbox')`),
  check('chk_channel_message_sequences_value', sql`${table.lastSeq} >= 0`),
])

/** 新收件表：一行代表首次接受的平台消息，Session 队列状态由 run_events 持久化。 */
export const channelInboxMessages = sqliteTable('channel_inbox_messages', {
  id: text('id').primaryKey().notNull(),
  seq: integer('seq').notNull().unique(),
  channelType: text('channel_type').notNull(),
  accountId: text('account_id').notNull(),
  messageId: text('message_id').notNull(),
  messageKind: text('message_kind').$type<ChannelInboxMessageKind>().notNull(),
  peerKind: text('peer_kind').$type<PeerKind>().notNull(),
  peerId: text('peer_id').notNull(),
  senderId: text('sender_id'),
  sessionId: text('session_id'),
  eventId: integer('event_id'),
  resultCode: text('result_code'),
  receivedAt: text('received_at').notNull(),
}, (table) => [
  uniqueIndex('idx_channel_inbox_messages_identity').on(table.channelType, table.accountId, table.messageId),
  index('idx_channel_inbox_messages_event').on(table.eventId, table.seq).where(sql`${table.eventId} IS NOT NULL`),
  index('idx_channel_inbox_messages_session').on(table.sessionId, table.seq).where(sql`${table.sessionId} IS NOT NULL`),
  index('idx_channel_inbox_messages_retention').on(table.receivedAt, table.seq),
  check('chk_channel_inbox_messages_kind', sql`${table.messageKind} IN ('text', 'session_reset', 'run_stop')`),
  check('chk_channel_inbox_messages_event_session', sql`${table.eventId} IS NULL OR ${table.sessionId} IS NOT NULL`),
  check('chk_channel_inbox_messages_event_result', sql`${table.eventId} IS NOT NULL OR ${table.resultCode} IS NOT NULL`),
])

/** 新发件表：逻辑幂等键独立于行 ID 与顺序号，发送结果按版本和尝试 ID 回写。 */
export const channelOutboxMessages = sqliteTable('channel_outbox_messages', {
  id: text('id').primaryKey().notNull(),
  seq: integer('seq').notNull().unique(),
  deliveryKey: text('delivery_key').notNull().unique(),
  inboxId: text('inbox_id').notNull().references(() => channelInboxMessages.id, { onDelete: 'restrict' }),
  contentKind: text('content_kind').notNull(),
  contentRef: text('content_ref'),
  contentCode: text('content_code'),
  contentVersion: integer('content_version').notNull().default(1),
  status: text('status').$type<ChannelOutboxStatus>().notNull(),
  attemptId: text('attempt_id'),
  attemptStartedAt: text('attempt_started_at'),
  platformReceipt: text('platform_receipt'),
  resultCode: text('result_code'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  index('idx_channel_outbox_messages_pending').on(table.seq).where(sql`${table.status} = 'pending'`),
  index('idx_channel_outbox_messages_sending').on(table.seq).where(sql`${table.status} = 'sending'`),
  index('idx_channel_outbox_messages_source').on(table.inboxId, table.seq),
  index('idx_channel_outbox_messages_retention').on(table.updatedAt, table.seq),
  check('chk_channel_outbox_messages_status', sql`${table.status} IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled')`),
  check('chk_channel_outbox_messages_content', sql`${table.contentRef} IS NOT NULL OR ${table.contentCode} IS NOT NULL`),
  check('chk_channel_outbox_messages_version', sql`${table.contentVersion} >= 1`),
  check('chk_channel_outbox_messages_attempt', sql`(${table.attemptId} IS NULL) = (${table.attemptStartedAt} IS NULL)`),
  check('chk_channel_outbox_messages_pending_attempt', sql`${table.status} <> 'pending' OR ${table.attemptId} IS NULL`),
  check('chk_channel_outbox_messages_sending_attempt', sql`${table.status} <> 'sending' OR ${table.attemptId} IS NOT NULL`),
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
  automations,
  automationLogs,
  vaultItems,
  users,
  roles,
  userRoles,
  channelAccounts,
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
  channelInboxMessages,
  channelOutboxMessages,
  channelMessageSequences,
}
