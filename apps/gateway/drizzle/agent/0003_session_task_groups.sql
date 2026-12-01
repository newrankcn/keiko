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
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_session_task_groups_identity` ON `session_task_groups` (`session_id`,`group_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_session_task_groups_active` ON `session_task_groups` (`session_id`) WHERE "session_task_groups"."status" = 'active';--> statement-breakpoint
CREATE INDEX `idx_session_task_groups_recent` ON `session_task_groups` (`session_id`,`updated_at`,`group_id`);