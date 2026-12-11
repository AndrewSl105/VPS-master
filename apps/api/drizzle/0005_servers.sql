CREATE TABLE `server_join_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`server_id` text,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `server_join_tokens_token_hash_unique` ON `server_join_tokens` (`token_hash`);--> statement-breakpoint
CREATE TABLE `servers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`transport` text NOT NULL,
	`status` text DEFAULT 'onboarding' NOT NULL,
	`status_message` text,
	`host` text,
	`port` integer DEFAULT 22,
	`username` text,
	`ssh_private_key_enc` text,
	`ssh_public_key` text,
	`host_key_fingerprint` text,
	`use_sudo` integer DEFAULT false NOT NULL,
	`agent_public_key` text,
	`agent_version` text,
	`public_ipv4` text,
	`public_ipv6` text,
	`os` text,
	`arch` text,
	`docker_version` text,
	`cpu_count` integer,
	`mem_total` integer,
	`data_dir` text NOT NULL,
	`last_seen_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `servers_name_unique` ON `servers` (`name`);--> statement-breakpoint
-- The machine the panel runs on becomes node `local`; every existing project lives there.
-- data_dir is informational for local (the panel always uses its own DATA_DIR).
INSERT INTO `servers` (`id`, `name`, `transport`, `status`, `data_dir`) VALUES ('local', 'local', 'local', 'online', '/var/lib/panel');--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_container_metrics` (
	`server_id` text NOT NULL,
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
	PRIMARY KEY(`resolution`, `server_id`, `container_id`, `ts`)
);
--> statement-breakpoint
INSERT INTO `__new_container_metrics`("server_id", "ts", "resolution", "container_id", "compose_project", "service", "cpu_pct", "mem_usage", "mem_limit", "net_rx_bps", "net_tx_bps", "blk_read_bps", "blk_write_bps") SELECT 'local', "ts", "resolution", "container_id", "compose_project", "service", "cpu_pct", "mem_usage", "mem_limit", "net_rx_bps", "net_tx_bps", "blk_read_bps", "blk_write_bps" FROM `container_metrics`;--> statement-breakpoint
DROP TABLE `container_metrics`;--> statement-breakpoint
ALTER TABLE `__new_container_metrics` RENAME TO `container_metrics`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `container_metrics_project_idx` ON `container_metrics` (`server_id`,`compose_project`,`resolution`,`ts`);--> statement-breakpoint
CREATE TABLE `__new_host_metrics` (
	`server_id` text NOT NULL,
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
	PRIMARY KEY(`server_id`, `resolution`, `ts`)
);
--> statement-breakpoint
INSERT INTO `__new_host_metrics`("server_id", "ts", "resolution", "cpu_pct", "cpu_per_core", "load1", "load5", "load15", "mem_used", "mem_cached", "mem_total", "swap_used", "swap_total", "disk_root_used", "disk_root_total", "disk_docker_used", "disk_docker_total", "net_rx_bps", "net_tx_bps") SELECT 'local', "ts", "resolution", "cpu_pct", "cpu_per_core", "load1", "load5", "load15", "mem_used", "mem_cached", "mem_total", "swap_used", "swap_total", "disk_root_used", "disk_root_total", "disk_docker_used", "disk_docker_total", "net_rx_bps", "net_tx_bps" FROM `host_metrics`;--> statement-breakpoint
DROP TABLE `host_metrics`;--> statement-breakpoint
ALTER TABLE `__new_host_metrics` RENAME TO `host_metrics`;--> statement-breakpoint
ALTER TABLE `alerts` ADD `server_id` text;--> statement-breakpoint
-- Host alerts so far were about the panel's own machine.
UPDATE `alerts` SET `server_id` = 'local' WHERE `kind` IN ('disk', 'ram');--> statement-breakpoint
ALTER TABLE `cleanup_policies` ADD `server_id` text REFERENCES servers(id) ON DELETE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX `cleanup_policies_server_id_unique` ON `cleanup_policies` (`server_id`);--> statement-breakpoint
ALTER TABLE `cleanup_runs` ADD `server_id` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `server_id` text DEFAULT 'local' NOT NULL REFERENCES servers(id) ON DELETE restrict;