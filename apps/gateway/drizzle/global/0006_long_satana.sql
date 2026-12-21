CREATE TABLE `channel_accounts` (
	`channel_type` text NOT NULL,
	`account_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`retired_at` text,
	PRIMARY KEY(`channel_type`, `account_id`),
	CONSTRAINT "chk_channel_accounts_status" CHECK("channel_accounts"."status" IN ('active', 'disabled', 'retired')),
	CONSTRAINT "chk_channel_accounts_retired_at" CHECK(("channel_accounts"."status" = 'retired') = ("channel_accounts"."retired_at" IS NOT NULL))
);
