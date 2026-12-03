# 数据库 DDL 与版本迁移

Drizzle Schema 负责生成结构变更，提交并审查后的 SQL 迁移是运行时建库、升级与结构校验的依据。生成器无法表达的延迟外键须保留在 SQL 中。

Extension v5 使用既有的 `extensions` 表和 Agent 库中的工具审计记录。支持沿用已符合 Drizzle 基线的数据库和数据目录。首次统一扩展命名时，开发期基线将 `plugins` 表改为 `extensions`，该次变更按全新安装处理。

## 1. 布局与升级边界

| 数据库 | 默认位置 | 业务表 | 显式索引 |
| --- | --- | ---: | ---: |
| 全局业务库 | `<dataRoot>/data/keiko.sqlite`，可由 `DB_PATH` 覆盖 | 7 | 9 |
| Agent 事实库 | `<dataRoot>/agents/<agentId>/agent.sqlite`，每个 Agent 独立一份 | 10 | 32 |
| 独立观测库 | `<dataRoot>/data/telemetry.sqlite` | 4 | 3 |

每个库另有一张 `__drizzle_migrations` 表，保存连续迁移序号、SQL SHA-256 与 Kit journal 时间。`PRAGMA user_version` 等于该库已应用迁移的数量，首个 `0000_baseline.sql` 应用后为 1；各角色随后独立演进。观测正文的 `telemetry_metadata.format_version` 仍为 0，与 SQL 结构版本分开管理。

首次启用 Kit 的基线用于全新安装。缺少迁移记录时，业务库拒绝打开或观测库降级，保留原文件。已经建立基线的数据库通过追加迁移升级，保留已发布的 SQL、snapshot 和 journal。

源码已接入迁移，尚未构建、启动或执行数据库验证。初始化与升级由 Keiko 在实例锁保护下协调，使用 Drizzle 的 `readMigrationFiles` 读取标准 SQL 和 journal；执行前核对完整迁移前缀、摘要、结构版本及对应源结构，拒绝缺失、被改写或比当前程序更新的迁移记录。所有待应用 SQL、迁移记录、版本更新及目标结构、完整性和外键校验在同一即时事务内提交，任一步失败均回滚。

SQLite 重建被引用表时，迁移入口在事务外临时关闭外键，避免 `DROP TABLE` 触发级联删除；提交前运行 `foreign_key_check`，退出时恢复外键。迁移 SQL 不得包含独立事务控制、`VACUUM` 或其他要求脱离事务的操作。当前不自动创建外部备份；超出事务回滚边界的维护另行设计并授权。

结构校验按角色在临时内存库重放已发布迁移，并缓存各版本的结构；此库不保存或读取用户业务数据。业务库失败时拒绝打开，观测库失败时保留原文件并降级。新安装与升级共用同一迁移链，业务运行数据仍全部使用磁盘库。

SQLite 保留主键、NOT NULL、默认值、唯一约束和库内外键，不使用触发器或 SQL `CHECK`。JSON、枚举、业务引用及状态转换由应用存储层校验，详见[架构规格](./architecture/agent-service.md#8-会话-sqlite-持久化)。

工具参数统一校验不修改表、索引、迁移或记录格式：原始 Pi Assistant Entry 保留模型输入；新工具调用的参数正文在首次登记前由 Pi 预处理及同版 `pi-schema` 转换、校验确定，转换后与原生正文不同的值沿用现有 `keiko.tool-call.v1` 正文保存。调用登记、审批和实际执行引用同一份有效参数，后续更新仍只更新允许变化的状态及时间。恢复核对原始输入或当前准备值以确认来源，始终使用已登记参数，不回写存量正文、不改变旧审批身份；当前 Schema 不接受旧值时形成工具失败，已完成调用不重复执行，未知副作用不重放。此项只完成源码静态核对，未操作实际数据库或运行验收。

## 2. 当前表与索引

以下列出三个角色的已提交迁移累计形成的当前目标结构，不列出 SQLite 内部对象。Drizzle 将部分唯一约束生成具名唯一索引，因此 Agent 的显式索引数量由原来的 25 变为 29，唯一性语义保持不变。

### 2.1 全局业务库

#### `projects`

```sql
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`directory` text NOT NULL,
	`agent_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`additional_directories` text DEFAULT '[]' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL
);

CREATE INDEX `idx_projects_agent_id` ON `projects` (`agent_id`);
```

`version` 为单调递增乐观锁计数，对外以不透明字符串 `revision` 暴露（HTTP 写/删通过 `If-Match` 校验，冲突返回 `409 RESOURCE_VERSION_CONFLICT`）。`0003_lush_tony_stark.sql` 为 `projects` 追加 `version integer DEFAULT 1 NOT NULL`；`0004_fixed_session_delete_jobs.sql` 将未终结 `session.delete` 任务中的旧变长 `sessionKey` 升级为固定 6 段格式（或将已清理的旧会话任务收口为 `cancelled`），全局库应用当前迁移链后的 `user_version` 为 5。

#### `extensions`

`record` 保存扩展安装摘要、清单、授权及受管业务写入的未确认调用标识。普通命令和 RPC 的在途引用在内存中维护。`installed[].package.keiko.activationEvents` 为可选的清单字段，随安装保存。读取缺省字段的历史记录时按启动激活处理。卸载完成后保留空安装记录，供同名重装继续使用原私有数据与密钥。未确认的受管业务写入标识随记录保留。历史 `./web` 入口和静态 `views` 声明可在读取记录时校验，命令和 RPC 按现行清单字段校验。扩展分域设置保存在 `keiko.json`（历史残留的 `uiComposition` 读取时兼容忽略）。Host 模型工具继续使用 `tool_invocations` 与内部 `tool.execution_context.*` 记录归属和授权。[Extension 配置](./configuration.md#extension-配置)

```sql
CREATE TABLE `extensions` (
	`extension_id` text PRIMARY KEY NOT NULL,
	`record` text NOT NULL,
	`version` text
);
```

#### `jobs`

```sql
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`args` text DEFAULT '{}' NOT NULL,
	`result` text,
	`execute_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);

CREATE INDEX `idx_jobs_schedule` ON `jobs` (`status`,`execute_at`,`created_at`,`id`);

CREATE INDEX `idx_jobs_type_created` ON `jobs` (`type`,"created_at" desc,"id" desc);

CREATE INDEX `idx_jobs_created` ON `jobs` ("created_at" desc,"id" desc);
```

#### `vault_items`

```sql
CREATE TABLE `vault_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`ciphertext` text NOT NULL,
	`wrapped_dek` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);

CREATE UNIQUE INDEX `vault_items_item_id_unique` ON `vault_items` (`item_id`);

CREATE UNIQUE INDEX `vault_items_name_unique` ON `vault_items` (`name`);
```

`item_id` 与 `name` 在实例内分别唯一，名称按 SQLite 默认比较规则区分大小写；创建和更新沿用应用层去除名称首尾空白的规则。重名创建或重命名返回 `VAULT_NAME_CONFLICT`，更新记录自身的名称保持不变时允许提交。

Vault 建表迁移 `0001_naive_tattoo.sql` 只建立 `item_id` 唯一索引；`0002_short_mercury.sql` 追加 `name` 唯一索引。

#### `users` / `roles` / `user_roles`

迁移 `0005_mysterious_nuke.sql` 在全局业务库新增内置 RBAC 的 3 张表（`user_version` 升至 6），不触碰既有业务表或 Agent 事实库：

```sql
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`nickname` text NOT NULL,
	`password_hash` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`token_version` integer DEFAULT 1 NOT NULL,
	`last_login_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL
);

CREATE UNIQUE INDEX `idx_users_username_unique` ON `users` (`username`);

CREATE TABLE `roles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`permissions` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL
);

CREATE UNIQUE INDEX `idx_roles_name_unique` ON `roles` (`name`);

CREATE TABLE `user_roles` (
	`user_id` text NOT NULL,
	`role_id` text NOT NULL,
	`assigned_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `role_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE restrict
);

CREATE INDEX `idx_user_roles_role_id` ON `user_roles` (`role_id`);
```

`users.id` 与 `users.username` 仅允许小写 ASCII 标识且应用层跨列查重；`users.token_version` 在改密、重置密码、禁用账号与强制下线时递增，用于使旧 HS256 JWT 立即失效；`roles` 表不设特殊标志列，应用层固定按 `id = 'admin'` 识别内置管理员全量角色并保护最后一位活跃管理员。

### 2.2 Agent 事实库

#### `sessions`

```sql
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`session_key` text NOT NULL,
	`agent_id` text NOT NULL,
	`created_at` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`permission_mode` text,
	`project_id` text,
	`work_directory` text,
	`model_id` text,
	`thinking_level` text,
	`mode` text DEFAULT 'normal' NOT NULL,
	`title` text,
	`version` integer DEFAULT 1 NOT NULL
);

CREATE UNIQUE INDEX `idx_sessions_session_key` ON `sessions` (`session_key`) WHERE "sessions"."status" = 'active';

CREATE INDEX `idx_sessions_project_id` ON `sessions` (`project_id`);

CREATE INDEX `idx_sessions_history_due` ON `sessions` (`status`,`created_at`,`id`);
```

`version` 为单调递增乐观锁计数，对外以不透明字符串 `revision` 暴露（HTTP 写/删通过 `If-Match` 校验，后台自动标题命中替换时同步递增 `version`）。`0001_flimsy_sumo.sql` 为 `sessions` 追加 `version integer DEFAULT 1 NOT NULL`；`0002_fixed_session_keys.sql` 将存量 `sessions` 与 `session_routes` 中的旧变长 `session_key` 原地升级为固定 6 段格式 `agent:<agentId>:<channel>:<account>:<kind>:<targetId>`（纯本地旧主会话转为普通本地会话保留历史，纯渠道旧主会话转为 `shared:shared:direct:shared`），Agent 库应用当前迁移链后的 `user_version` 为 3。

#### `runs`

```sql
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`result_code` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `idx_runs_active_session` ON `runs` (`session_id`) WHERE "runs"."status" in ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling');
```

#### `tool_invocations`

```sql
CREATE TABLE `tool_invocations` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`event_id` integer NOT NULL,
	`tool_call_id` text NOT NULL,
	`parent_invocation_id` text,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `run_events`(`id`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED,
	FOREIGN KEY (`parent_invocation_id`) REFERENCES `tool_invocations`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `idx_tool_invocations_event` ON `tool_invocations` (`event_id`);

CREATE INDEX `idx_tool_invocations_parent` ON `tool_invocations` (`parent_invocation_id`,`run_id`);

CREATE UNIQUE INDEX `tool_invocations_run_call_unique` ON `tool_invocations` (`run_id`,`tool_call_id`);
```

#### `run_events`

```sql
CREATE TABLE `run_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text,
	`run_id` text,
	`tool_invocation_id` text,
	`seq` integer,
	`type` text NOT NULL,
	`data_id` text,
	`entry_id` text,
	`parent_entry_id` text,
	`timestamp` text NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED,
	FOREIGN KEY (`tool_invocation_id`) REFERENCES `tool_invocations`(`id`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED
);

CREATE UNIQUE INDEX `idx_run_events_run_seq` ON `run_events` (`session_id`,`run_id`,`seq`);

CREATE INDEX `idx_run_events_session_id` ON `run_events` (`session_id`,`id`);

CREATE INDEX `idx_run_events_run_type_record` ON `run_events` (`session_id`,`run_id`,`type`,`id`);

CREATE INDEX `idx_run_events_pi_entry_id` ON `run_events` (`session_id`,`entry_id`);

CREATE INDEX `idx_run_events_pi_parent` ON `run_events` (`session_id`,`parent_entry_id`,`id`);

CREATE INDEX `idx_run_events_session_type_record` ON `run_events` (`session_id`,`type`,`id`);

CREATE INDEX `idx_run_events_data_record` ON `run_events` (`session_id`,`type`,`data_id`,`id`);

CREATE INDEX `idx_run_events_tool_invocation` ON `run_events` (`tool_invocation_id`,`session_id`,`id`);
```

#### `session_routes`

```sql
CREATE TABLE `session_routes` (
	`session_key` text PRIMARY KEY NOT NULL,
	`current_session_id` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`current_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `idx_session_routes_current` ON `session_routes` (`current_session_id`);
```

#### `run_questions`

```sql
CREATE TABLE `run_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`tool_call_id` text NOT NULL,
	`questions` text NOT NULL,
	`status` text NOT NULL,
	`answers` text,
	`created_at` text NOT NULL,
	`resolved_at` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `idx_run_questions_pending` ON `run_questions` (`run_id`) WHERE "run_questions"."status" = 'pending';

CREATE UNIQUE INDEX `run_questions_call_unique` ON `run_questions` (`run_id`,`tool_call_id`);
```

#### `session_task_groups`

迁移 `0003_session_task_groups.sql` 在 Agent 事实库新增 `session_task_groups` 表，用于跨消息与跨 Run 持久化会话任务组投影（不修改或回填历史聊天数据）。单会话至多一个 `active` 组由条件唯一索引硬保证；内部状态变更同步追加 `run_events.type = 'session.task_group.state'`（`seq = NULL`），用于 `edit` 重开精准回滚与分页游标水位校验。

```sql
CREATE TABLE `session_task_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`group_id` text NOT NULL,
	`session_id` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`todos` text NOT NULL,
	`last_run_id` text,
	`revision` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`last_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "chk_session_task_groups_status" CHECK("session_task_groups"."status" IN ('active', 'paused', 'completed', 'cancelled')),
	CONSTRAINT "chk_session_task_groups_revision" CHECK("session_task_groups"."revision" > 0),
	CONSTRAINT "chk_session_task_groups_todos" CHECK(json_valid("session_task_groups"."todos") AND json_type("session_task_groups"."todos") = 'array' AND json_array_length("session_task_groups"."todos") > 0)
);

CREATE UNIQUE INDEX `idx_session_task_groups_identity` ON `session_task_groups` (`session_id`,`group_id`);

CREATE UNIQUE INDEX `idx_session_task_groups_active` ON `session_task_groups` (`session_id`) WHERE "session_task_groups"."status" = 'active';

CREATE INDEX `idx_session_task_groups_recent` ON `session_task_groups` (`session_id`,`updated_at`,`group_id`);
```

#### `run_approvals`

```sql
CREATE TABLE `run_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`tool_invocation_id` text NOT NULL,
	`arguments_summary` text NOT NULL,
	`status` text NOT NULL,
	`decision` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`resolved_at` text,
	`action` text,
	`mode` text,
	`targets` text,
	FOREIGN KEY (`tool_invocation_id`) REFERENCES `tool_invocations`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `run_approvals_tool_invocation_unique` ON `run_approvals` (`tool_invocation_id`);
```

#### `attachments`

```sql
CREATE TABLE `attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`metadata` text NOT NULL,
	`storage_key` text NOT NULL,
	`state` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `idx_attachments_session` ON `attachments` (`session_id`);

CREATE INDEX `idx_attachments_maintenance` ON `attachments` (`created_at`,`id`);
```

#### `channel_messages`

```sql
CREATE TABLE `channel_messages` (
	`seq` integer PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`direction` integer NOT NULL,
	`kind` text NOT NULL,
	`reply_to_id` text,
	`channel_type` text NOT NULL,
	`account_id` text NOT NULL,
	`message_id` text NOT NULL,
	`peer_kind` text NOT NULL,
	`peer_id` text NOT NULL,
	`sender_id` text,
	`session_id` text,
	`event_id` text,
	`status` text NOT NULL,
	`result_code` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`reply_to_id`) REFERENCES `channel_messages`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `channel_messages_id_unique` ON `channel_messages` (`id`);

CREATE UNIQUE INDEX `idx_channel_messages_identity` ON `channel_messages` (`channel_type`,`account_id`,`direction`,`message_id`);

CREATE INDEX `idx_channel_messages_queue` ON `channel_messages` (`direction`,`session_id`,`status`,`seq`);

CREATE INDEX `idx_channel_messages_replies` ON `channel_messages` (`reply_to_id`,`seq`);

CREATE INDEX `idx_channel_messages_delivery` ON `channel_messages` (`direction`,`status`,`seq`);

CREATE INDEX `idx_channel_messages_account` ON `channel_messages` (`channel_type`,`account_id`,`direction`,`status`,`seq`);

CREATE INDEX `idx_channel_messages_session` ON `channel_messages` (`session_id`,`seq`);

CREATE INDEX `idx_channel_messages_terminal` ON `channel_messages` (`direction`,`updated_at`,`seq`);
```

### 2.3 独立观测库

#### `telemetry_metadata`

```sql
CREATE TABLE `telemetry_metadata` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`format_version` integer NOT NULL,
	`created_at` integer NOT NULL
);
```

#### `telemetry_spans`

```sql
CREATE TABLE `telemetry_spans` (
	`trace_id` text NOT NULL,
	`span_id` text NOT NULL,
	`start_time_ms` real NOT NULL,
	`end_time_ms` real NOT NULL,
	`received_at` integer NOT NULL,
	`name` text NOT NULL,
	`status_code` text NOT NULL,
	`snapshot_json` text NOT NULL,
	PRIMARY KEY(`trace_id`, `span_id`)
);

CREATE INDEX `idx_telemetry_trace_start` ON `telemetry_spans` (`trace_id`,`start_time_ms`,`span_id`);

CREATE INDEX `idx_telemetry_received` ON `telemetry_spans` (`received_at`,`trace_id`,`span_id`);
```

#### `telemetry_traces`

```sql
CREATE TABLE `telemetry_traces` (
	`trace_id` text PRIMARY KEY NOT NULL,
	`root_span_id` text,
	`start_time_ms` real NOT NULL,
	`end_time_ms` real NOT NULL,
	`last_received_at` integer NOT NULL,
	`span_count` integer NOT NULL,
	`error_count` integer NOT NULL
);
```

#### `telemetry_span_entities`

```sql
CREATE TABLE `telemetry_span_entities` (
	`trace_id` text NOT NULL,
	`span_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_scope` text NOT NULL,
	`entity_id` text NOT NULL,
	PRIMARY KEY(`trace_id`, `span_id`, `entity_type`, `entity_scope`, `entity_id`),
	FOREIGN KEY (`trace_id`,`span_id`) REFERENCES `telemetry_spans`(`trace_id`,`span_id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `idx_telemetry_span_entities` ON `telemetry_span_entities` (`entity_type`,`entity_id`,`entity_scope`,`trace_id`,`span_id`);
```

### 2.4 迁移记录

每个角色由 Keiko 的迁移入口创建相同的记录表，不作为业务 Schema 交给 Kit 生成：

```sql
CREATE TABLE __drizzle_migrations (
  id INTEGER PRIMARY KEY NOT NULL,
  hash TEXT NOT NULL,
  created_at NUMERIC NOT NULL
);
```

观测库基线另插入 `singleton=1`、`format_version=0` 和首次建库时间。格式与单例身份在迁移提交前核验，已有观测库升级不会重置这条记录。

## 3. 生成与维护

| 目的 | 命令 |
| --- | --- |
| 生成全局库迁移 | `pnpm --filter keiko db:generate:global` |
| 生成 Agent 库迁移 | `pnpm --filter keiko db:generate:agent` |
| 生成观测库迁移 | `pnpm --filter keiko db:generate:telemetry` |

三个配置均不提供数据库凭据；这些命令只生成仓库中的 SQL、snapshot 与 journal，不连接用户数据库。运行时由 Gateway 对各库执行迁移，不使用 `drizzle-kit push` 或绕过宿主校验直接 `migrate` 用户库。SQL、snapshot 与 journal 必须一同提交，发布后保留完整历史。

生成后审查实际 SQL，尤其是表重建、数据回填、唯一约束及引用。Kit 不支持 `DEFERRABLE INITIALLY DEFERRED`，重建 `tool_invocations.event_id`、`run_events.run_id`、`run_events.tool_invocation_id` 所属表时，须在生成 SQL 中恢复这三个延迟外键；不要改写已发布的基线。观测正文编码变化须另行递增格式版本并提供数据转换，不能仅改 SQL 结构版本。

| 文件 | 职责 |
| --- | --- |
| `apps/gateway/drizzle.{global,agent,telemetry}.config.ts` | 三个角色的 Kit 配置 |
| [schema-global.ts](../apps/gateway/src/infrastructure/database/schema-global.ts)、[schema-agent.ts](../apps/gateway/src/infrastructure/database/schema-agent.ts) | 业务库角色入口 |
| [schema.ts](../apps/gateway/src/infrastructure/database/schema.ts)、[storage-schema.ts](../apps/gateway/src/infrastructure/database/storage-schema.ts) | 业务库 Drizzle 定义与运行时映射 |
| [观测库 storage-schema.ts](../apps/gateway/src/infrastructure/telemetry/storage-schema.ts) | 观测库 Drizzle 定义与正文格式号 |
| [drizzle/](../apps/gateway/drizzle/) | 已审查的 SQL、snapshot 与 journal |
| [storage-initialization.ts](../apps/gateway/src/infrastructure/database/storage-initialization.ts) | 迁移前缀校验、事务执行及完整性校验 |
| [storage-schema-validation.ts](../apps/gateway/src/infrastructure/database/storage-schema-validation.ts) | 对照迁移重放结果校验结构 |

结构变更同步维护 Schema、SQL 迁移及本文；存储位置、版本边界或生效方式变化须同步[配置参考](./configuration.md)。`drizzle/` 作为运行资源进入 npm 包与六平台原生安装树；路径相对于 Gateway 包解析，不依赖进程工作目录。构建与发布不会重新生成迁移。
