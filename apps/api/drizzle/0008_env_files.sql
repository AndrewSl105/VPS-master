CREATE TABLE `project_env_files` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`content_hash` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_env_files_path_uq` ON `project_env_files` (`project_id`,`path`);--> statement-breakpoint
DROP INDEX `env_vars_project_key_uq`;--> statement-breakpoint
ALTER TABLE `env_vars` ADD `file` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `env_vars_project_key_uq` ON `env_vars` (`project_id`,`file`,`key`);--> statement-breakpoint
DROP INDEX `env_versions_project_uq`;--> statement-breakpoint
ALTER TABLE `env_versions` ADD `file` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `env_versions_project_uq` ON `env_versions` (`project_id`,`file`,`version`);