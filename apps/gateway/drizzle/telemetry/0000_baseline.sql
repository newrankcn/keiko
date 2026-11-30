CREATE TABLE `telemetry_metadata` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`format_version` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `telemetry_span_entities` (
	`trace_id` text NOT NULL,
	`span_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_scope` text NOT NULL,
	`entity_id` text NOT NULL,
	PRIMARY KEY(`trace_id`, `span_id`, `entity_type`, `entity_scope`, `entity_id`),
	FOREIGN KEY (`trace_id`,`span_id`) REFERENCES `telemetry_spans`(`trace_id`,`span_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_telemetry_span_entities` ON `telemetry_span_entities` (`entity_type`,`entity_id`,`entity_scope`,`trace_id`,`span_id`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX `idx_telemetry_trace_start` ON `telemetry_spans` (`trace_id`,`start_time_ms`,`span_id`);--> statement-breakpoint
CREATE INDEX `idx_telemetry_received` ON `telemetry_spans` (`received_at`,`trace_id`,`span_id`);--> statement-breakpoint
CREATE TABLE `telemetry_traces` (
	`trace_id` text PRIMARY KEY NOT NULL,
	`root_span_id` text,
	`start_time_ms` real NOT NULL,
	`end_time_ms` real NOT NULL,
	`last_received_at` integer NOT NULL,
	`span_count` integer NOT NULL,
	`error_count` integer NOT NULL
);
--> statement-breakpoint
-- 正文格式独立于 SQL 结构版本；首次安装登记格式与建库时间。
INSERT INTO telemetry_metadata (singleton, format_version, created_at)
VALUES (1, 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
