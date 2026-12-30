# 数据库 DDL 与版本迁移

Drizzle Schema 负责生成结构变更，提交并审查后的 SQL 迁移是运行时建库、升级与结构校验的依据。生成器无法表达的延迟外键须保留在 SQL 中。

Extension v5 使用既有的 `extensions` 表和 Agent 库中的工具审计记录。支持沿用已符合 Drizzle 基线的数据库和数据目录。首次统一扩展命名时，开发期基线将 `plugins` 表改为 `extensions`，该次变更按全新安装处理。

## 1. 布局与升级边界

| 数据库 | 默认位置 | 业务表 | 显式索引 |
| --- | --- | ---: | ---: |
| 全局业务库 | `<dataRoot>/data/keiko.sqlite`，可由 `DB_PATH` 覆盖 | 10 | 19 |
| Agent 事实库 | `<dataRoot>/agents/<agentId>/agent.sqlite`，每个 Agent 独立一份 | 12 | 42 |
| 独立观测库 | `<dataRoot>/data/telemetry.sqlite` | 4 | 3 |

每个库另有一张 `__drizzle_migrations` 表，保存连续迁移序号、SQL SHA-256 与 Kit journal 时间。`PRAGMA user_version` 等于该库已应用迁移的数量，首个 `0000_baseline.sql` 应用后为 1；各角色随后独立演进。观测正文的 `telemetry_metadata.format_version` 仍为 0，与 SQL 结构版本分开管理。

首次启用 Kit 的基线用于全新安装。缺少迁移记录时，业务库拒绝打开或观测库降级，保留原文件。已经建立基线的数据库通过追加迁移升级，保留已发布的 SQL、snapshot 和 journal。

源码已接入迁移，尚未构建、启动或执行数据库验证。初始化与升级由 Keiko 在实例锁保护下协调，使用 Drizzle 的 `readMigrationFiles` 读取标准 SQL 和 journal；执行前核对完整迁移前缀、摘要、结构版本及对应源结构，拒绝缺失、被改写或比当前程序更新的迁移记录。所有待应用 SQL、迁移记录、版本更新及目标结构、完整性和外键校验在同一即时事务内提交，任一步失败均回滚。

SQLite 重建被引用表时，迁移入口在事务外临时关闭外键，避免 `DROP TABLE` 触发级联删除；提交前运行 `foreign_key_check`，退出时恢复外键。迁移 SQL 不得包含独立事务控制、`VACUUM` 或其他要求脱离事务的操作。当前不自动创建外部备份；超出事务回滚边界的维护另行设计并授权。

结构校验按角色在临时内存库重放已发布迁移，并缓存各版本的结构；此库不保存或读取用户业务数据。业务库失败时拒绝打开，观测库失败时保留原文件并降级。新安装与升级共用同一迁移链，业务运行数据仍全部使用磁盘库。

SQLite 使用主键、NOT NULL、唯一约束和库内外键。渠道账号和收发件表还通过 `CHECK` 约束状态与关联字段。存储层在事务内校验 JSON、业务归属、引用和状态转换，详见[架构规格](./architecture/agent-service.md#8-会话-sqlite-持久化)。

工具参数统一校验不修改表、索引、迁移或记录格式：原始 Pi Assistant Entry 保留模型输入；新工具调用的参数正文在首次登记前由 Pi 预处理及同版 `pi-schema` 转换、校验确定，转换后与原生正文不同的值沿用现有 `keiko.tool-call.v1` 正文保存。调用登记、审批和实际执行引用同一份有效参数，后续更新仍只更新允许变化的状态及时间。恢复核对原始输入或当前准备值以确认来源，始终使用已登记参数，不回写存量正文、不改变旧审批身份；当前 Schema 不接受旧值时形成工具失败，已完成调用不重复执行，未知副作用不重放。此项只完成源码静态核对，未操作实际数据库或运行验收。

行内命令仅在 Agent 库现有 `session.input.*` 和用户 `keiko.host-message` Entry 的 JSON 中增加可选 `commandSpans`。范围与原文一起校验、写入和投影；送达后只保留正式消息中的位置，不保留队列副本。已存在的正文不回填或改写，不增加表、列、索引或 SQL 迁移。含标签记录的实例不直接回退至不理解该字段的旧运行时。

行内引用只在现有 `session.input.*` 记录的 `references[]` 和正式用户消息 `keiko.host-message.data.references[]` 中增加可选 `offset`。它与 `commandSpans` 共用未裁剪正文的 UTF-16 坐标，位置相同按数组顺序显示。位置随引用参与首次请求摘要和送达一致性核对；送达时在同一事务写入正式消息并清理队列副本。Run 与首条用户消息沿用同一 `inputSourceRef` 投影，后续引导用各自的正文和引用。旧列表不补位置，不新增表、列、索引或迁移。写入带位置的记录后不直接回退旧运行时。详见 [ContentReference](./reference/http/schemas.md#contentreference)。

## 2. 当前表与索引

以下列出三个角色的迁移累计形成的当前目标结构。显式索引数量包含 Drizzle 为部分唯一约束生成的具名唯一索引，不计 SQLite 内部对象。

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

`version` 为单调递增乐观锁计数，对外以不透明字符串 `revision` 暴露（HTTP 写/删通过 `If-Match` 校验，冲突返回 `409 RESOURCE_VERSION_CONFLICT`）。`0003_lush_tony_stark.sql` 为 `projects` 追加 `version integer DEFAULT 1 NOT NULL`；`0004_fixed_session_delete_jobs.sql` 将未终结 `session.delete` 任务中的旧变长 `sessionKey` 升级为固定 6 段格式（或将已清理的旧会话任务收口为 `cancelled`），全局库应用该迁移后的 `user_version` 为 5。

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

#### channel_accounts

迁移 `0006_long_satana.sql` 新增全局 `channel_accounts`（`user_version = 7`）。Gateway 就绪前从配置和 Agent 库收件对账。Secret 在独立凭据文件，退役账号 ID 保留且不能复用。

~~~sql
CREATE TABLE channel_accounts (
  channel_type TEXT NOT NULL,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'retired')),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (channel_type, account_id),
  CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);
~~~

status 只接受 active、disabled、retired；active 和 disabled 的 retired_at 必须为空，retired 账号必须记录退役时间。

#### `automations` / `automation_logs`

迁移 `0007_automations.sql` 在全局业务库新增 `automations` 与 `automation_logs` 2 张表及 10 个显式索引（全局库 `user_version` 升至 8）。Agent 事实库与独立观测库**不新增任何表、列或迁移**：自动化专属会话与每轮执行完全复用 Agent 库既有 `sessions`、`runs`、`run_events` 表，通过在全局 `automation_logs` 预分配确定性 `session_id` 与 `run_id` 实现跨库崩溃防重与启动对账。

```sql
CREATE TABLE `automations` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`agent_id` text NOT NULL,
	`project_id` text,
	`session_mode` text DEFAULT 'reuse' NOT NULL,
	`schedule_kind` text NOT NULL,
	`schedule_config` text NOT NULL,
	`time_zone` text NOT NULL,
	`status` text DEFAULT 'paused' NOT NULL,
	`status_reason` text,
	`status_message` text,
	`session_id` text,
	`next_run_at` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "chk_automations_session_mode" CHECK("automations"."session_mode" IN ('reuse', 'isolated')),
	CONSTRAINT "chk_automations_schedule_kind" CHECK("automations"."schedule_kind" IN ('once', 'interval', 'cron')),
	CONSTRAINT "chk_automations_status" CHECK("automations"."status" IN ('enabled', 'paused', 'completed', 'archived')),
	CONSTRAINT "chk_automations_version" CHECK("automations"."version" > 0)
);

CREATE INDEX `idx_automations_due` ON `automations` (`next_run_at`,`id`) WHERE "automations"."status" = 'enabled' AND "automations"."next_run_at" IS NOT NULL;
CREATE INDEX `idx_automations_creator_updated` ON `automations` (`created_by`,"updated_at" desc,"id" desc);
CREATE INDEX `idx_automations_agent` ON `automations` (`agent_id`);
CREATE INDEX `idx_automations_project` ON `automations` (`project_id`) WHERE "automations"."project_id" IS NOT NULL;
CREATE INDEX `idx_automations_session` ON `automations` (`session_id`) WHERE "automations"."session_id" IS NOT NULL;

CREATE TABLE `automation_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`automation_id` text NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`scheduled_at` text,
	`agent_id` text NOT NULL,
	`session_id` text,
	`run_id` text,
	`reason_code` text,
	`created_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	FOREIGN KEY (`automation_id`) REFERENCES `automations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chk_automation_logs_source" CHECK("automation_logs"."source" IN ('schedule', 'manual')),
	CONSTRAINT "chk_automation_logs_status" CHECK("automation_logs"."status" IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'blocked', 'needs_review', 'skipped', 'missed')),
	CONSTRAINT "chk_automation_logs_scheduled_at" CHECK(("automation_logs"."source" = 'schedule') = ("automation_logs"."scheduled_at" IS NOT NULL))
);

CREATE UNIQUE INDEX `idx_automation_logs_active` ON `automation_logs` (`automation_id`) WHERE "automation_logs"."status" IN ('queued', 'running');
CREATE UNIQUE INDEX `idx_automation_logs_schedule_unique` ON `automation_logs` (`automation_id`,`scheduled_at`) WHERE "automation_logs"."source" = 'schedule' AND "automation_logs"."scheduled_at" IS NOT NULL AND "automation_logs"."status" NOT IN ('skipped', 'missed');
CREATE INDEX `idx_automation_logs_dispatch` ON `automation_logs` (`status`,`created_at`,`id`) WHERE "automation_logs"."status" IN ('queued', 'running');
CREATE INDEX `idx_automation_logs_history` ON `automation_logs` (`automation_id`,"created_at" desc,"id" desc);
CREATE INDEX `idx_automation_logs_session` ON `automation_logs` (`session_id`) WHERE "automation_logs"."session_id" IS NOT NULL;
```

- `idx_automation_logs_active` 硬保证同一规则只有一个排队或运行中的触发（定时与立即运行共用执行位）。已创建 Run 的普通收口须核对原 Run 的终态和物理执行器退出后，才能设置 `finished_at` 并释放。结构化受阻复用 `blocked`，普通超时复用 `failed`，副作用结果未知复用 `needs_review`。
- `idx_automation_logs_schedule_unique` 保证同一定时计划点最多受理一次有效执行；`skipped` 与 `missed` 为独立日志记录，离线任意时长仅写一条 `missed` 日志并直接推进 `next_run_at` 至下一个未来计划点。

固定 30 分钟截止时间随首次进入 `running` 的 Agent 库状态事务写入既有 `run.status_changed.data.automationDeadlineAt`；不使用全局日志派发时间，不覆盖原开始事实。可核对的旧 `running` 事件提供历史起点，不为历史在途 Run 回填新预算。未决审批／问题经既有终态事务关闭。

独立输出以会话路由中的真实 `logId` 关联原自动化 Run，只有安全收口后才能在同一会话继续。人工追问复用 `session.run_submission`、同一 Run 的 `run.created` 和首次 `message.committed`，核对正文与首次请求摘要，不写入新的来源类型、自动化关联或操作者字段。无冲突的有效直发证据才可以投影为 `local`。无需回填或迁移；旧 Gateway 不能读取新出现的 `automation` 与 `local` 混合会话。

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
	`execution_mode` text DEFAULT 'host' NOT NULL,
	`title` text,
	`version` integer DEFAULT 1 NOT NULL
);

CREATE UNIQUE INDEX `idx_sessions_session_key` ON `sessions` (`session_key`) WHERE "sessions"."status" = 'active';

CREATE INDEX `idx_sessions_project_id` ON `sessions` (`project_id`);

CREATE INDEX `idx_sessions_history_due` ON `sessions` (`status`,`created_at`,`id`);
```

`version` 为单调递增乐观锁计数，对外以不透明字符串 `revision` 暴露（HTTP 写/删通过 `If-Match` 校验，后台自动标题命中替换时同步递增 `version`）。`0001_flimsy_sumo.sql` 为 `sessions` 追加 `version integer DEFAULT 1 NOT NULL`；`0002_fixed_session_keys.sql` 将存量 `sessions` 与 `session_routes` 中的旧变长 `session_key` 原地升级为固定 6 段格式 `agent:<agentId>:<channel>:<account>:<kind>:<targetId>`（纯本地旧主会话转为普通本地会话保留历史，纯渠道旧主会话转为 `shared:shared:direct:shared`），Agent 库应用该迁移后的 `user_version` 为 3；迁移 [Agent 0007](../apps/gateway/drizzle/agent/0007_flawless_wolverine.sql) 追加 `execution_mode text DEFAULT 'host' NOT NULL`（应用后 `user_version = 8`），固化会话创建时的执行环境（`host` 或 `sandbox`），既有存量会话自动默认 `'host'`，不破坏单活跃 Run 条件唯一索引。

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

CREATE INDEX `idx_runs_session_created` ON `runs` (`session_id`,`created_at`,`id`);
```

迁移 [Agent 0006](../apps/gateway/drizzle/agent/0006_conversation_query_indexes.sql) 新增 `idx_runs_session_created`（与 `run_events` 的 `idx_run_events_pi_entries` 同属 `user_version = 7`），用于按会话创建时间分页查询历史 Run，避免全表扫描与临时排序。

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

迁移 [Agent 0005](../apps/gateway/drizzle/agent/0005_pending_session_inputs.sql) 新增部分索引 `idx_run_events_pending_inputs`（`user_version = 6`）。首次建索引时扫描已有事件，索引只收录排队和认领中的输入。调度器每 2 秒按此索引补扫各 Agent 库，按每个 Session 最早的待处理记录排序。迁移 [Agent 0006](../apps/gateway/drizzle/agent/0006_conversation_query_indexes.sql) 新增部分索引 `idx_run_events_pi_entries`（与 `runs` 的 `idx_runs_session_created` 同属 `user_version = 7`），只收录 `entry_id IS NOT NULL` 的 Pi 上下文条目，用于启动 Run 读取上下文时跳过大量无 `entry_id` 的流式 delta 事件。

本地直发在创建 Run 的同一事务写入内部 `session.run_submission`：`session_id`、`run_id` 均非空，`seq` 为空，`data_id` 为 `data.keyHash`，`data` 仅有键摘要和首次请求摘要 `requestHash`。通过 `idx_run_events_data_record` 定位，不进入 SSE。重启、编辑或继续后重试仍按首次正文、原序附件及其他提交字段校验，不追溯补写旧记录。不同于 `session_id IS NULL` 的 Session 创建绑定 `session.idempotency`，该回执随所属会话删除。

本地队列 `session.input.*` 在 `data.attachmentIds` 保存唯一有序 ID 列表；首次请求摘要包含顺序，编辑、取消和送达不修改该摘要。正式用户消息的 `custom.host_message` 正文只保存有序公开 `attachments`，由 `message.committed` 引用，初始输入还由 `run.created.data.inputSourceRef` 引用。引导按各自消息投影，不追加到 `Run.attachments`，不向 `runs` 添加列。旧消息缺省附件视为空。队列送达与正式提交在同一事务交接，不复制文件。

Web 在外部会话提交的 `session.input.*` 使用现有 `data` JSON 的可选 `webOrigin`，保存 `kind: "web"`、`operatorId` 和可选的 `targetInboxId`。送达后保留该来源，`run.created.data.inputRef` 指向本轮输入。选择同步时，成功完成事务在 `channel_outbox_messages` 登记 `web-final:<runId>`。`content_kind` 为 `web_final_text`，`content_ref` 指向本轮完成事件，`inbox_id` 指向同会话用于寻址的历史收件。该功能复用现有表和索引。

企微图文收件仍标记 `message_kind = 'text'`。准备期间，`session.input.queued` 的 `data` JSON 以可选 `channelImagesPending: true` 标记原队列位置及预分配的有序 `attachmentIds`。整批附件就绪时在同一 Agent 事务去掉标记并更新输入版本；失败或启动时发现遗留占位则取消输入并按原收件登记 `input_failure`。未改表、索引和历史记录。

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

CREATE INDEX `idx_run_events_pending_inputs` ON `run_events` (`session_id`,`id`) WHERE "run_events"."type" IN ('session.input.queued', 'session.input.dispatching');

CREATE INDEX `idx_run_events_pi_entries` ON `run_events` (`session_id`,`id`) WHERE "run_events"."entry_id" IS NOT NULL;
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

迁移 [Agent 0008](../apps/gateway/drizzle/agent/0008_attachment_lookup.sql) 将 Agent 库 `user_version` 升至 9，仅新增四个非唯一索引，不增表、不重写或淘汰既有附件。建索引时读取存量行；后续暂存查询使用未就绪部分索引，独立资源列表按会话、状态与 `(created_at, id)` 定位，上传按会话和幂等键摘要定向查询，图片归档按会话、内容摘要及 MIME 在已就绪图片中查重。JSON 表达式索引在 SQL 中保留表达式，不能把它当成带引号的列名。

- 对话副本按 `metadata.kind` 区分图片（`img_`）和文件（`fil_`），保存在 `sessions/<sessionId>/attachments/`。新本地副本以 `chatCopy: true` 区分，暂存写完标记 `uploadComplete`，首次受理同事务移除该标记并转 `ready`。聊天文件的上传来源、幂等摘要和存储键不进入公开消息。未受理暂存不能下载或供工具读取，1 小时后可回收。
- 新版聊天文件在已有 JSON 元数据中写入 `chatFileAdmission: 1`；仅结构校验通过的 PDF/Excel 带 `documentFormat`，此字段进入公开文件描述。旧记录不回填；网关校验为原有序清单时，已受理旧沙盒文件按历史预算送达或保留，新的清单按新版预算。无表结构或迁移变更。
- 沙盒消息数据文件在现有 JSON 中另标 `sandboxChat: true`；正式用户消息提交、引导送达或编辑在同一业务事务设置 `sandboxDelivered: 1`。仅 `ready` 且正式送达的沙盒数据文件可列入会话文件并链接为只读 `/attachments`；撤销最后一个正式引用即移除可见标记。`sandbox/.message-files/` 是可重建的硬链接投影，不备份，不改变消息清单、文件字节、表结构或迁移版本。
- 取消或编辑时只核对被移除的 ID：仍被正式用户消息、有效队列、可重试失败、Pi 恢复清单或工具结果引用的副本保留。没有依赖的聊天副本转 `deleting`，提交后由有界维护任务避开在途操作异步删除；失败可重试、重启可继续。旧附件、独立资源、工具产物不按聊天引用删除。企微入站仍用 `channelStaging: true` 标记未发布图片，整批受理；媒体 URL、密钥和原始帧不落库。
- 独立上传、旧 MCP 数据集和 Python 报告原件仍位于 `sessions/<sessionId>/sandbox/files/`。新版 MCP 原件位于同会话私有 `session-files/<fileId>.json`，复用 `attachments` 和 `fil_`，以 `metadata.sessionFileVersion: 1` 区分旧格式，不改表也不回填。两者均使用同盘 `sandbox/.staging/` 暂存（不挂载、不备份字节），`txStaging: true` 只在明确提交时移除。
- 新版文件、`keiko.tool-result.v1` 中的 `ToolResult.fileRef` 与 `tool.finished` 同事务提交。按附件 ID 指向的 Run/调用查询成功结果和专属正文，核对真实 MCP 分发与引用，不根据结果正文的同形 JSON 授权。整轮编辑在删除调用事实的同一事务标为 `deleting`，提交后删除原件和链接；启动回收遗留暂存、无来源文件和旧投影。
- 沙盒 `/inputs` 来自可重建的 `sandbox/.inputs-files/`，只含当前执行可见的已提交独立资源；新版 MCP 文件投影和读回使用相同的来源校验。先撤销投影，必要时在下一次脚本前重置解释器；正常回收解释器不删除原件。全量备份单独核对快照中的有效原件，跳过临时文件和投影。
- 不保存会话累计额度。写入先核对实际卷空间，磁盘或系统配额不足时撤销未完成发布，已成功提交的资源不变。单件及单次限制见[对话附件与会话文件](./reference/http/attachments.md)。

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

CREATE INDEX `idx_attachments_pending` ON `attachments` (`session_id`,`created_at`,`id`) WHERE state <> 'ready';
CREATE INDEX `idx_attachments_files` ON `attachments` (`session_id`,`state`,`created_at`,`id`) WHERE id GLOB 'fil_*' AND json_extract(metadata, '$.chatCopy') IS NULL;
CREATE INDEX `idx_attachments_upload` ON `attachments` (`session_id`, json_extract(metadata, '$.idempotencyKeyHash'));
CREATE INDEX `idx_attachments_image_digest` ON `attachments` (`session_id`, json_extract(metadata, '$.sha256'), json_extract(metadata, '$.mimeType'), `created_at`, `id`) WHERE state = 'ready' AND json_extract(metadata, '$.kind') = 'image';
```

#### 渠道收件发件与序号

迁移 [Agent 0004](../apps/gateway/drizzle/agent/0004_melodic_pandemic.sql) 将 `channel_messages` 转为收件和正式发件表（`user_version = 5`）。在同一事务中验证旧身份与引用、回填、核对行数并删除旧表。保留原行 ID、入站平台键、Session、Run 和事件引用；`sending` 转为 `unknown`，`skipped` 转为 `cancelled`。迁移失败回滚，保留旧表和原数据。

两张消息表都以 `id` 为主键。`seq` 是每表单独从 `channel_message_sequences` 分配的唯一顺序号，清理不重置水位。`delivery_key` 则防止同一业务事实重复创建待办。`inbox_id` 通过外键提供原账号、Peer 和发送者。完整 DDL 见[渠道架构方案](specs/channel-architecture-redesign.md#4-数据与交付)。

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
