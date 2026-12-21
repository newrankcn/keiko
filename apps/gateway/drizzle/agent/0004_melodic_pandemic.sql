CREATE TABLE `channel_inbox_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`channel_type` text NOT NULL,
	`account_id` text NOT NULL,
	`message_id` text NOT NULL,
	`message_kind` text NOT NULL,
	`peer_kind` text NOT NULL,
	`peer_id` text NOT NULL,
	`sender_id` text,
	`session_id` text,
	`event_id` integer,
	`result_code` text,
	`received_at` text NOT NULL,
	CONSTRAINT "chk_channel_inbox_messages_kind" CHECK("channel_inbox_messages"."message_kind" IN ('text', 'session_reset', 'run_stop')),
	CONSTRAINT "chk_channel_inbox_messages_event_session" CHECK("channel_inbox_messages"."event_id" IS NULL OR "channel_inbox_messages"."session_id" IS NOT NULL),
	CONSTRAINT "chk_channel_inbox_messages_event_result" CHECK("channel_inbox_messages"."event_id" IS NOT NULL OR "channel_inbox_messages"."result_code" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_inbox_messages_seq_unique` ON `channel_inbox_messages` (`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_channel_inbox_messages_identity` ON `channel_inbox_messages` (`channel_type`,`account_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `idx_channel_inbox_messages_event` ON `channel_inbox_messages` (`event_id`,`seq`) WHERE "channel_inbox_messages"."event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_channel_inbox_messages_session` ON `channel_inbox_messages` (`session_id`,`seq`) WHERE "channel_inbox_messages"."session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_channel_inbox_messages_retention` ON `channel_inbox_messages` (`received_at`,`seq`);--> statement-breakpoint
CREATE TABLE `channel_outbox_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`delivery_key` text NOT NULL,
	`inbox_id` text NOT NULL,
	`content_kind` text NOT NULL,
	`content_ref` text,
	`content_code` text,
	`content_version` integer DEFAULT 1 NOT NULL,
	`status` text NOT NULL,
	`attempt_id` text,
	`attempt_started_at` text,
	`platform_receipt` text,
	`result_code` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`inbox_id`) REFERENCES `channel_inbox_messages`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "chk_channel_outbox_messages_status" CHECK("channel_outbox_messages"."status" IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
	CONSTRAINT "chk_channel_outbox_messages_content" CHECK("channel_outbox_messages"."content_ref" IS NOT NULL OR "channel_outbox_messages"."content_code" IS NOT NULL),
	CONSTRAINT "chk_channel_outbox_messages_version" CHECK("channel_outbox_messages"."content_version" >= 1),
	CONSTRAINT "chk_channel_outbox_messages_attempt" CHECK(("channel_outbox_messages"."attempt_id" IS NULL) = ("channel_outbox_messages"."attempt_started_at" IS NULL)),
	CONSTRAINT "chk_channel_outbox_messages_pending_attempt" CHECK("channel_outbox_messages"."status" <> 'pending' OR "channel_outbox_messages"."attempt_id" IS NULL),
	CONSTRAINT "chk_channel_outbox_messages_sending_attempt" CHECK("channel_outbox_messages"."status" <> 'sending' OR "channel_outbox_messages"."attempt_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_outbox_messages_seq_unique` ON `channel_outbox_messages` (`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `channel_outbox_messages_delivery_key_unique` ON `channel_outbox_messages` (`delivery_key`);--> statement-breakpoint
CREATE INDEX `idx_channel_outbox_messages_pending` ON `channel_outbox_messages` (`seq`) WHERE "channel_outbox_messages"."status" = 'pending';--> statement-breakpoint
CREATE INDEX `idx_channel_outbox_messages_sending` ON `channel_outbox_messages` (`seq`) WHERE "channel_outbox_messages"."status" = 'sending';--> statement-breakpoint
CREATE INDEX `idx_channel_outbox_messages_source` ON `channel_outbox_messages` (`inbox_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_channel_outbox_messages_retention` ON `channel_outbox_messages` (`updated_at`,`seq`);
--> statement-breakpoint
-- 迁移前校验既有身份和事件；任何不一致都由迁移事务整体回滚。
CREATE TEMP TABLE channel_migration_guard (ok INTEGER NOT NULL CHECK (ok = 1));
--> statement-breakpoint
INSERT INTO channel_migration_guard SELECT NOT EXISTS (
  SELECT 1 FROM channel_messages m
  LEFT JOIN channel_messages i ON i.id = m.reply_to_id AND i.direction = 0
  LEFT JOIN sessions s ON s.id = m.session_id
  LEFT JOIN run_events e ON e.id = CAST(m.event_id AS INTEGER) AND e.session_id = s.id
  WHERE m.direction NOT IN (0, 1)
     OR (m.event_id IS NOT NULL AND (
       CAST(CAST(m.event_id AS INTEGER) AS TEXT) <> m.event_id OR CAST(m.event_id AS INTEGER) <= 0))
     OR (m.direction = 0 AND (
       m.sender_id IS NULL OR m.reply_to_id IS NOT NULL OR m.kind NOT IN ('text', 'command')
       OR (m.event_id IS NOT NULL AND s.id IS NOT NULL AND (
         e.id IS NULL OR (m.kind = 'text' AND e.type NOT IN (
           'session.input.queued', 'session.input.dispatching', 'session.input.delivered', 'session.input.cancelled', 'session.input.failed'))
         OR (m.kind = 'command' AND e.type <> 'run.cancel_requested')))
       OR (m.kind = 'command' AND COALESCE(m.result_code, '') NOT IN (
         'CHANNEL_NEW_SESSION_CREATED', 'CHANNEL_RUN_STOP_REQUESTED', 'CHANNEL_NO_ACTIVE_RUN', 'CHANNEL_RUN_CONTROL_FORBIDDEN'))))
     OR (m.direction = 1 AND (
       m.kind NOT IN ('text', 'status', 'approval') OR i.id IS NULL OR m.channel_type <> i.channel_type
       OR m.account_id <> i.account_id OR m.peer_kind <> i.peer_kind OR m.peer_id <> i.peer_id))
);
--> statement-breakpoint
INSERT INTO channel_inbox_messages
  (id, seq, channel_type, account_id, message_id, message_kind, peer_kind, peer_id,
   sender_id, session_id, event_id, result_code, received_at)
SELECT id, seq, channel_type, account_id, message_id,
       CASE WHEN kind = 'text' THEN 'text'
            WHEN result_code = 'CHANNEL_NEW_SESSION_CREATED' THEN 'session_reset'
            ELSE 'run_stop' END,
       peer_kind, peer_id, sender_id, session_id, CAST(event_id AS INTEGER), result_code, created_at
FROM channel_messages WHERE direction = 0;
--> statement-breakpoint
WITH sources AS (
  SELECT i.id, r.id AS run_id, r.status AS run_status,
    (SELECT CAST(e.id AS TEXT) FROM run_events e WHERE e.session_id = r.session_id AND e.run_id = r.id
      AND e.type IN ('run.completed','run.failed','run.cancelled') ORDER BY e.seq DESC LIMIT 1) AS final_ref,
    i.message_kind, i.event_id, i.result_code
  FROM channel_inbox_messages i
  LEFT JOIN run_events c ON i.message_kind = 'text' AND c.session_id = i.session_id AND c.type = 'run.created'
    AND CAST(json_extract(c.data, '$.inputRef') AS INTEGER) = i.event_id
  LEFT JOIN runs r ON r.id = c.run_id AND r.session_id = i.session_id
), outputs AS (
  SELECT o.*, s.run_id, s.run_status, s.final_ref, s.message_kind, s.event_id AS source_event_id,
    s.result_code AS source_code, CASE WHEN e.type = 'approval.requested' THEN json_extract(e.data, '$.approvalId') END AS approval_id
  FROM channel_messages o JOIN sources s ON s.id = o.reply_to_id
  LEFT JOIN run_events e ON e.id = CAST(o.event_id AS INTEGER) AND e.run_id = s.run_id
  WHERE o.direction = 1
)
INSERT INTO channel_outbox_messages
  (id, seq, delivery_key, inbox_id, content_kind, content_ref, content_code, status, result_code, created_at, updated_at)
SELECT id, seq,
  CASE WHEN kind = 'approval' AND approval_id IS NOT NULL THEN 'approval:' || approval_id
       WHEN kind = 'status' AND event_id IS NOT NULL THEN 'interrupted:' || event_id
       WHEN kind = 'text' AND run_id IS NOT NULL AND run_status NOT IN ('completed','failed','cancelled')
         AND status <> 'pending' THEN 'legacy-preview:' || id
       WHEN kind = 'text' AND run_id IS NOT NULL THEN 'final:' || run_id
       WHEN kind = 'text' AND message_kind <> 'text' THEN 'control:' || reply_to_id
       WHEN kind = 'text' AND (source_event_id IS NOT NULL OR source_code IS NOT NULL) AND event_id IS NULL
            THEN 'input-failure:' || COALESCE(CAST(source_event_id AS TEXT), reply_to_id)
       ELSE 'legacy:' || id END,
  reply_to_id,
  CASE WHEN kind = 'approval' THEN 'approval_prompt'
       WHEN kind = 'status' THEN 'interruption_notice'
       WHEN run_id IS NOT NULL OR event_id IS NOT NULL THEN 'final_text'
       WHEN message_kind <> 'text' THEN 'control_notice'
       ELSE 'input_failure' END,
  CASE WHEN kind = 'approval' THEN COALESCE(approval_id, event_id)
       WHEN kind = 'status' THEN event_id
       WHEN run_id IS NOT NULL AND status = 'pending' THEN COALESCE(final_ref, event_id)
       WHEN kind = 'text' AND message_kind <> 'text' THEN CAST(source_event_id AS TEXT)
       ELSE event_id END,
  CASE WHEN kind = 'text' AND run_id IS NOT NULL AND status = 'pending' AND final_ref IS NULL
         AND run_status NOT IN ('completed','failed','cancelled') THEN 'CHANNEL_LEGACY_AWAITING_FINAL'
       WHEN kind = 'text' AND event_id IS NULL THEN COALESCE(source_code, 'CHANNEL_INPUT_FAILED')
       ELSE NULL END,
  CASE status WHEN 'sending' THEN 'unknown' WHEN 'skipped' THEN 'cancelled' ELSE status END,
  CASE WHEN status = 'sending' THEN COALESCE(result_code, 'CHANNEL_REPLY_OUTCOME_UNKNOWN') ELSE result_code END,
  created_at, updated_at
FROM outputs;
--> statement-breakpoint
INSERT INTO channel_migration_guard SELECT
  (SELECT count(*) FROM channel_messages WHERE direction = 0) = (SELECT count(*) FROM channel_inbox_messages)
  AND (SELECT count(*) FROM channel_messages WHERE direction = 1) = (SELECT count(*) FROM channel_outbox_messages);
--> statement-breakpoint
DROP TABLE channel_migration_guard;
--> statement-breakpoint
CREATE TABLE channel_message_sequences (
    name TEXT PRIMARY KEY NOT NULL,
    last_seq INTEGER NOT NULL,
    CONSTRAINT chk_channel_message_sequences_name CHECK (name IN ('inbox', 'outbox')),
    CONSTRAINT chk_channel_message_sequences_value CHECK (last_seq >= 0)
);
--> statement-breakpoint
INSERT INTO channel_message_sequences(name,last_seq)
  SELECT 'inbox', COALESCE(max(seq), 0) FROM channel_inbox_messages
  UNION ALL SELECT 'outbox', COALESCE(max(seq), 0) FROM channel_outbox_messages;
--> statement-breakpoint
DROP TABLE channel_messages;
