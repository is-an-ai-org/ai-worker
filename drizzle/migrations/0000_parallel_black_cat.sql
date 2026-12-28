CREATE TABLE `ai_global_usage` (
	`date_utc` text PRIMARY KEY NOT NULL,
	`count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ai_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`events_json` text,
	`snapshot_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `ai_projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_ai_messages_project_id` ON `ai_messages` (`project_id`);--> statement-breakpoint
CREATE INDEX `idx_ai_messages_project_seq` ON `ai_messages` (`project_id`,`seq`);--> statement-breakpoint
CREATE TABLE `ai_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`subdomain` text NOT NULL,
	`draft_files_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ai_projects_subdomain_unique` ON `ai_projects` (`subdomain`);--> statement-breakpoint
CREATE INDEX `idx_ai_projects_owner_id` ON `ai_projects` (`owner_id`);--> statement-breakpoint
CREATE TABLE `ai_usage` (
	`owner_id` text NOT NULL,
	`date_utc` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`owner_id`, `date_utc`)
);
