CREATE TABLE `logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` integer NOT NULL,
	`level` text NOT NULL,
	`event` text NOT NULL,
	`request_id` text,
	`fields` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `logs_ts` ON `logs` (`ts`);--> statement-breakpoint
CREATE INDEX `logs_level_ts` ON `logs` (`level`,`ts`);