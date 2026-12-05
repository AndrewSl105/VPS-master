ALTER TABLE `alerts` ADD `subject` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `status` text DEFAULT 'pending_dns' NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `status_message` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `cert_issuer` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `cert_expires_at` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `dns_checked_at` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `dns_ok` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `dns_detail` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `max_body_mb` real;--> statement-breakpoint
ALTER TABLE `domains` ADD `read_timeout_sec` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `write_timeout_sec` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `redirect_www` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `www_dns_ok` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `basic_auth_user` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `basic_auth_hash` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `last_check_at` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `last_http_status` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `last_response_ms` integer;--> statement-breakpoint
ALTER TABLE `domains` ADD `last_check_error` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `fail_streak` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `domains` ADD `updated_at` integer;--> statement-breakpoint
-- Domains that existed before 0.10 were already routed: keep them live.
UPDATE `domains` SET `status` = 'active', `dns_ok` = 1;
