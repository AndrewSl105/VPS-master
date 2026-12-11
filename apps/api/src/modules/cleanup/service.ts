import { and, desc, eq, isNull } from "drizzle-orm";
import type Docker from "dockerode";
import { describeCron, nextRun, type CleanupItem, type CleanupPlan, type CleanupPolicyDto, type CleanupPolicyInput, type CleanupRunDto } from "@panel/shared";
import { db } from "../../db/client";
import { cleanupPolicies, cleanupRuns, deployments, projects } from "../../db/schema";
import { COMPOSE_PROJECT_LABEL, dockerOf, invalidateContainerCache, SYSTEM_LABEL } from "../../lib/docker";
import { ulid } from "../../lib/ids";
import { nodes } from "../../nodes/registry";
import { generalSettings } from "../settings/routes";

const DAY = 86_400_000;

export const DEFAULT_POLICY: CleanupPolicyInput = {
  schedule: "0 4 * * *",
  danglingImages: true,
  keepSnapshots: 5,
  stoppedContainersOlderThanDays: 14,
  buildCacheOlderThanDays: 7,
  buildCacheMaxGb: null,
  unusedImagesOlderThanDays: null,
};

type PolicyRow = typeof cleanupPolicies.$inferSelect;

/** The global row: neither a project nor a server policy. */
const isGlobalRow = and(isNull(cleanupPolicies.projectId), isNull(cleanupPolicies.serverId));

export function globalPolicy(): CleanupPolicyInput {
  const row = db.select().from(cleanupPolicies).where(isGlobalRow).get();
  if (!row) return DEFAULT_POLICY;
  return {
    schedule: row.schedule,
    danglingImages: row.danglingImages ?? false,
    keepSnapshots: row.keepSnapshots,
    stoppedContainersOlderThanDays: row.stoppedContainersOlderThanDays,
    buildCacheOlderThanDays: row.buildCacheOlderThanDays,
    buildCacheMaxGb: row.buildCacheMaxGb,
    unusedImagesOlderThanDays: row.unusedImagesOlderThanDays,
  };
}

export function policyDto(): CleanupPolicyDto {
  const p = globalPolicy();
  const tz = generalSettings().timezone;
  let next: Date | null = null;
  try {
    next = p.schedule ? nextRun(p.schedule, tz) : null;
  } catch {
    next = null;
  }
  return { ...p, scheduleText: p.schedule ? describeCron(p.schedule) : null, nextRunAt: next?.toISOString() ?? null, timezone: tz };
}

export function saveGlobalPolicy(p: CleanupPolicyInput) {
  const existing = db.select().from(cleanupPolicies).where(isGlobalRow).get();
  const values = { ...p, updatedAt: new Date() };
  if (existing) db.update(cleanupPolicies).set(values).where(eq(cleanupPolicies.id, existing.id)).run();
  else db.insert(cleanupPolicies).values({ id: ulid(), projectId: null, ...values }).run();
}

export function projectOverride(projectId: string): PolicyRow | undefined {
  return db.select().from(cleanupPolicies).where(eq(cleanupPolicies.projectId, projectId)).get();
}

export function saveProjectKeep(projectId: string, keepSnapshots: number | null) {
  const existing = projectOverride(projectId);
  if (existing) db.update(cleanupPolicies).set({ keepSnapshots, updatedAt: new Date() }).where(eq(cleanupPolicies.id, existing.id)).run();
  else db.insert(cleanupPolicies).values({ id: ulid(), projectId, keepSnapshots }).run();
}

const SNAPSHOT_TAG = /^(.+):([0-9a-f]{7})$/;

interface DfImage {
  Id: string;
  RepoTags?: string[] | null;
  Created: number;
  Size: number;
  SharedSize: number;
  Containers: number;
}
interface DfCache {
  ID: string;
  Size: number;
  InUse: boolean;
  Shared: boolean;
  LastUsedAt?: string | null;
  CreatedAt?: string;
}

/**
 * Build the list of things a cleanup on one server would remove. Never volumes; never the panel's own
 * containers/images; never images used by any container (running or stopped).
 */
export async function planCleanup(
  serverId: string,
  opts: { policy?: CleanupPolicyInput; onlyProjectId?: string; snapshotsOnly?: boolean } = {},
): Promise<CleanupPlan> {
  const policy = opts.policy ?? globalPolicy();
  const now = Date.now();
  const docker = dockerOf(serverId);
  const [df, containers] = await Promise.all([
    docker.df() as Promise<{ Images?: DfImage[]; BuildCache?: DfCache[] }>,
    docker.listContainers({ all: true, size: true }),
  ]);
  const images = df.Images ?? [];
  const used = new Set(containers.map((c) => c.ImageID));
  const system = new Set(containers.filter((c) => c.Labels?.[SYSTEM_LABEL] === "system").map((c) => c.ImageID));
  const isSystemImage = (i: DfImage) => system.has(i.Id);
  const freed = (i: DfImage) => Math.max(0, i.Size - Math.max(0, i.SharedSize));
  const everyProject = db.select({ id: projects.id, slug: projects.slug, name: projects.name, serverId: projects.serverId }).from(projects).all();
  // Snapshots only of projects on this server; any panel slug still protects its images/containers.
  const allProjects = everyProject.filter((p) => p.serverId === serverId);
  const panelSlugs = new Set(everyProject.map((p) => p.slug));
  const items: CleanupItem[] = [];

  // 1. Rollback snapshots beyond N per project.
  for (const p of allProjects) {
    if (opts.onlyProjectId && p.id !== opts.onlyProjectId) continue;
    const keep = projectOverride(p.id)?.keepSnapshots ?? policy.keepSnapshots;
    if (!keep) continue;
    const prefix = `${p.slug}-`;
    const snapshotTags = images.flatMap((i) =>
      (i.RepoTags ?? []).filter((t) => t.startsWith(prefix) && SNAPSHOT_TAG.test(t)).map((tag) => ({ tag, image: i, sha: SNAPSHOT_TAG.exec(tag)![2]! })),
    );
    if (!snapshotTags.length) continue;
    // Newest successful deploys first; shas we know nothing about count as oldest.
    const live = db
      .select({ sha: deployments.commitSha, imageTags: deployments.imageTags })
      .from(deployments)
      .where(and(eq(deployments.projectId, p.id), eq(deployments.status, "live")))
      .orderBy(desc(deployments.finishedAt))
      .all()
      .map((d) => ({ sha: d.sha?.slice(0, 7), imageTags: d.imageTags }))
      .filter((d): d is { sha: string; imageTags: Record<string, string> | null } => !!d.sha);
    const order = live.map((d) => d.sha);
    const ranked = [...new Set([...order, ...snapshotTags.map((s) => s.sha)])];
    const keepShas = new Set(ranked.slice(0, keep));
    if (order[0]) keepShas.add(order[0]); // the live one, always
    // A deploy keeps an unchanged service on its older snapshot tag, so a kept deployment can point at a
    // tag of an older commit: keep every ref a kept deployment needs for rollback.
    const keepRefs = new Set(live.filter((d) => keepShas.has(d.sha)).flatMap((d) => Object.values(d.imageTags ?? {})));
    for (const s of snapshotTags) {
      if (keepShas.has(s.sha) || keepRefs.has(s.tag) || used.has(s.image.Id)) continue;
      const otherTags = (s.image.RepoTags ?? []).filter((t) => t !== s.tag);
      items.push({
        kind: "snapshot",
        ref: s.tag,
        label: s.tag,
        bytes: otherTags.length ? 0 : freed(s.image),
        reason: `${p.name}: older than the ${keep} newest snapshot${keep === 1 ? "" : "s"}`,
      });
    }
  }
  if (opts.snapshotsOnly) return finish(items);

  // 2. Dangling images.
  if (policy.danglingImages) {
    for (const i of images) {
      const tags = (i.RepoTags ?? []).filter((t) => t !== "<none>:<none>");
      if (tags.length || used.has(i.Id) || isSystemImage(i)) continue;
      items.push({ kind: "image", ref: i.Id, label: i.Id.replace("sha256:", "").slice(0, 12), bytes: freed(i), reason: "dangling (untagged)" });
    }
  }

  // 3. Unused tagged images older than N days (panel project images are governed by the snapshot rule).
  if (policy.unusedImagesOlderThanDays) {
    const cutoff = now - policy.unusedImagesOlderThanDays * DAY;
    for (const i of images) {
      const tags = (i.RepoTags ?? []).filter((t) => t !== "<none>:<none>");
      if (!tags.length || used.has(i.Id) || isSystemImage(i) || i.Created * 1000 > cutoff) continue;
      if (tags.some((t) => [...panelSlugs].some((s) => t.startsWith(`${s}-`)))) continue;
      items.push({ kind: "image", ref: i.Id, label: tags[0]!, bytes: freed(i), reason: `unused for > ${policy.unusedImagesOlderThanDays} days` });
    }
  }

  // 4. Stopped containers older than N days, outside active compose projects.
  if (policy.stoppedContainersOlderThanDays) {
    const cutoff = now - policy.stoppedContainersOlderThanDays * DAY;
    const activeProjects = new Set(
      containers.filter((c) => c.State === "running" && c.Labels?.[COMPOSE_PROJECT_LABEL]).map((c) => c.Labels[COMPOSE_PROJECT_LABEL]!),
    );
    for (const c of containers as (Docker.ContainerInfo & { SizeRw?: number })[]) {
      if (!["exited", "created", "dead"].includes(c.State) || c.Labels?.[SYSTEM_LABEL] === "system") continue;
      const cp = c.Labels?.[COMPOSE_PROJECT_LABEL];
      if (cp && (panelSlugs.has(cp) || activeProjects.has(cp))) continue;
      const info = await docker.getContainer(c.Id).inspect().catch(() => null);
      const finished = info?.State.FinishedAt && !info.State.FinishedAt.startsWith("0001") ? Date.parse(info.State.FinishedAt) : c.Created * 1000;
      if (finished > cutoff) continue;
      items.push({
        kind: "container",
        ref: c.Id,
        label: (c.Names?.[0] ?? c.Id).replace(/^\//, ""),
        bytes: c.SizeRw ?? 0,
        reason: `stopped for > ${policy.stoppedContainersOlderThanDays} days`,
      });
    }
  }

  // 5. Build cache.
  const cache = (df.BuildCache ?? []).filter((b) => !b.Shared);
  if (policy.buildCacheOlderThanDays) {
    const cutoff = now - policy.buildCacheOlderThanDays * DAY;
    const old = cache.filter((b) => !b.InUse && Date.parse(b.LastUsedAt ?? b.CreatedAt ?? "") < cutoff);
    const bytes = old.reduce((n, b) => n + b.Size, 0);
    if (old.length) {
      items.push({ kind: "build_cache", ref: `age:${policy.buildCacheOlderThanDays}`, label: `${old.length} build cache records`, bytes, reason: `unused for > ${policy.buildCacheOlderThanDays} days` });
    }
  }
  if (policy.buildCacheMaxGb) {
    const limit = policy.buildCacheMaxGb * 1024 ** 3;
    const total = cache.reduce((n, b) => n + b.Size, 0);
    const already = items.filter((i) => i.kind === "build_cache").reduce((n, i) => n + i.bytes, 0);
    if (total - already > limit) {
      items.push({
        kind: "build_cache",
        ref: `size:${policy.buildCacheMaxGb}`,
        label: "build cache over limit",
        bytes: total - already - limit,
        reason: `keeps the build cache under ${policy.buildCacheMaxGb} GB`,
      });
    }
  }
  return finish(items);
}

function finish(items: CleanupItem[]): CleanupPlan {
  return { items, totalBytes: items.reduce((n, i) => n + i.bytes, 0), generatedAt: new Date().toISOString() };
}

let running = false;
export const isCleanupRunning = () => running;

/**
 * Re-plan and remove on one server. Records a run (skipped when a post-deploy pass found nothing).
 * One cleanup at a time across all servers (the scheduler walks them in turn).
 */
export async function runCleanup(
  serverId: string,
  trigger: "schedule" | "manual" | "post_deploy",
  opts: { onlyProjectId?: string; snapshotsOnly?: boolean } = {},
): Promise<CleanupRunDto | null> {
  if (running) throw Object.assign(new Error("A cleanup is already running"), { statusCode: 409 });
  running = true;
  const startedAt = new Date();
  const docker = dockerOf(serverId);
  try {
    const plan = await planCleanup(serverId, opts);
    if (!plan.items.length && trigger === "post_deploy") return null;
    const removed: { kind: string; ref: string; bytes: number }[] = [];
    const errors: { ref: string; message: string }[] = [];
    for (const item of plan.items) {
      try {
        let bytes = item.bytes;
        if (item.kind === "image" || item.kind === "snapshot") await docker.getImage(item.ref).remove();
        else if (item.kind === "container") await docker.getContainer(item.ref).remove({ v: false });
        else bytes = await pruneBuildCache(serverId, item.ref);
        removed.push({ kind: item.kind, ref: item.label, bytes });
      } catch (err) {
        const e = err as { json?: { message?: string }; message: string };
        errors.push({ ref: item.label, message: (e.json?.message ?? e.message).slice(0, 300) });
      }
    }
    invalidateContainerCache(serverId);
    const id = ulid();
    const bytesReclaimed = removed.reduce((n, r) => n + r.bytes, 0);
    db.insert(cleanupRuns).values({ id, serverId, trigger, dryRun: false, startedAt, finishedAt: new Date(), bytesReclaimed, removed, errors }).run();
    return runDto(db.select().from(cleanupRuns).where(eq(cleanupRuns.id, id)).get()!);
  } finally {
    running = false;
  }
}

/** Build cache via the CLI (its prune flags differ across API versions). Returns reclaimed bytes. */
async function pruneBuildCache(serverId: string, ref: string): Promise<number> {
  const [kind, value] = ref.split(":");
  const tries =
    kind === "age"
      ? [["builder", "prune", "-f", "--filter", `until=${Number(value) * 24}h`]]
      : [
          ["builder", "prune", "-f", "--max-used-space", `${value}gb`],
          ["builder", "prune", "-f", "--keep-storage", `${value}gb`],
        ];
  let last = "";
  for (const args of tries) {
    const res = await nodes.get(serverId).exec("docker", args, { timeoutMs: 10 * 60_000 });
    if (res.code === 0) return parseReclaimed(res.stdout);
    last = (res.stderr || res.stdout).trim();
  }
  throw new Error(last || "docker builder prune failed");
}

function parseReclaimed(out: string): number {
  const m = /Total(?: reclaimed space)?:\s*([\d.]+)\s*([kKMGT]?i?B)/i.exec(out);
  if (!m) return 0;
  const unit = m[2]!.toUpperCase().replace("I", "");
  const mult: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
  return Math.round(Number(m[1]) * (mult[unit] ?? 1));
}

export function runDto(r: typeof cleanupRuns.$inferSelect): CleanupRunDto {
  return {
    id: r.id,
    serverId: r.serverId,
    trigger: r.trigger,
    dryRun: r.dryRun,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    bytesReclaimed: r.bytesReclaimed,
    removed: r.removed ?? [],
    errors: r.errors ?? [],
  };
}

export function cleanupHistory(limit = 50, serverId?: string): CleanupRunDto[] {
  const q = db.select().from(cleanupRuns);
  return (serverId ? q.where(eq(cleanupRuns.serverId, serverId)) : q).orderBy(desc(cleanupRuns.startedAt)).limit(limit).all().map(runDto);
}
