import { desc, eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { projectBackupPolicySchema, restoreSnapshotSchema, type BackupRunDto, type BackupTargetDto, type ProjectBackupPolicy, type SnapshotDto } from "@panel/shared";
import { db } from "../../db/client";
import { backupPolicies, backupRuns, projects } from "../../db/schema";
import { COMPOSE_PROJECT_LABEL, dockerOf, invalidateContainerCache } from "../../lib/docker";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { projectPaths } from "../../lib/paths";
import { nodes } from "../../nodes/registry";
import { maskText } from "../deploy/log";
import { getProject } from "../projects/service";
import { backupPanel, prunePanelBackups } from "./panel";
import {
  discoverTargets,
  assertRestorable,
  listSnapshots,
  postgresInfo,
  restoreSnapshot as resticRestore,
  runBackup,
  secretsOf,
  type PostgresInfo,
  type ResticContext,
} from "./restic";
import { backupRecipient, backupSettings, resticPassword, storageConfig } from "./settings";

const MAX_LOG = 200_000;

// ───────────── Runs ─────────────

export function runDto(r: typeof backupRuns.$inferSelect): BackupRunDto {
  return {
    id: r.id,
    kind: r.kind,
    projectId: r.projectId,
    serverId: r.serverId,
    trigger: r.trigger,
    status: r.status,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    bytes: r.bytes,
    objectKey: r.objectKey,
    results: r.results ?? [],
    log: r.log,
    error: r.error,
  };
}

export function listRuns(opts: { projectId?: string; kind?: "panel" | "project" | "restore"; limit?: number } = {}): BackupRunDto[] {
  const rows = db.select().from(backupRuns).orderBy(desc(backupRuns.startedAt)).limit(500).all();
  return rows
    .filter((r) => (!opts.projectId || r.projectId === opts.projectId) && (!opts.kind || r.kind === opts.kind))
    .slice(0, opts.limit ?? 50)
    .map(runDto);
}

/** A run row with a masked, bounded log. */
class Run {
  readonly id = ulid();
  private lines: string[] = [];
  private secrets: string[] = [];

  constructor(init: { kind: "panel" | "project" | "restore"; trigger: "schedule" | "manual"; projectId?: string; serverId?: string }) {
    db.insert(backupRuns).values({ id: this.id, ...init, status: "running" }).run();
  }

  mask(secrets: string[]) {
    this.secrets.push(...secrets.filter(Boolean));
  }

  line = (text: string, _stream?: "out" | "err") => {
    this.lines.push(`${new Date().toISOString().slice(11, 19)} ${maskText(text, this.secrets)}`);
  };

  finish(status: "ok" | "failed", patch: Partial<typeof backupRuns.$inferInsert> = {}) {
    let log = this.lines.join("\n");
    if (log.length > MAX_LOG) log = log.slice(-MAX_LOG);
    db.update(backupRuns)
      .set({ status, finishedAt: new Date(), log, ...patch, error: patch.error ? maskText(patch.error, this.secrets) : null })
      .where(eq(backupRuns.id, this.id))
      .run();
    return runDto(db.select().from(backupRuns).where(eq(backupRuns.id, this.id)).get()!);
  }
}

/** One backup job per server at a time (and one for the panel), in order. */
const lanes = new Map<string, Promise<unknown>>();
function inLane<T>(lane: string, fn: () => Promise<T>): Promise<T> {
  const prev = lanes.get(lane) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  lanes.set(lane, next);
  void next.finally(() => lanes.get(lane) === next && lanes.delete(lane)).catch(() => undefined);
  return next;
}
export const isBusy = (lane: string) => lanes.has(lane);

// ───────────── Panel ─────────────

export function runPanelBackup(trigger: "schedule" | "manual"): Promise<BackupRunDto> {
  return inLane("panel", async () => {
    const run = new Run({ kind: "panel", trigger });
    try {
      run.line("Snapshotting panel.db (VACUUM INTO) and .env.panel, encrypting with the backup key");
      const r = await backupPanel();
      run.line(`Uploaded ${r.key} (${r.bytes} bytes before encryption overhead)`);
      const deleted = await prunePanelBackups(backupSettings().panel.keep);
      if (deleted.length) run.line(`Removed ${deleted.length} old panel backup(s)`);
      return run.finish("ok", { bytes: r.bytes, objectKey: r.key });
    } catch (err) {
      run.line((err as Error).message, "err");
      return run.finish("failed", { error: (err as Error).message });
    }
  });
}

// ───────────── Projects ─────────────

export function projectPolicy(projectId: string): ProjectBackupPolicy {
  const row = db.select().from(backupPolicies).where(eq(backupPolicies.projectId, projectId)).get();
  return row
    ? { enabled: row.enabled, schedule: row.schedule, targets: row.targets, keepDaily: row.keepDaily, keepWeekly: row.keepWeekly, keepMonthly: row.keepMonthly }
    : { enabled: false, schedule: "0 2 * * *", targets: ["files"], keepDaily: 7, keepWeekly: 4, keepMonthly: 6 };
}

export async function saveProjectPolicy(projectId: string, input: unknown): Promise<ProjectBackupPolicy> {
  const p = projectBackupPolicySchema.parse(input);
  // When the server is reachable, only what the project really has can be selected.
  const found = await projectTargets(projectId).catch(() => null);
  if (found) {
    const known = new Set(found.map((t) => t.target));
    const unknown = p.targets.filter((t) => !known.has(t));
    if (unknown.length) throw new HttpError(400, "unknown_target", `Not part of this project: ${unknown.join(", ")}`);
  }
  db.insert(backupPolicies)
    .values({ projectId, ...p, updatedAt: new Date() })
    .onConflictDoUpdate({ target: backupPolicies.projectId, set: { ...p, updatedAt: new Date() } })
    .run();
  return projectPolicy(projectId);
}

async function projectContainers(serverId: string, slug: string) {
  return dockerOf(serverId).listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${slug}`] } });
}

export async function projectTargets(projectId: string): Promise<BackupTargetDto[]> {
  const p = getProject(projectId);
  return discoverTargets(await projectContainers(p.serverId, p.slug));
}

/** The running Postgres containers of a project, by compose service. */
async function postgresServices(serverId: string, slug: string): Promise<Record<string, PostgresInfo>> {
  const out: Record<string, PostgresInfo> = {};
  for (const c of await projectContainers(serverId, slug)) {
    if (c.State !== "running") continue;
    const svc = c.Labels?.["com.docker.compose.service"];
    if (!svc) continue;
    const info = await dockerOf(serverId).getContainer(c.Id).inspect();
    out[svc] = postgresInfo(info);
  }
  return out;
}

async function contextFor(project: { serverId: string; slug: string }, runId: string, line?: (l: string, s?: "out" | "err") => void): Promise<ResticContext> {
  const s = storageConfig();
  const password = await resticPassword(); // requires the backup key (see resticPassword)
  const node = nodes.get(project.serverId);
  return {
    node,
    serverId: project.serverId,
    slug: project.slug,
    repo: { endpoint: s.endpoint, region: s.region, bucket: s.bucket, prefix: s.prefix, pathStyle: s.pathStyle, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey, password },
    scratchDir: `${node.dataDir}/projects/.panel-backup`,
    runId: runId.toLowerCase(),
    onLine: line,
  };
}

/** Back up a project's selected targets on its server (restic → S3 there; nothing via the panel). */
export async function runProjectBackup(projectId: string, trigger: "schedule" | "manual"): Promise<BackupRunDto> {
  const p = getProject(projectId);
  const policy = projectPolicy(p.id);
  if (!policy.targets.length) throw new HttpError(400, "no_targets", "Choose what to back up first");
  storageConfig(); // fail fast without storage
  // Without the backup key the restic password could be lost with the panel: refuse.
  backupRecipient();
  return inLane(`server:${p.serverId}`, async () => {
    const run = new Run({ kind: "project", trigger, projectId: p.id, serverId: p.serverId });
    try {
      const ctx = await contextFor(p, run.id, run.line);
      run.mask(secretsOf(ctx));
      const pg = policy.targets.some((t) => t.startsWith("postgres:")) ? await postgresServices(p.serverId, p.slug) : {};
      for (const info of Object.values(pg)) run.mask([info.password]);
      run.line(`Backing up ${policy.targets.join(", ")} of ${p.name} on the server`);
      const results = await runBackup(ctx, {
        targets: policy.targets,
        filesDir: projectPaths(ctx.node, p.slug).repo,
        postgres: pg,
        keep: { daily: policy.keepDaily, weekly: policy.keepWeekly, monthly: policy.keepMonthly },
      });
      const bytes = results.reduce((n, r) => n + (r.bytesAdded ?? 0), 0);
      const failed = results.filter((r) => r.error);
      return run.finish(failed.length ? "failed" : "ok", {
        bytes,
        results,
        error: failed.length ? `${failed.length} of ${results.length} target(s) failed` : null,
      });
    } catch (err) {
      run.line((err as Error).message, "err");
      return run.finish("failed", { error: (err as Error).message });
    }
  });
}

/** Read-only, so not queued behind a running backup. */
export async function projectSnapshots(projectId: string): Promise<SnapshotDto[]> {
  const p = getProject(projectId);
  return listSnapshots(await contextFor(p, ulid()));
}

/**
 * Restore a snapshot on the project's server. For a volume, the containers using it are stopped first
 * and started again afterwards.
 */
export async function restoreProjectSnapshot(projectId: string, input: unknown, log?: FastifyBaseLogger): Promise<BackupRunDto> {
  const p = getProject(projectId);
  const body = restoreSnapshotSchema.parse(input);
  if (body.confirmName !== p.name) throw new HttpError(400, "confirm_mismatch", "Type the project name to confirm");
  return inLane(`server:${p.serverId}`, async () => {
    const run = new Run({ kind: "restore", trigger: "manual", projectId: p.id, serverId: p.serverId });
    const docker = dockerOf(p.serverId);
    const stopped: string[] = [];
    try {
      const ctx = await contextFor(p, run.id, run.line);
      run.mask(secretsOf(ctx));
      // Never trust the client's snapshot / target: the repository is shared by the server's projects.
      const snapshots = await listSnapshots(ctx);
      const discovered = discoverTargets(await projectContainers(p.serverId, p.slug));
      assertRestorable(snapshots, discovered, body.snapshotId, body.target);
      let pg: PostgresInfo | undefined;
      if (body.target.startsWith("postgres:")) {
        pg = (await postgresServices(p.serverId, p.slug))[body.target.slice("postgres:".length)];
        if (pg) run.mask([pg.password]);
      }
      if (body.target.startsWith("volume:")) {
        const vol = body.target.slice(7);
        for (const c of await docker.listContainers({ filters: { volume: [vol] } })) {
          run.line(`Stopping ${(c.Names?.[0] ?? c.Id).replace(/^\//, "")} (uses ${vol})`);
          await docker.getContainer(c.Id).stop({ t: 20 });
          stopped.push(c.Id);
        }
      }
      run.line(`Restoring ${body.target} from snapshot ${body.snapshotId.slice(0, 8)}`);
      await resticRestore(ctx, body.snapshotId, body.target, { filesDir: projectPaths(ctx.node, p.slug).repo, postgres: pg });
      run.line("Restore finished");
      return run.finish("ok", { results: [{ target: body.target, snapshotId: body.snapshotId }] });
    } catch (err) {
      run.line((err as Error).message, "err");
      log?.warn({ err, projectId }, "restore failed");
      return run.finish("failed", { error: (err as Error).message });
    } finally {
      for (const id of stopped) await docker.getContainer(id).start().catch(() => undefined);
      if (stopped.length) invalidateContainerCache(p.serverId);
    }
  });
}

/** At startup: runs that were in progress when the panel stopped can't finish. */
export function recoverBackupRuns() {
  db.update(backupRuns)
    .set({ status: "failed", finishedAt: new Date(), error: "Interrupted by a panel restart" })
    .where(eq(backupRuns.status, "running"))
    .run();
}

export function projectsWithBackups() {
  return db
    .select({ id: projects.id, name: projects.name, slug: projects.slug, serverId: projects.serverId })
    .from(projects)
    .all()
    .map((p) => ({ ...p, policy: projectPolicy(p.id), lastRun: listRuns({ projectId: p.id, kind: "project", limit: 1 })[0] ?? null }));
}
