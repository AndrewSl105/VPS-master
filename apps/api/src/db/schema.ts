// DRAFT for review (phase 0). Drizzle ORM schema, SQLite (better-sqlite3).
// Conventions:
//  - ids: text ULIDs (sortable, generated in app code)
//  - timestamps: integer unix ms (mode "timestamp_ms")
//  - *_enc columns: AES-256-GCM ciphertext, format "v1:<iv b64>:<tag b64>:<data b64>",
//    key = PANEL_MASTER_KEY. Never returned by the API except via /api/env/reveal.
import { sql } from "drizzle-orm";
import {
  sqliteTable, text, integer, real, index, uniqueIndex, primaryKey, check,
} from "drizzle-orm/sqlite-core";

const id = () => text("id").primaryKey();
const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" }).notNull().default(sql`(unixepoch() * 1000)`);
const updatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" }).notNull().default(sql`(unixepoch() * 1000)`);

// ───────────────────────── Auth ─────────────────────────

/** Single owner account. Row count is 0 → /setup screen; ≥1 → registration closed. */
export const users = sqliteTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(), // argon2id
  totpSecretEnc: text("totp_secret_enc"), // null = 2FA off
  totpEnabledAt: integer("totp_enabled_at", { mode: "timestamp_ms" }),
  totpPendingEnc: text("totp_pending_enc"), // secret being set up, not yet confirmed
  totpLastStep: integer("totp_last_step"), // replay protection: a code is accepted once
  recoveryCodes: text("recovery_codes", { mode: "json" }).$type<string[]>(), // sha256 hashes, single use
  createdAt: createdAt(),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(), // sha256 of the cookie token (token itself never stored)
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  csrfToken: text("csrf_token").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("sessions_expires_idx").on(t.expiresAt)]);

/**
 * WebAuthn credentials (passkeys: Touch ID / Windows Hello / a security key). Sign-in and sudo mode
 * without the password; the authenticator itself checks the fingerprint (userVerification required).
 */
export const passkeys = sqliteTable("passkeys", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull().unique(), // base64url
  publicKey: text("public_key").notNull(), // base64url COSE key
  counter: integer("counter").notNull().default(0),
  transports: text("transports", { mode: "json" }).$type<string[]>(),
  name: text("name").notNull(),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
}, (t) => [index("passkeys_user_idx").on(t.userId)]);

// ───────────────────────── Servers (nodes) ─────────────────────────

/**
 * A machine the panel deploys to. `local` (id "local") = the host the panel runs on (Docker socket,
 * files and Caddy on the same machine). Secrets (`*_enc`) are encrypted with PANEL_MASTER_KEY;
 * a server's password is never stored anywhere.
 */
export const servers = sqliteTable("servers", {
  id: id(),
  name: text("name").notNull().unique(),
  transport: text("transport", { enum: ["local", "ssh", "agent"] }).notNull(),
  status: text("status", { enum: ["onboarding", "online", "offline", "error", "host_key_mismatch"] }).notNull().default("onboarding"),
  statusMessage: text("status_message"),
  // ssh
  host: text("host"),
  port: integer("port").default(22),
  username: text("username"),
  sshPrivateKeyEnc: text("ssh_private_key_enc"),
  sshPublicKey: text("ssh_public_key"),
  hostKeyFingerprint: text("host_key_fingerprint"), // SHA256:...
  useSudo: integer("use_sudo", { mode: "boolean" }).notNull().default(false),
  // agent
  agentPublicKey: text("agent_public_key"),
  agentVersion: text("agent_version"),
  // facts
  publicIpv4: text("public_ipv4"),
  publicIpv6: text("public_ipv6"),
  os: text("os"),
  arch: text("arch"),
  dockerVersion: text("docker_version"),
  cpuCount: integer("cpu_count"),
  memTotal: integer("mem_total"),
  dataDir: text("data_dir").notNull(), // /var/lib/panel for local, /var/lib/panel-node for the rest
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
  /** Rebuild requested (agent path): when the agent connects again, its projects are redeployed. */
  reprovisionAt: integer("reprovision_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** One-time agent enrollment tokens (sha256 only, TTL 1h). */
export const serverJoinTokens = sqliteTable("server_join_tokens", {
  id: id(),
  tokenHash: text("token_hash").notNull().unique(),
  serverId: text("server_id"), // set on enroll
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
});

// ───────────────────────── Projects & deploys ─────────────────────────

export const projects = sqliteTable("projects", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(), // ^[a-z0-9][a-z0-9-]{0,39}$ → compose -p <slug>; globally unique
  serverId: text("server_id").notNull().default("local").references(() => servers.id, { onDelete: "restrict" }),
  repoUrl: text("repo_url").notNull(),
  branch: text("branch").notNull().default("main"), // validated: git check-ref-format rules
  composePath: text("compose_path").notNull().default("docker-compose.yml"),
  rootDir: text("root_dir").notNull().default("."),
  authType: text("auth_type", { enum: ["public", "deploy_key", "github_token"] }).notNull(),
  deployKeyPrivateEnc: text("deploy_key_private_enc"),
  deployKeyPublic: text("deploy_key_public"),
  autoDeploy: integer("auto_deploy", { mode: "boolean" }).notNull().default(false),
  webhookSecretEnc: text("webhook_secret_enc"),
  cancelQueuedOnNewTrigger: integer("cancel_queued_on_new_trigger", { mode: "boolean" }).notNull().default(true),
  healthTimeoutSec: integer("health_timeout_sec").notNull().default(120),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const deployments = sqliteTable("deployments", {
  id: id(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  commitSha: text("commit_sha"), // null until fetched
  commitMessage: text("commit_message"),
  commitAuthor: text("commit_author"),
  trigger: text("trigger", { enum: ["manual", "webhook", "rollback", "env_change", "restore"] }).notNull(),
  mode: text("mode", { enum: ["latest", "redeploy", "rollback", "restore"] }).notNull(),
  status: text("status", {
    enum: ["queued", "building", "deploying", "live", "failed", "cancelled"],
  }).notNull().default("queued"),
  failedStep: text("failed_step"), // fetch | env | build | tag | up | healthcheck
  rollbackOfId: text("rollback_of_id"), // deployment whose images/env are reused
  envVersionId: text("env_version_id").references(() => envVersions.id, { onDelete: "set null" }), // env version at deploy time
  // encrypted JSON {key: value} of the fully resolved env (groups + project) actually written to .env;
  // used verbatim on rollback so it restores exactly what was live.
  envResolvedEnc: text("env_resolved_enc"),
  composeServices: text("compose_services", { mode: "json" }).$type<string[]>(),
  imageTags: text("image_tags", { mode: "json" }).$type<Record<string, string>>(), // service → <slug>-<svc>:<sha7>
  logPath: text("log_path"), // /var/lib/panel/projects/<slug>/logs/<id>.log (masked)
  queuedAt: createdAt(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
}, (t) => [
  index("deployments_project_idx").on(t.projectId, t.queuedAt),
  index("deployments_status_idx").on(t.status),
]);

export const domains = sqliteTable("domains", {
  id: id(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  serviceName: text("service_name").notNull(),
  containerPort: integer("container_port").notNull(),
  hostname: text("hostname").notNull().unique(),
  /**
   * pending_dns: waiting for DNS → not in the Caddy config (no ACME attempts against an unready record).
   * active: routed + certificate. error: routed, but certificate issuance keeps failing. disabled: off.
   */
  status: text("status", { enum: ["pending_dns", "active", "error", "disabled"] }).notNull().default("pending_dns"),
  statusMessage: text("status_message"),
  certStatus: text("cert_status", { enum: ["pending", "issued", "error"] }).notNull().default("pending"),
  certError: text("cert_error"),
  certIssuer: text("cert_issuer"),
  certExpiresAt: integer("cert_expires_at", { mode: "timestamp_ms" }),
  // last DNS check (public resolvers)
  dnsCheckedAt: integer("dns_checked_at", { mode: "timestamp_ms" }),
  dnsOk: integer("dns_ok", { mode: "boolean" }).notNull().default(false),
  dnsDetail: text("dns_detail", { mode: "json" }).$type<Record<string, unknown>>(),
  // route options (null/false = current default behaviour)
  maxBodyMb: real("max_body_mb"),
  readTimeoutSec: integer("read_timeout_sec"),
  writeTimeoutSec: integer("write_timeout_sec"),
  redirectWww: integer("redirect_www", { mode: "boolean" }).notNull().default(false),
  wwwDnsOk: integer("www_dns_ok", { mode: "boolean" }).notNull().default(false),
  basicAuthUser: text("basic_auth_user"),
  basicAuthHash: text("basic_auth_hash"), // bcrypt, as Caddy expects
  // availability monitor (every 5 min for active domains)
  lastCheckAt: integer("last_check_at", { mode: "timestamp_ms" }),
  lastHttpStatus: integer("last_http_status"),
  lastResponseMs: integer("last_response_ms"),
  lastCheckError: text("last_check_error"),
  failStreak: integer("fail_streak").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
});

// ───────────────────────── Environment ─────────────────────────

export const envGroups = sqliteTable("env_groups", {
  id: id(),
  name: text("name").notNull().unique(),
  description: text("description"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Many-to-many; `position` = merge order (later groups win; project vars win over all groups). */
export const projectEnvGroups = sqliteTable("project_env_groups", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  envGroupId: text("env_group_id").notNull().references(() => envGroups.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.projectId, t.envGroupId] })]);

/**
 * Env files of a project besides the main .env (e.g. server/.env) that the panel writes on deploy.
 * A file without a row here is never touched.
 */
export const projectEnvFiles = sqliteTable("project_env_files", {
  id: id(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  path: text("path").notNull(), // relative to the repository root
  /** sha256 of the content last imported or written; a different file on the server stops the deploy. Null = not on the server yet. */
  contentHash: text("content_hash"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("project_env_files_path_uq").on(t.projectId, t.path)]);

/** Belongs to exactly one of: project or env group. `file` = "" for the main .env (and groups), else projectEnvFiles.path. */
export const envVars = sqliteTable("env_vars", {
  id: id(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
  envGroupId: text("env_group_id").references(() => envGroups.id, { onDelete: "cascade" }),
  file: text("file").notNull().default(""),
  key: text("key").notNull(), // ^[A-Za-z_][A-Za-z0-9_]*$
  valueEnc: text("value_enc").notNull(), // all values encrypted, secret or not
  isSecret: integer("is_secret", { mode: "boolean" }).notNull().default(true),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex("env_vars_project_key_uq").on(t.projectId, t.file, t.key),
  uniqueIndex("env_vars_group_key_uq").on(t.envGroupId, t.key),
  check("env_vars_owner_ck", sql`(${t.projectId} IS NULL) != (${t.envGroupId} IS NULL)`),
]);

/** Full snapshot on every save (project or group scope). Used for history, diff, restore, rollback. */
export const envVersions = sqliteTable("env_versions", {
  id: id(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
  envGroupId: text("env_group_id").references(() => envGroups.id, { onDelete: "cascade" }),
  file: text("file").notNull().default(""),
  version: integer("version").notNull(), // 1,2,3… per scope and file
  // encrypted JSON: { vars: {key, value, isSecret}[], groups: string[] } — groups only for project scope
  snapshotEnc: text("snapshot_enc").notNull(),
  // non-secret summary for the history list: { added: string[], changed: string[], removed: string[] }
  changeSummary: text("change_summary", { mode: "json" }).$type<{ added: string[]; changed: string[]; removed: string[] }>(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("env_versions_project_uq").on(t.projectId, t.file, t.version),
  uniqueIndex("env_versions_group_uq").on(t.envGroupId, t.version),
]);

// ───────────────────────── Cleanup ─────────────────────────

/** projectId NULL = global policy (exactly one row). Project rows override non-null fields only. */
export const cleanupPolicies = sqliteTable("cleanup_policies", {
  id: id(),
  /** Server-level policy (between global and project). Null for global and project rows. */
  serverId: text("server_id").unique().references(() => servers.id, { onDelete: "cascade" }),
  projectId: text("project_id").unique().references(() => projects.id, { onDelete: "cascade" }),
  schedule: text("schedule"), // cron expr, evaluated in settings.timezone; null = disabled
  danglingImages: integer("dangling_images", { mode: "boolean" }),
  keepSnapshots: integer("keep_snapshots"), // N rollback images per project (default 5)
  stoppedContainersOlderThanDays: integer("stopped_containers_older_than_days"),
  buildCacheOlderThanDays: integer("build_cache_older_than_days"),
  buildCacheMaxGb: real("build_cache_max_gb"),
  unusedImagesOlderThanDays: integer("unused_images_older_than_days"),
  updatedAt: updatedAt(),
}); // volumes intentionally absent: never auto-removed

export const cleanupRuns = sqliteTable("cleanup_runs", {
  id: id(),
  serverId: text("server_id").notNull().default("local"),
  trigger: text("trigger", { enum: ["schedule", "manual", "post_deploy"] }).notNull(),
  dryRun: integer("dry_run", { mode: "boolean" }).notNull(),
  startedAt: createdAt(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  bytesReclaimed: integer("bytes_reclaimed").notNull().default(0),
  removed: text("removed", { mode: "json" }).$type<{ kind: string; ref: string; bytes: number }[]>(),
  errors: text("errors", { mode: "json" }).$type<{ ref: string; message: string }[]>(),
}, (t) => [index("cleanup_runs_started_idx").on(t.startedAt)]);

// ───────────────────────── Metrics ─────────────────────────
// resolution: raw (5s host / 10s container, kept 1h) → 1m (24h) → 15m (30d). Rollup job every minute.

export const hostMetrics = sqliteTable("host_metrics", {
  serverId: text("server_id").notNull(),
  ts: integer("ts").notNull(), // unix ms, bucket start for aggregates
  resolution: text("resolution", { enum: ["raw", "1m", "15m"] }).notNull(),
  cpuPct: real("cpu_pct").notNull(),
  cpuPerCore: text("cpu_per_core", { mode: "json" }).$type<number[]>(),
  load1: real("load1"), load5: real("load5"), load15: real("load15"),
  memUsed: integer("mem_used").notNull(), memCached: integer("mem_cached"), memTotal: integer("mem_total").notNull(),
  swapUsed: integer("swap_used"), swapTotal: integer("swap_total"),
  diskRootUsed: integer("disk_root_used"), diskRootTotal: integer("disk_root_total"),
  diskDockerUsed: integer("disk_docker_used"), diskDockerTotal: integer("disk_docker_total"),
  netRxBps: real("net_rx_bps"), netTxBps: real("net_tx_bps"),
}, (t) => [primaryKey({ columns: [t.serverId, t.resolution, t.ts] })]);

export const containerMetrics = sqliteTable("container_metrics", {
  serverId: text("server_id").notNull(),
  ts: integer("ts").notNull(),
  resolution: text("resolution", { enum: ["raw", "1m", "15m"] }).notNull(),
  containerId: text("container_id").notNull(),
  // denormalized so history survives container recreation
  composeProject: text("compose_project"), // = project slug, null for unmanaged
  service: text("service"),
  cpuPct: real("cpu_pct").notNull(),
  memUsage: integer("mem_usage").notNull(), memLimit: integer("mem_limit"),
  netRxBps: real("net_rx_bps"), netTxBps: real("net_tx_bps"),
  blkReadBps: real("blk_read_bps"), blkWriteBps: real("blk_write_bps"),
}, (t) => [
  primaryKey({ columns: [t.resolution, t.serverId, t.containerId, t.ts] }),
  index("container_metrics_project_idx").on(t.serverId, t.composeProject, t.resolution, t.ts),
]);

/** Threshold alerts (disk > 85%, RAM > 90% for > 5 min). Open while resolvedAt is null. */
export const alerts = sqliteTable("alerts", {
  id: id(),
  kind: text("kind", { enum: ["disk", "ram", "domain_down", "cert_expiring", "domain_dns", "server_offline"] }).notNull(),
  /** Server the alert is about (null for domain alerts). */
  serverId: text("server_id"),
  /** What the alert is about (hostname for domain alerts). */
  subject: text("subject"),
  value: real("value").notNull(),
  startedAt: createdAt(),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
});

// ───────────────────────── Settings & audit ─────────────────────────

/** key-value. Secret values (github_token) go through valueEnc; plain ones through value. */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(), // github_token | acme_email | timezone | panel_domain | terminal_enabled | …
  value: text("value", { mode: "json" }),
  valueEnc: text("value_enc"),
  updatedAt: updatedAt(),
});

export const auditLog = sqliteTable("audit_log", {
  id: id(),
  at: createdAt(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  ip: text("ip"),
  action: text("action").notNull(), // deploy | rollback | env.update | env.reveal | container.stop | cleanup.run | login | …
  targetType: text("target_type"), // project | container | image | volume | env_group | domain | settings
  targetId: text("target_id"),
  meta: text("meta", { mode: "json" }).$type<Record<string, unknown>>(), // never contains secret values
}, (t) => [index("audit_at_idx").on(t.at)]);

// ───────────── API tokens (MCP / automation) ─────────────

export const apiTokens = sqliteTable("api_tokens", {
  id: id(),
  name: text("name").notNull(),
  /** sha256 of the full token; the token itself is shown once at creation. */
  tokenHash: text("token_hash").notNull().unique(),
  /** First characters, shown in the UI to tell tokens apart. */
  prefix: text("prefix").notNull(),
  scope: text("scope", { enum: ["read", "deploy", "admin"] }).notNull(),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
});

// ───────────── Backups ─────────────
// Project data (volumes, databases, ./data) is backed up ON THE NODE by restic straight to S3; it never
// passes through the panel. The panel only orchestrates, and backs up its own state (panel.db +
// .env.panel), encrypted with the backup key (age; the panel keeps only the public recipient).

/** What to back up for a project, when, and how long to keep it. */
export const backupPolicies = sqliteTable("backup_policies", {
  projectId: text("project_id").primaryKey().references(() => projects.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  schedule: text("schedule"), // cron, evaluated in settings.timezone
  /** "volume:<name>" | "files" | "postgres:<service>" */
  targets: text("targets", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
  keepDaily: integer("keep_daily").notNull().default(7),
  keepWeekly: integer("keep_weekly").notNull().default(4),
  keepMonthly: integer("keep_monthly").notNull().default(6),
  updatedAt: updatedAt(),
});

export const backupRuns = sqliteTable("backup_runs", {
  id: id(),
  kind: text("kind", { enum: ["panel", "project", "restore"] }).notNull(),
  projectId: text("project_id"),
  serverId: text("server_id"),
  trigger: text("trigger", { enum: ["schedule", "manual"] }).notNull(),
  status: text("status", { enum: ["running", "ok", "failed"] }).notNull().default("running"),
  startedAt: createdAt(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  /** Bytes uploaded (panel) or added to the repository (restic). */
  bytes: integer("bytes"),
  /** Panel backups: the S3 object key. */
  objectKey: text("object_key"),
  /** Project backups: one entry per target. */
  results: text("results", { mode: "json" }).$type<{ target: string; snapshotId?: string; bytesAdded?: number; error?: string }[]>(),
  /** Masked log lines. */
  log: text("log"),
  error: text("error"),
}, (t) => [index("backup_runs_started_idx").on(t.startedAt)]);
