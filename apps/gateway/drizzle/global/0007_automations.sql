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
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_automation_logs_active` ON `automation_logs` (`automation_id`) WHERE "automation_logs"."status" IN ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX `idx_automation_logs_schedule_unique` ON `automation_logs` (`automation_id`,`scheduled_at`) WHERE "automation_logs"."source" = 'schedule' AND "automation_logs"."scheduled_at" IS NOT NULL AND "automation_logs"."status" NOT IN ('skipped', 'missed');--> statement-breakpoint
CREATE INDEX `idx_automation_logs_dispatch` ON `automation_logs` (`status`,`created_at`,`id`) WHERE "automation_logs"."status" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX `idx_automation_logs_history` ON `automation_logs` (`automation_id`,"created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `idx_automation_logs_session` ON `automation_logs` (`session_id`) WHERE "automation_logs"."session_id" IS NOT NULL;--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX `idx_automations_due` ON `automations` (`next_run_at`,`id`) WHERE "automations"."status" = 'enabled' AND "automations"."next_run_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_automations_creator_updated` ON `automations` (`created_by`,"updated_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `idx_automations_agent` ON `automations` (`agent_id`);--> statement-breakpoint
CREATE INDEX `idx_automations_project` ON `automations` (`project_id`) WHERE "automations"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_automations_session` ON `automations` (`session_id`) WHERE "automations"."session_id" IS NOT NULL;