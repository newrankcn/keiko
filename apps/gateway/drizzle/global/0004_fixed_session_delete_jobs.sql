UPDATE `jobs`
SET `status` = 'cancelled',
    `result` = '{"reason":"superseded_by_fixed_session_key_migration"}'
WHERE `type` = 'session.delete'
  AND `status` NOT IN ('succeeded', 'cancelled')
  AND length(coalesce(json_extract(`args`, '$.session.sessionKey'), '')) - length(replace(coalesce(json_extract(`args`, '$.session.sessionKey'), ''), ':', '')) IN (2, 3);--> statement-breakpoint
UPDATE `jobs`
SET `args` = json_set(`args`, '$.session.sessionKey', replace(json_extract(`args`, '$.session.sessionKey'), ':keiko:direct:desktop:route:', ':keiko:desktop:local:'))
WHERE `type` = 'session.delete'
  AND `status` NOT IN ('succeeded', 'cancelled')
  AND length(coalesce(json_extract(`args`, '$.session.sessionKey'), '')) - length(replace(coalesce(json_extract(`args`, '$.session.sessionKey'), ''), ':', '')) = 6
  AND instr(json_extract(`args`, '$.session.sessionKey'), ':keiko:direct:desktop:route:') > 0;--> statement-breakpoint
WITH `legacy_account_jobs` AS (
  SELECT
    `id`,
    json_extract(`args`, '$.session.sessionKey') AS `sk`,
    substr(json_extract(`args`, '$.session.sessionKey'), 1, instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 6 + instr(substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 7), ':')) AS `prefix`,
    substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 6 + instr(substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 7), ':') + 9) AS `rest`
  FROM `jobs`
  WHERE `type` = 'session.delete'
    AND `status` NOT IN ('succeeded', 'cancelled')
    AND length(coalesce(json_extract(`args`, '$.session.sessionKey'), '')) - length(replace(coalesce(json_extract(`args`, '$.session.sessionKey'), ''), ':', '')) = 6
    AND instr(json_extract(`args`, '$.session.sessionKey'), ':keiko:direct:desktop:route:') = 0
)
UPDATE `jobs`
SET `args` = json_set(`args`, '$.session.sessionKey', (
  SELECT
    `prefix` || CASE
      WHEN substr(`rest`, instr(`rest`, ':direct:') + 8) = 'shared'
      THEN substr(`rest`, 1, instr(`rest`, ':direct:') + 7) || '%73hared'
      ELSE `rest`
    END
  FROM `legacy_account_jobs` WHERE `legacy_account_jobs`.`id` = `jobs`.`id`
))
WHERE `id` IN (SELECT `id` FROM `legacy_account_jobs`);--> statement-breakpoint
WITH `legacy_five_jobs` AS (
  SELECT
    `id`,
    substr(json_extract(`args`, '$.session.sessionKey'), 1, instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 6 + instr(substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 7), ':')) AS `prefix`,
    substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 6 + instr(substr(json_extract(`args`, '$.session.sessionKey'), instr(substr(json_extract(`args`, '$.session.sessionKey'), 7), ':') + 7), ':') + 1) AS `tail`
  FROM `jobs`
  WHERE `type` = 'session.delete'
    AND `status` NOT IN ('succeeded', 'cancelled')
    AND length(coalesce(json_extract(`args`, '$.session.sessionKey'), '')) - length(replace(coalesce(json_extract(`args`, '$.session.sessionKey'), ''), ':', '')) = 4
)
UPDATE `jobs`
SET `args` = json_set(`args`, '$.session.sessionKey', (
  SELECT
    `prefix` || 'shared:' || substr(`tail`, 1, instr(`tail`, ':')) || CASE
      WHEN substr(`tail`, instr(`tail`, ':') + 1) = 'shared' THEN '%73hared'
      ELSE substr(`tail`, instr(`tail`, ':') + 1)
    END
  FROM `legacy_five_jobs` WHERE `legacy_five_jobs`.`id` = `jobs`.`id`
))
WHERE `id` IN (SELECT `id` FROM `legacy_five_jobs`);
