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
--> statement-breakpoint
CREATE UNIQUE INDEX `vault_items_item_id_unique` ON `vault_items` (`item_id`);
