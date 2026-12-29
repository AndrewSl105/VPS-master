import type { AuthType } from "./schemas/project";

export interface ApiErrorBody {
  error: { code: string; message: string; issues?: { path: string; message: string }[] };
}

export interface SessionUser {
  id: string;
  email: string;
}

export interface MeResponse {
  user: SessionUser | null;
  setupRequired: boolean;
  csrfToken: string | null;
  version: string;
}

// ───────────── Projects & deployments ─────────────

/** "unknown": the project's server can't be reached right now. */
export type ProjectHealth = "live" | "building" | "failed" | "partial" | "stopped" | "new" | "unknown";

export type DeploymentStatus = "queued" | "building" | "deploying" | "live" | "failed" | "cancelled";
/** "restore": the server was rebuilt from scratch and the project is brought back (phase 9.4). */
export type DeploymentTrigger = "manual" | "webhook" | "rollback" | "env_change" | "restore";
/** "sync" only on remote servers: the commit's files are copied to the node. */
export type DeployStep = "fetch" | "sync" | "env" | "build" | "tag" | "up" | "healthcheck";

export const DEPLOY_STEPS: DeployStep[] = ["fetch", "sync", "env", "build", "tag", "up", "healthcheck"];
export const ACTIVE_DEPLOY_STATUSES: DeploymentStatus[] = ["queued", "building", "deploying"];

export interface DeploymentDto {
  id: string;
  projectId: string;
  commitSha: string | null;
  commitMessage: string | null;
  commitAuthor: string | null;
  trigger: DeploymentTrigger;
  /** restore: the commit and env of a live deployment, rebuilt (its images are gone with the server). */
  mode: "latest" | "redeploy" | "rollback" | "restore";
  status: DeploymentStatus;
  failedStep: DeployStep | null;
  rollbackOfId: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** The live deployment currently running (newest successful one). */
  current: boolean;
  /** A successful, non-current deploy whose snapshot images are still present. */
  canRollback: boolean;
}

export interface ServiceState {
  service: string;
  containerId: string;
  name: string;
  state: string; // running | exited | restarting | ...
  status: string; // docker human status, e.g. "Up 3 minutes (healthy)"
  image: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  slug: string;
  health: ProjectHealth;
  servicesRunning: number;
  servicesTotal: number;
  branch: string;
  shortSha: string | null;
  lastDeployAt: string | null; // ISO
  cpuPct: number | null;
  cpuSpark: number[];
}

export interface ProjectDto extends ProjectSummary {
  /** Server the project runs on ("local" = the panel's own machine). */
  serverId: string;
  repoUrl: string;
  repoWebUrl: string | null;
  composePath: string;
  rootDir: string;
  authType: AuthType;
  deployKeyPublic: string | null;
  autoDeploy: boolean;
  cancelQueuedOnNewTrigger: boolean;
  healthTimeoutSec: number;
  createdAt: string;
  latestDeployment: DeploymentDto | null;
  services: ServiceState[];
}

export interface TestConnectionResult {
  ok: boolean;
  commitSha?: string;
  composeFound?: boolean;
  composeServices?: string[];
  message: string;
}

/** One NDJSON line in a deployment log (also the WS message format). */
export type DeployLogEvent =
  | { t: number; type: "step"; step: DeployStep; phase: "start" }
  | { t: number; type: "step"; step: DeployStep; phase: "end"; ok: boolean; durationMs: number }
  | { t: number; type: "line"; stream: "out" | "err" | "info"; text: string }
  | { t: number; type: "status"; status: DeploymentStatus; failedStep?: DeployStep | null };

export interface GithubRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  cloneUrl: string;
  updatedAt: string;
}

export interface GithubSettings {
  connected: boolean;
  login: string | null;
}

// ───────────── Environment ─────────────

export interface EnvVarDto {
  key: string;
  /** null when the variable is secret (use /api/env/reveal). */
  value: string | null;
  isSecret: boolean;
  updatedAt: string;
}

export interface EnvGroupRef {
  id: string;
  name: string;
}

export interface EnvGroupDto extends EnvGroupRef {
  description: string | null;
  varCount: number;
  projects: { id: string; name: string; slug: string }[];
  updatedAt: string;
}

export interface EnvDto {
  vars: EnvVarDto[];
  /** Project scope only: attached groups in merge order, with their (masked) vars. */
  groups: (EnvGroupRef & { vars: EnvVarDto[] })[];
  versionCount: number;
}

/** An env file besides the main .env, named by `env_file` in the compose file. */
export interface EnvFileDto {
  /** Relative to the repository root (absolute when outside it). */
  path: string;
  /** Imported or created here: the panel writes it on every deploy. */
  managed: boolean;
  /** changed: managed, and edited on the server since the panel last read or wrote it. */
  state: "present" | "missing" | "changed" | "unknown";
  varCount: number | null;
  required: boolean;
  services: string[];
  /** Why it can't be managed. */
  blocked: string | null;
}

export interface EnvFileImportResult {
  /** false: nothing was saved, send `hash` back as confirmHash to accept `expanded`. */
  imported: boolean;
  count: number;
  /** Variables whose text in the file differs from what containers receive ($VAR expanded by Compose). */
  expanded: string[];
  hash: string;
}

export interface EnvVersionDto {
  id: string;
  version: number;
  createdAt: string;
  summary: { added: string[]; changed: string[]; removed: string[] };
}

export interface EnvDiffEntry {
  key: string;
  kind: "added" | "changed" | "removed" | "same";
  isSecret: boolean;
  /** Masked ("••••••") for secrets. */
  before: string | null;
  after: string | null;
}

export interface EnvVersionDetail extends EnvVersionDto {
  groupsBefore: EnvGroupRef[];
  groupsAfter: EnvGroupRef[];
  diff: EnvDiffEntry[];
}

// ───────────── Overview / host ─────────────

export interface HostKpi {
  cpu: { pct: number; load: [number, number, number]; spark: number[] };
  mem: { used: number; cached: number; total: number; swapUsed: number; spark: number[] };
  disk: { used: number; total: number; dockerUsed: number | null; spark: number[] };
  net: { rxBps: number; txBps: number; rxSpark: number[]; txSpark: number[] };
}

export interface OverviewResponse {
  /** true when KPIs or projects come from fixtures. */
  mock: boolean;
  server: {
    hostname: string;
    os: string;
    cpuCores: number;
    memTotal: number; // bytes
    uptimeSec: number;
    publicIp: string | null;
  };
  kpi: HostKpi;
  alerts: AlertDto[];
  projects: ProjectSummary[];
}

// ───────────── Docker management ─────────────

export interface PortDto {
  private: number;
  public: number | null;
  type: string;
  ip: string | null;
  /** public: bound to 0.0.0.0 / :: (reachable from the internet unless a firewall blocks it); local: loopback only. */
  exposure: "public" | "local" | "internal";
}

export type ContainerGroupKind = "project" | "system" | "unmanaged";

export interface ContainerDto {
  id: string;
  name: string;
  service: string | null;
  composeProject: string | null;
  /** Panel project this container belongs to, if any. */
  project: { id: string; name: string; slug: string } | null;
  group: ContainerGroupKind;
  state: string; // running | exited | restarting | paused | created | dead
  status: string; // "Up 3 minutes (healthy)"
  health: "healthy" | "unhealthy" | "starting" | null;
  image: string;
  imageId: string;
  ports: PortDto[];
  createdAt: string;
  startedAt: string | null;
  restartCount: number | null;
  cpuPct: number | null;
  memUsage: number | null;
  memLimit: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  /** System containers (panel, caddy) can't be stopped/removed from the UI. */
  protected: boolean;
}

export type ContainerAction = "start" | "stop" | "restart" | "kill" | "remove";

export interface ImageDto {
  id: string;
  tags: string[];
  size: number;
  sharedSize: number;
  createdAt: string;
  usedBy: { id: string; name: string }[];
  dangling: boolean;
  unused: boolean;
  /** `<slug>-<service>:<sha7>` tag of a panel project (rollback snapshot). */
  snapshotOf: { projectId: string; projectName: string; sha: string } | null;
  system: boolean;
}

export interface ImagesResponse {
  images: ImageDto[];
  totalSize: number;
  reclaimable: number;
}

export interface VolumeDto {
  name: string;
  driver: string;
  size: number | null;
  createdAt: string | null;
  composeProject: string | null;
  usedBy: { id: string; name: string }[];
  unused: boolean;
}

export interface NetworkDto {
  id: string;
  name: string;
  driver: string;
  scope: string;
  builtin: boolean;
  containers: { id: string; name: string; ipv4: string | null }[];
  createdAt: string;
}

export interface DiskUsageCategory {
  count: number;
  active: number;
  size: number;
  reclaimable: number;
}

export interface DiskUsageDto {
  images: DiskUsageCategory;
  containers: DiskUsageCategory;
  volumes: DiskUsageCategory;
  buildCache: DiskUsageCategory;
}

export type PruneCategory = "dangling-images" | "stopped-containers" | "build-cache" | "unused-volumes";

export interface ContainerLogLine {
  t: string | null; // RFC3339 from docker
  stream: "out" | "err";
  text: string;
}

export interface GeneralSettings {
  terminalEnabled: boolean;
  /** Root shell on the host (needs sudo mode to open and to enable). */
  hostTerminalEnabled: boolean;
  timezone: string;
}

// ───────────── Metrics ─────────────

export type MetricsRange = "1h" | "24h" | "7d" | "30d";

export interface HostSeries {
  range: MetricsRange;
  resolution: "raw" | "1m" | "15m";
  ts: number[]; // ms
  cpuPct: (number | null)[];
  load1: (number | null)[];
  memUsed: (number | null)[];
  memCached: (number | null)[];
  memTotal: number;
  diskUsed: (number | null)[];
  diskTotal: number;
  netRx: (number | null)[];
  netTx: (number | null)[];
}

export interface ContainerSeries {
  range: MetricsRange;
  resolution: "raw" | "1m" | "15m";
  ts: number[];
  services: string[];
  series: Record<string, { cpu: (number | null)[]; mem: (number | null)[]; rx: (number | null)[]; tx: (number | null)[] }>;
}

export interface TopConsumer {
  id: string;
  name: string;
  composeProject: string | null;
  service: string | null;
  image: string;
  cpuPct: number;
  memUsage: number;
  memLimit: number;
}

export interface LiveHostSample {
  t: number;
  cpuPct: number;
  load: [number, number, number];
  memUsed: number;
  memCached: number;
  memTotal: number;
  swapUsed: number;
  diskRootUsed: number;
  diskRootTotal: number;
  netRxBps: number;
  netTxBps: number;
}

// ───────────── Cleanup ─────────────

export interface CleanupPolicyDto {
  schedule: string | null;
  scheduleText: string | null;
  nextRunAt: string | null;
  timezone: string;
  danglingImages: boolean;
  keepSnapshots: number | null;
  stoppedContainersOlderThanDays: number | null;
  buildCacheOlderThanDays: number | null;
  buildCacheMaxGb: number | null;
  unusedImagesOlderThanDays: number | null;
}

export type CleanupItemKind = "image" | "snapshot" | "container" | "build_cache";

export interface CleanupItem {
  kind: CleanupItemKind;
  /** image id / tag, container id, or a build-cache summary key */
  ref: string;
  label: string;
  bytes: number;
  reason: string;
}

export interface CleanupPlan {
  items: CleanupItem[];
  totalBytes: number;
  generatedAt: string;
}

export interface CleanupRunDto {
  id: string;
  /** Server the cleanup ran on. */
  serverId: string;
  trigger: "schedule" | "manual" | "post_deploy";
  dryRun: boolean;
  startedAt: string;
  finishedAt: string | null;
  bytesReclaimed: number;
  removed: { kind: string; ref: string; bytes: number }[];
  errors: { ref: string; message: string }[];
}

// ───────────── Domains ─────────────

export type DomainStatus = "pending_dns" | "active" | "error" | "disabled";

export interface DnsCheckResult {
  hostname: string;
  ok: boolean;
  code: "ok" | "missing" | "wrong_ip" | "only_aaaa" | "aaaa_mismatch" | "lookup_failed";
  message: string;
  expected: { ipv4: string | null; ipv6: string | null };
  a: string[];
  aaaa: string[];
  /** Records the user should create. */
  required: { type: "A" | "AAAA"; name: string; value: string; optional?: boolean }[];
  checkedAt: string;
}

export interface DomainDto {
  id: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  serviceName: string;
  containerPort: number;
  hostname: string;
  url: string;
  status: DomainStatus;
  statusMessage: string | null;
  cert: "issued" | "pending" | "error";
  certIssuer: string | null;
  certExpiresAt: string | null;
  certError: string | null;
  dns: DnsCheckResult | null;
  options: {
    maxBodyMb: number | null;
    readTimeoutSec: number | null;
    writeTimeoutSec: number | null;
    redirectWww: boolean;
    wwwDnsOk: boolean;
    basicAuthUser: string | null;
  };
  monitor: {
    checkedAt: string | null;
    httpStatus: number | null;
    responseMs: number | null;
    error: string | null;
    failStreak: number;
  };
}

export interface ComposeServiceInfo {
  service: string;
  ports: number[];
}

// ───────────── Security ─────────────

export interface TwoFactorStatus {
  enabled: boolean;
  recoveryCodesLeft: number;
}

/** A passkey (Touch ID, Windows Hello, a phone or a security key) of the signed-in user. */
export interface PasskeyDto {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Self-update of the panel (git pull + rebuild on the host, see install.sh --update). */
export interface PanelUpdateStatus {
  /** The updater container is running right now. */
  running: boolean;
  version: string;
  /** Commit the panel's checkout is on (short), when readable. */
  commit: string | null;
  branch: string | null;
  /** The checkout on the host the update runs in, or why it can't. */
  repoDir: string | null;
  available: boolean;
  unavailableReason: string | null;
  last: {
    startedAt: string;
    finishedAt: string | null;
    exitCode: number | null;
    fromCommit: string | null;
    /** Last lines of the update log. */
    log: string;
  } | null;
}

export interface SessionDto {
  id: string; // short, non-secret prefix
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AuditEntryDto {
  id: string;
  at: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  ip: string | null;
  actor: string | null;
  meta: Record<string, unknown> | null;
}

// ───────────── API tokens / MCP ─────────────

export interface ApiTokenDto {
  id: string;
  name: string;
  prefix: string;
  scope: "read" | "deploy" | "admin";
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface AlertDto {
  kind: "disk" | "ram" | "domain_down" | "cert_expiring" | "domain_dns" | "server_offline";
  /** Hostname for domain alerts. */
  subject: string | null;
  /** Server the alert is about (host and server alerts); null for domain alerts. */
  serverId: string | null;
  value: number;
  message: string;
}

// ───────────── Exposure (published ports) ─────────────

export interface ExposureWarning {
  severity: "critical" | "warning";
  containerId: string;
  containerName: string;
  project: string | null;
  service: string | null;
  hostIp: string;
  publicPort: number;
  privatePort: number;
  what: string;
  advice: string;
}

export interface ExposureReport {
  warnings: ExposureWarning[];
  ufw: { available: boolean; enabled: boolean | null; rules: number | null; note: string };
}
