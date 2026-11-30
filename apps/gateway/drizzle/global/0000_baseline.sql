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
--> statement-breakpoint
CREATE INDEX `idx_jobs_schedule` ON `jobs` (`status`,`execute_at`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_jobs_type_created` ON `jobs` (`type`,"created_at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `idx_jobs_created` ON `jobs` ("created_at" desc,"id" desc);--> statement-breakpoint
CREATE TABLE `extensions` (
	`extension_id` text PRIMARY KEY NOT NULL,
	`record` text NOT NULL,
	`version` text
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`directory` text NOT NULL,
	`agent_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`additional_directories` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_projects_agent_id` ON `projects` (`agent_id`);
