DELETE FROM `session_routes`
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
  AND (`current_session_id` IS NULL OR NOT EXISTS (
    SELECT 1 FROM `channel_messages` cm WHERE cm.`session_id` = `session_routes`.`current_session_id`
  ));--> statement-breakpoint
UPDATE `sessions`
SET `session_key` = substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6) || 'keiko:desktop:local:legacy-main-' || `id`,
    `status` = 'active'
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
  AND NOT EXISTS (SELECT 1 FROM `channel_messages` cm WHERE cm.`session_id` = `sessions`.`id`);--> statement-breakpoint
UPDATE `sessions`
SET `session_key` = 'obsolete:' || `id`
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 3
   OR (
     length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
     AND EXISTS (
       SELECT 1 FROM `runs` r
       LEFT JOIN `run_events` e ON e.`session_id` = r.`session_id` AND e.`run_id` = r.`id` AND e.`type` = 'run.created'
       LEFT JOIN `channel_messages` cm ON cm.`direction` = 0 AND cm.`kind` = 'text' AND cm.`session_id` = r.`session_id`
         AND cm.`event_id` = json_extract(e.`data`, '$.inputRef')
       WHERE r.`session_id` = `sessions`.`id` AND cm.`id` IS NULL
     )
   );--> statement-breakpoint
DELETE FROM `session_routes`
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 3
   OR `current_session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%');--> statement-breakpoint
DELETE FROM `channel_messages`
WHERE `direction` = 1 AND `reply_to_id` IN (
  SELECT cm0.`id` FROM `channel_messages` cm0
  WHERE cm0.`session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%')
);--> statement-breakpoint
DELETE FROM `channel_messages`
WHERE `session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%');--> statement-breakpoint
DELETE FROM `run_approvals`
WHERE `tool_invocation_id` IN (
  SELECT ti.`id` FROM `tool_invocations` ti
  JOIN `runs` r ON r.`id` = ti.`run_id`
  WHERE r.`session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%')
);--> statement-breakpoint
DELETE FROM `run_questions`
WHERE `run_id` IN (
  SELECT r.`id` FROM `runs` r
  WHERE r.`session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%')
);--> statement-breakpoint
DELETE FROM `tool_invocations`
WHERE `run_id` IN (
  SELECT r.`id` FROM `runs` r
  WHERE r.`session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%')
);--> statement-breakpoint
DELETE FROM `run_events`
WHERE (`session_id` IS NULL AND `type` = 'session.idempotency' AND json_extract(`data`, '$.targetSessionId') IN (
  SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%'
)) OR `session_id` IN (
  SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%'
);--> statement-breakpoint
DELETE FROM `attachments`
WHERE `session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%');--> statement-breakpoint
DELETE FROM `runs`
WHERE `session_id` IN (SELECT `id` FROM `sessions` WHERE `session_key` LIKE 'obsolete:%');--> statement-breakpoint
DELETE FROM `sessions`
WHERE `session_key` LIKE 'obsolete:%';--> statement-breakpoint
UPDATE `sessions`
SET `status` = 'archived'
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
  AND `status` = 'active'
  AND `id` NOT IN (
    SELECT `id` FROM `sessions`
    WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2 AND `status` = 'active'
    ORDER BY `created_at` DESC, `id` DESC LIMIT 1
  );--> statement-breakpoint
UPDATE `sessions`
SET `session_key` = substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6) || 'shared:shared:direct:shared'
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2;--> statement-breakpoint
DELETE FROM `session_routes`
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
  AND `session_key` NOT IN (
    SELECT `session_key` FROM `session_routes`
    WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2
    ORDER BY `updated_at` DESC, `session_key` DESC LIMIT 1
  );--> statement-breakpoint
UPDATE `session_routes`
SET `session_key` = substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6) || 'shared:shared:direct:shared'
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 2;--> statement-breakpoint
UPDATE `sessions`
SET `session_key` = replace(`session_key`, ':keiko:direct:desktop:route:', ':keiko:desktop:local:')
WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 6
  AND instr(`session_key`, ':keiko:direct:desktop:route:') > 0;--> statement-breakpoint
WITH `legacy_account_sessions` AS (
  SELECT
    `id`,
    substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':')) AS `prefix`,
    substr(`session_key`, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':') + 9) AS `rest`
  FROM `sessions`
  WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 6
    AND instr(`session_key`, ':keiko:direct:desktop:route:') = 0
)
UPDATE `sessions`
SET `session_key` = (
  SELECT
    `prefix` || CASE
      WHEN substr(`rest`, instr(`rest`, ':direct:') + 8) = 'shared'
      THEN substr(`rest`, 1, instr(`rest`, ':direct:') + 7) || '%73hared'
      ELSE `rest`
    END
  FROM `legacy_account_sessions` WHERE `legacy_account_sessions`.`id` = `sessions`.`id`
)
WHERE `id` IN (SELECT `id` FROM `legacy_account_sessions`);--> statement-breakpoint
WITH `legacy_account_routes` AS (
  SELECT
    `session_key` AS `old_key`,
    substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':')) AS `prefix`,
    substr(`session_key`, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':') + 9) AS `rest`
  FROM `session_routes`
  WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 6
    AND instr(`session_key`, ':keiko:direct:desktop:route:') = 0
)
UPDATE `session_routes`
SET `session_key` = (
  SELECT
    `prefix` || CASE
      WHEN substr(`rest`, instr(`rest`, ':direct:') + 8) = 'shared'
      THEN substr(`rest`, 1, instr(`rest`, ':direct:') + 7) || '%73hared'
      ELSE `rest`
    END
  FROM `legacy_account_routes` WHERE `legacy_account_routes`.`old_key` = `session_routes`.`session_key`
)
WHERE `session_key` IN (SELECT `old_key` FROM `legacy_account_routes`);--> statement-breakpoint
WITH `legacy_five_sessions` AS (
  SELECT
    `id`,
    substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':')) AS `prefix`,
    substr(`session_key`, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':') + 1) AS `tail`
  FROM `sessions`
  WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 4
)
UPDATE `sessions`
SET `session_key` = (
  SELECT
    `prefix` || 'shared:' || substr(`tail`, 1, instr(`tail`, ':')) || CASE
      WHEN substr(`tail`, instr(`tail`, ':') + 1) = 'shared' THEN '%73hared'
      ELSE substr(`tail`, instr(`tail`, ':') + 1)
    END
  FROM `legacy_five_sessions` WHERE `legacy_five_sessions`.`id` = `sessions`.`id`
)
WHERE `id` IN (SELECT `id` FROM `legacy_five_sessions`);--> statement-breakpoint
WITH `legacy_five_routes` AS (
  SELECT
    `session_key` AS `old_key`,
    substr(`session_key`, 1, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':')) AS `prefix`,
    substr(`session_key`, instr(substr(`session_key`, 7), ':') + 6 + instr(substr(`session_key`, instr(substr(`session_key`, 7), ':') + 7), ':') + 1) AS `tail`
  FROM `session_routes`
  WHERE length(`session_key`) - length(replace(`session_key`, ':', '')) = 4
)
UPDATE `session_routes`
SET `session_key` = (
  SELECT
    `prefix` || 'shared:' || substr(`tail`, 1, instr(`tail`, ':')) || CASE
      WHEN substr(`tail`, instr(`tail`, ':') + 1) = 'shared' THEN '%73hared'
      ELSE substr(`tail`, instr(`tail`, ':') + 1)
    END
  FROM `legacy_five_routes` WHERE `legacy_five_routes`.`old_key` = `session_routes`.`session_key`
)
WHERE `session_key` IN (SELECT `old_key` FROM `legacy_five_routes`);
