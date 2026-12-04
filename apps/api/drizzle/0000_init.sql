CREATE TABLE `alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`value` real NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`resolved_at` integer
);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`user_id` text,
	`ip` text,
	`action` text NOT NULL,
	`target_type` text,
	`target_id` text,
	`meta` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `audit_at_idx` ON `audit_log` (`created_at`);--> statement-breakpoint
CREATE TABLE `cleanup_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`schedule` text,
	`dangling_images` integer,
	`keep_snapshots` integer,
	`stopped_containers_older_than_days` integer,
	`build_cache_older_than_days` integer,
	`build_cache_max_gb` real,
	`unused_images_older_than_days` integer,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cleanup_policies_project_id_unique` ON `cleanup_policies` (`project_id`);--> statement-breakpoint
CREATE TABLE `cleanup_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`trigger` text NOT NULL,
	`dry_run` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer,
	`bytes_reclaimed` integer DEFAULT 0 NOT NULL,
	`removed` text,
	`errors` text
);
--> statement-breakpoint
CREATE INDEX `cleanup_runs_started_idx` ON `cleanup_runs` (`created_at`);--> statement-breakpoint
CREATE TABLE `container_metrics` (
	`ts` integer NOT NULL,
	`resolution` text NOT NULL,
	`container_id` text NOT NULL,
	`compose_project` text,
	`service` text,
	`cpu_pct` real NOT NULL,
	`mem_usage` integer NOT NULL,
	`mem_limit` integer,
	`net_rx_bps` real,
	`net_tx_bps` real,
	`blk_read_bps` real,
	`blk_write_bps` real,
	PRIMARY KEY(`resolution`, `container_id`, `ts`)
);
--> statement-breakpoint
CREATE INDEX `container_metrics_project_idx` ON `container_metrics` (`compose_project`,`resolution`,`ts`);--> statement-breakpoint
CREATE TABLE `deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`commit_sha` text,
	`commit_message` text,
	`commit_author` text,
	`trigger` text NOT NULL,
	`mode` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`failed_step` text,
	`rollback_of_id` text,
	`env_version_id` text,
	`image_tags` text,
	`log_path` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`env_version_id`) REFERENCES `env_versions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `deployments_project_idx` ON `deployments` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `deployments_status_idx` ON `deployments` (`status`);--> statement-breakpoint
CREATE TABLE `domains` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`service_name` text NOT NULL,
	`container_port` integer NOT NULL,
	`hostname` text NOT NULL,
	`cert_status` text DEFAULT 'pending' NOT NULL,
	`cert_error` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domains_hostname_unique` ON `domains` (`hostname`);--> statement-breakpoint
CREATE TABLE `env_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `env_groups_name_unique` ON `env_groups` (`name`);--> statement-breakpoint
CREATE TABLE `env_vars` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`env_group_id` text,
	`key` text NOT NULL,
	`value_enc` text NOT NULL,
	`is_secret` integer DEFAULT true NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`env_group_id`) REFERENCES `env_groups`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "env_vars_owner_ck" CHECK(("env_vars"."project_id" IS NULL) != ("env_vars"."env_group_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `env_vars_project_key_uq` ON `env_vars` (`project_id`,`key`);--> statement-breakpoint
CREATE UNIQUE INDEX `env_vars_group_key_uq` ON `env_vars` (`env_group_id`,`key`);--> statement-breakpoint
CREATE TABLE `env_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`env_group_id` text,
	`version` integer NOT NULL,
	`snapshot_enc` text NOT NULL,
	`change_summary` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`env_group_id`) REFERENCES `env_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `env_versions_project_uq` ON `env_versions` (`project_id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `env_versions_group_uq` ON `env_versions` (`env_group_id`,`version`);--> statement-breakpoint
CREATE TABLE `host_metrics` (
	`ts` integer NOT NULL,
	`resolution` text NOT NULL,
	`cpu_pct` real NOT NULL,
	`cpu_per_core` text,
	`load1` real,
	`load5` real,
	`load15` real,
	`mem_used` integer NOT NULL,
	`mem_cached` integer,
	`mem_total` integer NOT NULL,
	`swap_used` integer,
	`swap_total` integer,
	`disk_root_used` integer,
	`disk_root_total` integer,
	`disk_docker_used` integer,
	`disk_docker_total` integer,
	`net_rx_bps` real,
	`net_tx_bps` real,
	PRIMARY KEY(`resolution`, `ts`)
);
--> statement-breakpoint
CREATE TABLE `project_env_groups` (
	`project_id` text NOT NULL,
	`env_group_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`project_id`, `env_group_id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`env_group_id`) REFERENCES `env_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`repo_url` text NOT NULL,
	`branch` text DEFAULT 'main' NOT NULL,
	`compose_path` text DEFAULT 'docker-compose.yml' NOT NULL,
	`root_dir` text DEFAULT '.' NOT NULL,
	`auth_type` text NOT NULL,
	`deploy_key_private_enc` text,
	`deploy_key_public` text,
	`auto_deploy` integer DEFAULT false NOT NULL,
	`webhook_secret_enc` text,
	`cancel_queued_on_new_trigger` integer DEFAULT true NOT NULL,
	`health_timeout_sec` integer DEFAULT 120 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_slug_unique` ON `projects` (`slug`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`csrf_token` text NOT NULL,
	`ip` text,
	`user_agent` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_expires_idx` ON `sessions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text,
	`value_enc` text,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`password_hash` text NOT NULL,
	`totp_secret_enc` text,
	`totp_enabled_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);