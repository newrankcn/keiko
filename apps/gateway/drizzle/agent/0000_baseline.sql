-- Kit 无法表达延迟外键；后续重建 run_events/tool_invocations 时须保留下列三个延迟约束。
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
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_messages_id_unique` ON `channel_messages` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_channel_messages_identity` ON `channel_messages` (`channel_type`,`account_id`,`direction`,`message_id`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_queue` ON `channel_messages` (`direction`,`session_id`,`status`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_replies` ON `channel_messages` (`reply_to_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_delivery` ON `channel_messages` (`direction`,`status`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_account` ON `channel_messages` (`channel_type`,`account_id`,`direction`,`status`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_session` ON `channel_messages` (`session_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_messages_terminal` ON `channel_messages` (`direction`,`updated_at`,`seq`);--> statement-breakpoint
CREATE TABLE `attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`metadata` text NOT NULL,
	`storage_key` text NOT NULL,
	`state` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_attachments_session` ON `attachments` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_attachments_maintenance` ON `attachments` (`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `session_routes` (
	`session_key` text PRIMARY KEY NOT NULL,
	`current_session_id` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`current_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_session_routes_current` ON `session_routes` (`current_session_id`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE UNIQUE INDEX `run_approvals_tool_invocation_unique` ON `run_approvals` (`tool_invocation_id`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_run_events_run_seq` ON `run_events` (`session_id`,`run_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_run_events_session_id` ON `run_events` (`session_id`,`id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_run_type_record` ON `run_events` (`session_id`,`run_id`,`type`,`id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_pi_entry_id` ON `run_events` (`session_id`,`entry_id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_pi_parent` ON `run_events` (`session_id`,`parent_entry_id`,`id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_session_type_record` ON `run_events` (`session_id`,`type`,`id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_data_record` ON `run_events` (`session_id`,`type`,`data_id`,`id`);--> statement-breakpoint
CREATE INDEX `idx_run_events_tool_invocation` ON `run_events` (`tool_invocation_id`,`session_id`,`id`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_run_questions_pending` ON `run_questions` (`run_id`) WHERE "run_questions"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX `run_questions_call_unique` ON `run_questions` (`run_id`,`tool_call_id`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`result_code` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_runs_active_session` ON `runs` (`session_id`) WHERE "runs"."status" in ('pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling');--> statement-breakpoint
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
	`title` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_sessions_session_key` ON `sessions` (`session_key`) WHERE "sessions"."status" = 'active';--> statement-breakpoint
CREATE INDEX `idx_sessions_project_id` ON `sessions` (`project_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_history_due` ON `sessions` (`status`,`created_at`,`id`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX `idx_tool_invocations_event` ON `tool_invocations` (`event_id`);--> statement-breakpoint
CREATE INDEX `idx_tool_invocations_parent` ON `tool_invocations` (`parent_invocation_id`,`run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tool_invocations_run_call_unique` ON `tool_invocations` (`run_id`,`tool_call_id`);
