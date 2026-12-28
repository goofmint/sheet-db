CREATE TABLE `cache_rows` (
	`sheet_name` text NOT NULL,
	`object_id` text NOT NULL,
	`row_number` integer NOT NULL,
	`data` text NOT NULL,
	`public_read` integer DEFAULT false NOT NULL,
	`public_update` integer DEFAULT false NOT NULL,
	`public_delete` integer DEFAULT false NOT NULL,
	`users_read` text DEFAULT '[]' NOT NULL,
	`users_update` text DEFAULT '[]' NOT NULL,
	`users_delete` text DEFAULT '[]' NOT NULL,
	`groups_read` text DEFAULT '[]' NOT NULL,
	`groups_update` text DEFAULT '[]' NOT NULL,
	`groups_delete` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`sheet_name`, `object_id`)
);
--> statement-breakpoint
CREATE INDEX `cache_rows_sheet_row` ON `cache_rows` (`sheet_name`,`row_number`);--> statement-breakpoint
CREATE INDEX `cache_rows_sheet_updated` ON `cache_rows` (`sheet_name`,`updated_at`);--> statement-breakpoint
CREATE TABLE `cache_sheets` (
	`sheet_name` text PRIMARY KEY NOT NULL,
	`columns` text NOT NULL,
	`row_count` integer NOT NULL,
	`fetched_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`refresh_started_at` integer
);
--> statement-breakpoint
CREATE TABLE `configs` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `email_tokens` (
	`token` text PRIMARY KEY NOT NULL,
	`user_object_id` text NOT NULL,
	`kind` text NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT "email_tokens_kind" CHECK("email_tokens"."kind" IN ('reset', 'verify'))
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`token` text PRIMARY KEY NOT NULL,
	`user_object_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sessions_user` ON `sessions` (`user_object_id`);