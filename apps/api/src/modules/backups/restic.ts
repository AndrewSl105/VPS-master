import type Docker from "dockerode";
import type { BackupTargetDto, SnapshotDto } from "@panel/shared";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "../../lib/docker";
import type { NodeTransport } from "../../nodes/types";

/**
 * Project backups run ON THE NODE: a throwaway `restic` container reads the volume / project directory
 * / database dump there and writes it straight to S3 (incremental, encrypted with the restic repository
 * password). The panel only starts containers and reads their JSON summaries: no project data passes
 * through it or is stored on it.
 */
export const RESTIC_IMAGE = "restic/restic:0.17.3";
const BACKUP_ROLE = { "panel.managed": "system", "panel.role": "backup" };

/** Images whose data is backed up as a dump (pg_dumpall), not as live files. */
export const POSTGRES_IMAGE = /(^|\/)(postgres|postgis|timescaledb(-ha)?|pgvector)(:|@|$)/i;

export interface ResticRepo {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  password: string;
}

/** One restic repository per server: s3:<endpoint>/<bucket>/<prefix>/restic/<serverId>. */
export function repositoryUrl(r: Pick<ResticRepo, "endpoint" | "bucket" | "prefix">, serverId: string): string {
  const parts = [r.bucket, r.prefix, "restic", serverId].filter(Boolean).join("/");
  return `s3:${r.endpoint.replace(/\/+$/, "")}/${parts}`;
}

/** Container path a target is mounted at (also what restic records as the snapshot path). */
export const mountPoint = (target: string) => `/backup/${target.replace(":", "-")}`;

export interface ResticContext {
  node: NodeTransport;
  serverId: string;
  slug: string;
  repo: ResticRepo;
  /** Directory on the node for short-lived env files (0600, deleted afterwards). */
  scratchDir: string;
  /** Unique id for temp names. */
  runId: string;
  onLine?: (line: string, stream: "out" | "err") => void;
  signal?: AbortSignal;
}

export class ResticError extends Error {}

/** Every secret of a context, for masking logs. */
export const secretsOf = (ctx: ResticContext) => [ctx.repo.secretAccessKey, ctx.repo.password, ctx.repo.accessKeyId];

const envLine = (k: string, v: string) => {
  if (/[\r\n]/.test(v)) throw new ResticError(`${k} contains a line break`);
  return `${k}=${v}`;
};

/**
 * Write a docker --env-file on the node (secrets never appear in command lines, process lists or
 * logs), run fn, delete the file.
 */
async function withEnvFile<T>(ctx: ResticContext, name: string, vars: Record<string, string>, fn: (file: string) => Promise<T>): Promise<T> {
  const file = `${ctx.scratchDir}/${ctx.runId}-${name}.env`;
  await ctx.node.fs.mkdirp(ctx.scratchDir, 0o700);
  await ctx.node.fs.writeFile(file, Object.entries(vars).map(([k, v]) => envLine(k, v)).join("\n") + "\n", 0o600);
  try {
    return await fn(file);
  } finally {
    await ctx.node.fs.rm(file).catch(() => undefined);
  }
}

const resticEnv = (ctx: ResticContext) => ({
  RESTIC_REPOSITORY: repositoryUrl(ctx.repo, ctx.serverId),
  RESTIC_PASSWORD: ctx.repo.password,
  AWS_ACCESS_KEY_ID: ctx.repo.accessKeyId,
  AWS_SECRET_ACCESS_KEY: ctx.repo.secretAccessKey,
  AWS_DEFAULT_REGION: ctx.repo.region,
});

const labels = () => Object.entries(BACKUP_ROLE).flatMap(([k, v]) => ["--label", `${k}=${v}`]);

/** `docker run --rm … restic/restic <args>` on the node. */
async function restic(ctx: ResticContext, envFile: string, mounts: string[], args: string[], opts: { timeoutMs?: number } = {}) {
  const lookup = ctx.repo.pathStyle ? "path" : "dns";
  const full = [
    "run", "--rm", ...labels(), "--env-file", envFile,
    // Repository index cache on the node, kept between runs (otherwise every run re-reads the index).
    "-v", "panel-restic-cache:/root/.cache/restic",
    ...mounts.flatMap((m) => ["-v", m]),
    RESTIC_IMAGE, "-o", `s3.bucket-lookup=${lookup}`, "-o", `s3.region=${ctx.repo.region}`, ...args,
  ];
  return ctx.node.exec("docker", full, { onLine: ctx.onLine, signal: ctx.signal, timeoutMs: opts.timeoutMs ?? 6 * 60 * 60_000 });
}

const fail = (what: string, r: { code: number; stderr: string; stdout: string }) =>
  new ResticError(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);

/** Create the server's repository the first time. */
export async function ensureRepository(ctx: ResticContext, envFile: string) {
  const r = await restic(ctx, envFile, [], ["cat", "config"], { timeoutMs: 120_000 });
  if (r.code === 0) return;
  if (/Is there a repository|repository does not exist|unable to open config|config file does not exist|key does not exist/i.test(r.stderr)) {
    ctx.onLine?.("Creating the restic repository for this server", "out");
    const init = await restic(ctx, envFile, [], ["init"], { timeoutMs: 120_000 });
    if (init.code !== 0) throw fail("restic init", init);
    return;
  }
  throw fail("Opening the restic repository", r);
}

/** Last JSON summary line of `restic backup --json`. */
export function parseBackupSummary(stdout: string): { snapshotId: string; bytesAdded: number } | null {
  for (const line of stdout.trim().split("\n").reverse()) {
    try {
      const j = JSON.parse(line) as { message_type?: string; snapshot_id?: string; data_added?: number };
      if (j.message_type === "summary" && j.snapshot_id) return { snapshotId: j.snapshot_id, bytesAdded: j.data_added ?? 0 };
    } catch {
      /* not JSON */
    }
  }
  return null;
}

/** Back up one mount (already prepared) with tags project/target. */
async function backupMount(ctx: ResticContext, envFile: string, target: string, mount: string) {
  const r = await restic(ctx, envFile, [mount], [
    "backup", mountPoint(target), "--json", "--quiet", "--host", ctx.serverId,
    "--tag", `project=${ctx.slug}`, "--tag", `target=${target}`,
  ]);
  if (r.code !== 0) throw fail(`Backing up ${target}`, r);
  const sum = parseBackupSummary(r.stdout);
  if (!sum) throw new ResticError(`restic did not report a snapshot for ${target}`);
  return sum;
}

export interface PostgresInfo {
  containerId: string;
  image: string;
  user: string;
  password: string;
}

/**
 * Database dump on the node: pg_dumpall runs in a throwaway container of the same image (same client
 * version), on the database container's network, into a temporary volume; restic then backs up that
 * volume. The live data files are never copied.
 */
export async function backupPostgres(ctx: ResticContext, envFile: string, target: string, pg: PostgresInfo) {
  const vol = `panel-backup-${ctx.runId}-${target.replace(/[^a-z0-9]/gi, "-")}`.toLowerCase();
  const created = await ctx.node.exec("docker", ["volume", "create", "--label", "panel.managed=system", vol], { timeoutMs: 60_000 });
  if (created.code !== 0) throw fail("Creating a volume for the dump", created);
  try {
    await withEnvFile(ctx, "pg", { PGUSER: pg.user, PGPASSWORD: pg.password }, async (pgEnv) => {
      const r = await ctx.node.exec(
        "docker",
        [
          "run", "--rm", ...labels(), "--network", `container:${pg.containerId}`, "--env-file", pgEnv, "-v", `${vol}:/dump`,
          "--entrypoint", "sh", pg.image, "-c", 'pg_dumpall -h 127.0.0.1 -U "$PGUSER" -f /dump/dumpall.sql',
        ],
        { onLine: ctx.onLine, signal: ctx.signal, timeoutMs: 6 * 60 * 60_000 },
      );
      if (r.code !== 0) throw fail("pg_dumpall", r);
    });
    return await backupMount(ctx, envFile, target, `${vol}:${mountPoint(target)}:ro`);
  } finally {
    await ctx.node.exec("docker", ["volume", "rm", "-f", vol], { timeoutMs: 60_000 }).catch(() => undefined);
  }
}

export interface RunTargetsInput {
  targets: string[];
  /** Project directory on the node (for "files"). */
  filesDir: string;
  postgres: Record<string, PostgresInfo>;
  keep: { daily: number; weekly: number; monthly: number };
}

export interface TargetResult {
  target: string;
  snapshotId?: string;
  bytesAdded?: number;
  error?: string;
}

/**
 * A restore request must name a snapshot of THIS project with THIS target, and the target must belong to
 * the project (the repository is shared by every project of the server).
 */
export function assertRestorable(snapshots: SnapshotDto[], discovered: BackupTargetDto[], snapshotId: string, target: string) {
  const snap = snapshots.find((s) => s.id === snapshotId || s.shortId === snapshotId || s.id.startsWith(snapshotId));
  if (!snap) throw new ResticError("That snapshot doesn't belong to this project");
  if (snap.target !== target) throw new ResticError(`That snapshot holds ${snap.target}, not ${target}`);
  if (!discovered.some((t) => t.target === target)) throw new ResticError(`${target} is not part of this project now`);
}

/** Dump / restore volumes left behind by a run that crashed (the server's lane is ours now). */
async function removeLeftoverVolumes(ctx: ResticContext) {
  const r = await ctx.node.exec("docker", ["volume", "ls", "-q", "--filter", "label=panel.managed=system", "--filter", "name=panel-"], { timeoutMs: 60_000 });
  const stale = r.stdout.split("\n").filter((v) => /^panel-(backup|restore)-/.test(v.trim()));
  for (const v of stale) await ctx.node.exec("docker", ["volume", "rm", "-f", v.trim()], { timeoutMs: 60_000 });
  if (stale.length) ctx.onLine?.(`Removed ${stale.length} leftover dump volume(s) from an interrupted run`, "out");
}

/** Back up every target, then apply the retention policy (forget --prune) and check the repository. */
export async function runBackup(ctx: ResticContext, input: RunTargetsInput): Promise<TargetResult[]> {
  await removeLeftoverVolumes(ctx);
  return withEnvFile(ctx, "restic", resticEnv(ctx), async (envFile) => {
    await ensureRepository(ctx, envFile);
    const results: TargetResult[] = [];
    for (const target of input.targets) {
      if (ctx.signal?.aborted) break;
      try {
        let sum;
        if (target === "files") sum = await backupMount(ctx, envFile, target, `${input.filesDir}:${mountPoint(target)}:ro`);
        else if (target.startsWith("volume:")) sum = await backupMount(ctx, envFile, target, `${target.slice(7)}:${mountPoint(target)}:ro`);
        else {
          const pg = input.postgres[target.slice("postgres:".length)];
          if (!pg) throw new ResticError(`No running container for ${target}`);
          sum = await backupPostgres(ctx, envFile, target, pg);
        }
        results.push({ target, ...sum });
        ctx.onLine?.(`${target}: snapshot ${sum.snapshotId.slice(0, 8)}, ${sum.bytesAdded} new bytes`, "out");
      } catch (err) {
        results.push({ target, error: (err as Error).message });
        ctx.onLine?.(`${target}: ${(err as Error).message}`, "err");
      }
    }
    const { daily, weekly, monthly } = input.keep;
    if (daily + weekly + monthly > 0) {
      const f = await restic(ctx, envFile, [], [
        "forget", "--quiet", "--host", ctx.serverId, "--tag", `project=${ctx.slug}`, "--group-by", "tags",
        ...(daily ? ["--keep-daily", String(daily)] : []),
        ...(weekly ? ["--keep-weekly", String(weekly)] : []),
        ...(monthly ? ["--keep-monthly", String(monthly)] : []),
        "--prune",
      ]);
      if (f.code !== 0) throw fail("restic forget --prune", f);
    }
    const c = await restic(ctx, envFile, [], ["check"], { timeoutMs: 2 * 60 * 60_000 });
    if (c.code !== 0) throw fail("restic check", c);
    ctx.onLine?.("Repository checked", "out");
    return results;
  });
}

/** Snapshots of a project in its server's repository (metadata only). */
export async function listSnapshots(ctx: ResticContext): Promise<SnapshotDto[]> {
  return withEnvFile(ctx, "restic", resticEnv(ctx), async (envFile) => {
    const r = await restic(ctx, envFile, [], ["snapshots", "--json", "--host", ctx.serverId, "--tag", `project=${ctx.slug}`], { timeoutMs: 120_000 });
    if (r.code !== 0) {
      if (/Is there a repository|repository does not exist|unable to open config/i.test(r.stderr)) return [];
      throw fail("restic snapshots", r);
    }
    const list = JSON.parse(r.stdout || "[]") as { id: string; short_id: string; time: string; tags?: string[]; hostname: string }[];
    return list
      .map((s) => ({
        id: s.id,
        shortId: s.short_id,
        time: s.time,
        host: s.hostname,
        target: (s.tags ?? []).find((t) => t.startsWith("target="))?.slice("target=".length) ?? "?",
      }))
      .sort((a, b) => b.time.localeCompare(a.time));
  });
}

/**
 * Restore a snapshot on the node. Volumes: replaced by the snapshot (`--delete`), with the containers
 * using them stopped meanwhile (the caller stops/starts them). Files: written over the project
 * directory. Postgres: the dump is restored into a temporary volume and fed to psql.
 */
export async function restoreSnapshot(ctx: ResticContext, snapshotId: string, target: string, input: { filesDir: string; postgres?: PostgresInfo }) {
  return withEnvFile(ctx, "restic", resticEnv(ctx), async (envFile) => {
    const point = mountPoint(target);
    const restore = (mount: string, extra: string[] = []) => restic(ctx, envFile, [mount], ["restore", snapshotId, "--target", "/", "--include", point, ...extra]);
    if (target === "files") {
      const r = await restore(`${input.filesDir}:${point}`);
      if (r.code !== 0) throw fail("restic restore", r);
      return;
    }
    if (target.startsWith("volume:")) {
      const r = await restore(`${target.slice(7)}:${point}`, ["--delete"]);
      if (r.code !== 0) throw fail("restic restore", r);
      return;
    }
    const pg = input.postgres;
    if (!pg) throw new ResticError(`The database container of ${target} must be running to restore into it`);
    const vol = `panel-restore-${ctx.runId}`.toLowerCase();
    await ctx.node.exec("docker", ["volume", "create", "--label", "panel.managed=system", vol], { timeoutMs: 60_000 });
    try {
      const r = await restore(`${vol}:${point}`);
      if (r.code !== 0) throw fail("restic restore", r);
      await withEnvFile(ctx, "pg", { PGUSER: pg.user, PGPASSWORD: pg.password }, async (pgEnv) => {
        const p = await ctx.node.exec(
          "docker",
          [
            "run", "--rm", ...labels(), "--network", `container:${pg.containerId}`, "--env-file", pgEnv, "-v", `${vol}:/dump:ro`,
            "--entrypoint", "sh", pg.image, "-c", 'psql -h 127.0.0.1 -U "$PGUSER" -d postgres -q -f /dump/dumpall.sql',
          ],
          { onLine: ctx.onLine, signal: ctx.signal, timeoutMs: 6 * 60 * 60_000 },
        );
        if (p.code !== 0) throw fail("psql", p);
      });
    } finally {
      await ctx.node.exec("docker", ["volume", "rm", "-f", vol], { timeoutMs: 60_000 }).catch(() => undefined);
    }
  });
}

// ───────────── What a project can back up ─────────────

/** Volumes, the project directory and Postgres services of a project, from its containers. */
export function discoverTargets(containers: Docker.ContainerInfo[]): BackupTargetDto[] {
  const out: BackupTargetDto[] = [{ target: "files", kind: "files", label: "Project files (./data, uploads…)", note: null }];
  const pgVolumes = new Set<string>();
  for (const c of containers) {
    if (!POSTGRES_IMAGE.test(c.Image)) continue;
    const svc = c.Labels?.[COMPOSE_SERVICE_LABEL] ?? c.Id.slice(0, 12);
    out.push({
      target: `postgres:${svc}`,
      kind: "postgres",
      label: `PostgreSQL "${svc}" (pg_dumpall)`,
      note: "Dumped with pg_dumpall, not copied as live files. Uses the container's POSTGRES_USER / POSTGRES_PASSWORD (POSTGRES_PASSWORD_FILE isn't read).",
    });
    for (const m of c.Mounts ?? []) if (m.Type === "volume" && m.Name) pgVolumes.add(m.Name);
  }
  const seen = new Set<string>();
  for (const c of containers) {
    for (const m of c.Mounts ?? []) {
      if (m.Type !== "volume" || !m.Name || seen.has(m.Name)) continue;
      seen.add(m.Name);
      const isPg = pgVolumes.has(m.Name);
      out.push({
        target: `volume:${m.Name}`,
        kind: "volume",
        label: `Volume ${m.Name}`,
        note: isPg ? "Holds a live PostgreSQL data directory: back up the database dump instead" : null,
      });
    }
  }
  return out;
}

/** Credentials of a Postgres container (from its env). */
export function postgresInfo(info: Docker.ContainerInspectInfo): PostgresInfo {
  const env = Object.fromEntries((info.Config.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  return { containerId: info.Id, image: info.Config.Image, user: env.POSTGRES_USER || "postgres", password: env.POSTGRES_PASSWORD ?? "" };
}

export { COMPOSE_PROJECT_LABEL };
