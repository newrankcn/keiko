import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core'
import type {
  ApprovalDecision,
  ApprovalStatus,
  ThinkingLevel,
  SessionRecordType,
  RunStatus,
  SessionMode,
  SessionStatus,
  AccessMode,
  AgentExecutionMode,
  ToolInvocationStatus,
  TaskGroupStatus,
  TodoItem,
  AutomationSessionMode,
  AutomationScheduleKind,
  AutomationScheduleConfig,
  AutomationStatus,
  AutomationStatusReason,
  AutomationTriggerSource,
  AutomationLogStatus,
} from '@keiko/protocol'

/** 实例级保险库记录；业务 ID 与名称各自唯一，密文与包装 DEK 绑定不可变 ID，明文秘密只短暂驻留内存。 */
export const vaultItems = sqliteTable('vault_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  itemId: text('item_id').notNull().unique(),
  name: text('name').notNull().unique(),
  description: text('description'),
  ciphertext: text('ciphertext').notNull(),
  wrappedDek: text('wrapped_dek').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

/** 内置 RBAC 用户；id 由系统自动生成（usr_ + 12 位小写字母数字），username 仅允许小写字母与数字且全局唯一，token_version 用于安全变更即时撤销旧 JWT。 */
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    nickname: text('nickname').notNull(),
    passwordHash: text('password_hash').notNull(),
    status: text('status').$type<import('@keiko/protocol/gateway').UserStatus>().notNull().default('active'),
    tokenVersion: integer('token_version').notNull().default(1),
    lastLoginAt: text('last_login_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (table) => [uniqueIndex('idx_users_username_unique').on(table.username)],
)

/** 内置 RBAC 角色；仅代码层固定识别 id='admin' 为全量管理员角色，不设特殊库表标志列。 */
export const roles = sqliteTable(
  'roles',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    permissions: text('permissions', { mode: 'json' })
      .$type<readonly import('@keiko/protocol/gateway').PermissionCode[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (table) => [uniqueIndex('idx_roles_name_unique').on(table.name)],
)

/** 用户与角色多对多关联表；删除用户级联清理绑定，删除仍在使用的角色由外键与业务层双重拒绝。 */
export const userRoles = sqliteTable(
  'user_roles',
  {
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    roleId: text('role_id').notNull().references(() => roles.id, { onDelete: 'restrict' }),
    assignedAt: text('assigned_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.roleId] }),
    index('idx_user_roles_role_id').on(table.roleId),
  ],
)

/** 项目资料与文件夹；更新只合并提交字段，并通过递增 version 支持乐观锁。 */
export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    directory: text('directory').notNull(),
    agentId: text('agent_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    additionalDirectories: text('additional_directories', { mode: 'json' }).$type<readonly string[]>().notNull().default(sql`'[]'`),
    version: integer('version').notNull().default(1),
  },
  (table) => [index('idx_projects_agent_id').on(table.agentId)],
)

/** 全局自动化规则表；推进调度游标 next_run_at 不递增乐观锁 version。 */
export const automations = sqliteTable(
  'automations',
  {
    id: text('id').primaryKey().notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    agentId: text('agent_id').notNull(),
    projectId: text('project_id'),
    sessionMode: text('session_mode').$type<AutomationSessionMode>().notNull().default('reuse'),
    scheduleKind: text('schedule_kind').$type<AutomationScheduleKind>().notNull(),
    scheduleConfig: text('schedule_config', { mode: 'json' }).$type<AutomationScheduleConfig>().notNull(),
    timeZone: text('time_zone').notNull(),
    status: text('status').$type<AutomationStatus>().notNull().default('paused'),
    statusReason: text('status_reason').$type<AutomationStatusReason>(),
    statusMessage: text('status_message'),
    sessionId: text('session_id'),
    nextRunAt: text('next_run_at'),
    createdBy: text('created_by').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    index('idx_automations_due').on(table.nextRunAt, table.id).where(sql`${table.status} = 'enabled' AND ${table.nextRunAt} IS NOT NULL`),
    index('idx_automations_creator_updated').on(table.createdBy, sql`${table.updatedAt} desc`, sql`${table.id} desc`),
    index('idx_automations_agent').on(table.agentId),
    index('idx_automations_project').on(table.projectId).where(sql`${table.projectId} IS NOT NULL`),
    index('idx_automations_session').on(table.sessionId).where(sql`${table.sessionId} IS NOT NULL`),
    check('chk_automations_session_mode', sql`${table.sessionMode} IN ('reuse', 'isolated')`),
    check('chk_automations_schedule_kind', sql`${table.scheduleKind} IN ('once', 'interval', 'cron')`),
    check('chk_automations_status', sql`${table.status} IN ('enabled', 'paused', 'completed', 'archived')`),
    check('chk_automations_version', sql`${table.version} > 0`),
  ],
)

/** 全局自动化独立执行与调度日志表；queued/running 部分唯一索引保证同一规则单执行位。 */
export const automationLogs = sqliteTable(
  'automation_logs',
  {
    id: text('id').primaryKey().notNull(),
    automationId: text('automation_id').notNull().references(() => automations.id, { onDelete: 'cascade' }),
    source: text('source').$type<AutomationTriggerSource>().notNull(),
    status: text('status').$type<AutomationLogStatus>().notNull(),
    scheduledAt: text('scheduled_at'),
    agentId: text('agent_id').notNull(),
    sessionId: text('session_id'),
    runId: text('run_id'),
    reasonCode: text('reason_code'),
    createdAt: text('created_at').notNull(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => [
    uniqueIndex('idx_automation_logs_active')
      .on(table.automationId)
      .where(sql`${table.status} IN ('queued', 'running')`),
    uniqueIndex('idx_automation_logs_schedule_unique')
      .on(table.automationId, table.scheduledAt)
      .where(sql`${table.source} = 'schedule' AND ${table.scheduledAt} IS NOT NULL AND ${table.status} NOT IN ('skipped', 'missed')`),
    index('idx_automation_logs_dispatch')
      .on(table.status, table.createdAt, table.id)
      .where(sql`${table.status} IN ('queued', 'running')`),
    index('idx_automation_logs_history')
      .on(table.automationId, sql`${table.createdAt} desc`, sql`${table.id} desc`),
    index('idx_automation_logs_session')
      .on(table.sessionId)
      .where(sql`${table.sessionId} IS NOT NULL`),
    check('chk_automation_logs_source', sql`${table.source} IN ('schedule', 'manual')`),
    check(
      'chk_automation_logs_status',
      sql`${table.status} IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'blocked', 'needs_review', 'skipped', 'missed')`,
    ),
    check('chk_automation_logs_scheduled_at', sql`(${table.source} = 'schedule') = (${table.scheduledAt} IS NOT NULL)`),
  ],
)

/** 会话实体由 ID 区分；同一逻辑路由最多保留一个 active 实体，version 用于并发乐观锁。 */
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  sessionKey: text('session_key').notNull(),
  agentId: text('agent_id').notNull(),
  createdAt: text('created_at').notNull(),
  status: text('status').$type<SessionStatus>().notNull().default('active'),
  executionMode: text('execution_mode').$type<AgentExecutionMode>().notNull().default('host'),
  permissionMode: text('permission_mode').$type<AccessMode>(),
  projectId: text('project_id'),
  workDirectory: text('work_directory'),
  modelId: text('model_id'),
  thinkingLevel: text('thinking_level').$type<ThinkingLevel>(),
  mode: text('mode').$type<SessionMode>().notNull().default('normal'),
  title: text('title'),
  version: integer('version').notNull().default(1),
}, (table) => [
  uniqueIndex('idx_sessions_session_key').on(table.sessionKey).where(sql`${table.status} = 'active'`),
  index('idx_sessions_project_id').on(table.projectId),
  index('idx_sessions_history_due').on(table.status, table.createdAt, table.id),
])

/** 未结束 Run 的状态集合，同时用于查询与 Session 部分唯一索引。 */
export const ACTIVE_RUN_STATUSES = [
  'pending',
  'running',
  'waiting_approval',
  'waiting_input',
  'interrupted',
  'cancelling',
] as const satisfies readonly RunStatus[]

/** Run 保存执行控制事实；最终结果由完成事件投影，不单独保存正文列。 */
export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: text('status').$type<RunStatus>().notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    errorReason: text('result_code'),
  },
  (table) => [
    uniqueIndex('idx_runs_active_session')
      .on(table.sessionId)
      .where(sql`${table.status} in ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling')`),
    // 会话对话分页与最新 Run 定位按创建时间与主键排序，避免随会话增长全表扫描排序。
    index('idx_runs_session_created').on(table.sessionId, table.createdAt, table.id),
  ],
)

/** 文件仅归属 Session；业务附件清单保存在输入与消息正文中。 */
export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  metadata: text('metadata', { mode: 'json' }).$type<import('@keiko/protocol').Attachment>().notNull(),
  storageKey: text('storage_key').notNull(),
  state: text('state').$type<'staging' | 'ready' | 'deleting'>().notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [
  index('idx_attachments_session').on(table.sessionId),
  index('idx_attachments_maintenance').on(table.createdAt, table.id),
  index('idx_attachments_pending').on(table.sessionId, table.createdAt, table.id).where(sql`state <> 'ready'`),
  index('idx_attachments_files').on(table.sessionId, table.state, table.createdAt, table.id)
    .where(sql`id GLOB 'fil_*' AND json_extract(metadata, '$.chatCopy') IS NULL`),
  index('idx_attachments_upload').on(table.sessionId, sql`json_extract(metadata, '$.idempotencyKeyHash')`),
  index('idx_attachments_image_digest').on(table.sessionId, sql`json_extract(metadata, '$.sha256')`,
    sql`json_extract(metadata, '$.mimeType')`, table.createdAt, table.id)
    .where(sql`state = 'ready' AND json_extract(metadata, '$.kind') = 'image'`),
])

/** 工具意图、固定身份与完成事实；参数和完整结果通过 run_events 的调用关联投影。 */
export const toolInvocations = sqliteTable(
  'tool_invocations',
  {
    id: text('id').primaryKey().notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** 原始 Assistant 声明事件；SQL CAST 保留 64 位 ID，迁移 SQL 须补充 DEFERRABLE INITIALLY DEFERRED。 */
    eventId: integer('event_id').notNull().references((): AnySQLiteColumn => runEvents.id, { onDelete: 'no action' }),
    toolCallId: text('tool_call_id').notNull(),
    /** 直接父调用的内部身份；存储写入边界在同一事务内核验 Run 与声明来源。 */
    parentInvocationId: text('parent_invocation_id').references((): AnySQLiteColumn => toolInvocations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').$type<ToolInvocationStatus>().notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
  },
  (table) => [
    unique('tool_invocations_run_call_unique').on(table.runId, table.toolCallId),
    index('idx_tool_invocations_event').on(table.eventId),
    index('idx_tool_invocations_parent').on(table.parentInvocationId, table.runId),
  ],
)

/** 渠道和本地主会话按稳定 SessionKey 定位当前 Session；删除当前实体后保留空指针路由。 */
export const channelSessionRoutes = sqliteTable(
  'session_routes',
  {
    sessionKey: text('session_key').notNull().primaryKey(),
    currentSessionId: text('current_session_id')
      .references(() => sessions.id, { onDelete: 'set null' }),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_session_routes_current').on(table.currentSessionId),
  ],
)

/** Web 提问与答复事实；依赖 Run 级联删除，不登记全局实体身份。 */
export const runQuestions = sqliteTable('run_questions', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  toolCallId: text('tool_call_id').notNull(),
  questions: text('questions', { mode: 'json' }).$type<readonly import('@keiko/protocol').QuestionItem[]>().notNull(),
  status: text('status').$type<import('@keiko/protocol').RunQuestion['status']>().notNull(),
  answers: text('answers', { mode: 'json' }).$type<readonly import('@keiko/protocol').QuestionAnswer[]>(),
  createdAt: text('created_at').notNull(),
  resolvedAt: text('resolved_at'),
}, (table) => [
  unique('run_questions_call_unique').on(table.runId, table.toolCallId),
  uniqueIndex('idx_run_questions_pending').on(table.runId).where(sql`${table.status} = 'pending'`),
])

/** 会话级持久化任务组；单 active 条件唯一索引硬保证每会话至多一组处于活跃态，标题创建后固定。 */
export const sessionTaskGroups = sqliteTable('session_task_groups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  groupId: text('group_id').notNull(),
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  status: text('status').$type<TaskGroupStatus>().notNull(),
  todos: text('todos', { mode: 'json' }).$type<readonly TodoItem[]>().notNull(),
  lastRunId: text('last_run_id').references(() => runs.id, { onDelete: 'set null' }),
  revision: integer('revision').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  uniqueIndex('idx_session_task_groups_identity').on(table.sessionId, table.groupId),
  uniqueIndex('idx_session_task_groups_active').on(table.sessionId).where(sql`${table.status} = 'active'`),
  index('idx_session_task_groups_recent').on(table.sessionId, table.updatedAt, table.groupId),
  check('chk_session_task_groups_status', sql`${table.status} IN ('active', 'paused', 'completed', 'cancelled')`),
  check('chk_session_task_groups_revision', sql`${table.revision} > 0`),
  check('chk_session_task_groups_todos', sql`json_valid(${table.todos}) AND json_type(${table.todos}) = 'array' AND json_array_length(${table.todos}) > 0`),
])

/** 单次工具调用的审批事实；Run、工具名称和版本通过调用记录投影。 */
export const runApprovals = sqliteTable(
  'run_approvals',
  {
    id: text('id').primaryKey().notNull(),
    toolInvocationId: text('tool_invocation_id')
      .notNull()
      .references(() => toolInvocations.id, { onDelete: 'cascade' }),
    argumentsSummary: text('arguments_summary').notNull(),
    status: text('status').$type<ApprovalStatus>().notNull(),
    decision: text('decision').$type<ApprovalDecision>(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    resolvedAt: text('resolved_at'),
    action: text('action').$type<NonNullable<import('@keiko/protocol').AuthorizationRequest['action']>>(),
    mode: text('mode').$type<NonNullable<import('@keiko/protocol').AuthorizationRequest['mode']>>(),
    targets: text('targets', { mode: 'json' }).$type<readonly string[]>(),
  },
  (table) => [unique('run_approvals_tool_invocation_unique').on(table.toolInvocationId)],
)

/** Drizzle 管理的 Run 事件表定义。 */
export const runEvents = sqliteTable(
  'run_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    /** Kit 不表达延迟约束；重建本表时须在迁移 SQL 中保留 DEFERRABLE INITIALLY DEFERRED。 */
    runId: text('run_id')
      .references(() => runs.id, { onDelete: 'no action' }),
    /** 专属工具事件/结果正文与调用事实的原生关联；共享多调用 assistant Entry 保持 null。 */
    toolInvocationId: text('tool_invocation_id')
      .references(() => toolInvocations.id, { onDelete: 'no action' }),
    seq: integer('seq'),
    type: text('type').$type<SessionRecordType>().notNull(),
    /** 与完整正文同事务生成的查询投影，不允许调用方独立修改。 */
    dataId: text('data_id'),
    entryId: text('entry_id'),
    parentEntryId: text('parent_entry_id'),
    timestamp: text('timestamp').notNull(),
    data: text('data', { mode: 'json' }).$type<unknown>().notNull(),
  },
  (table) => [
    uniqueIndex('idx_run_events_run_seq').on(table.sessionId, table.runId, table.seq),
    index('idx_run_events_session_id').on(table.sessionId, table.id),
    index('idx_run_events_run_type_record').on(table.sessionId, table.runId, table.type, table.id),
    index('idx_run_events_pi_entry_id').on(table.sessionId, table.entryId),
    index('idx_run_events_pi_parent').on(table.sessionId, table.parentEntryId, table.id),
    index('idx_run_events_session_type_record').on(table.sessionId, table.type, table.id),
    index('idx_run_events_data_record').on(table.sessionId, table.type, table.dataId, table.id),
    index('idx_run_events_tool_invocation').on(table.toolInvocationId, table.sessionId, table.id),
    // 统一队列按会话补扫，只索引待处理的输入，避免扫描历史模型事件。
    index('idx_run_events_pending_inputs').on(table.sessionId, table.id)
      .where(sql`${table.type} IN ('session.input.queued', 'session.input.dispatching')`),
    // 执行上下文读取与最新 Pi Entry 定位仅扫描原生记录，跳过高频流式 delta 行。
    index('idx_run_events_pi_entries').on(table.sessionId, table.id)
      .where(sql`${table.entryId} IS NOT NULL`),
  ],
)
