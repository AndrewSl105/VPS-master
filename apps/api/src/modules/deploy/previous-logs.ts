import fs from "node:fs";
import path from "node:path";
import type Docker from "dockerode";
import type { PreviousLogDto, PreviousLogLineDto, PreviousLogMetaDto } from "@panel/shared";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, demuxDockerLogs, dockerOf } from "../../lib/docker";
import { panelProjectPaths } from "../../lib/paths";
import { secretValuesFor } from "../docker/routes";
import { maskText } from "./log";

/**
 * Logs of containers a deploy replaced. Compose removes the old container (and Docker its log) when it
 * recreates a service, so errors from before a deploy were lost. Right before `up` the deploy reads the
 * tail of every container of the project; after `up` it keeps the ones whose container is gone.
 *
 * Files: <DATA_DIR>/projects/<slug>/previous-logs/<replacedAt>@<service>@<id12>.jsonl, mode 0600.
 * First line is the meta, then one line per log line. Masked when written, with the old container's
 * secrets: an env-change deploy is exactly when secrets change.
 */

/** Lines kept per container. */
export const PREVIOUS_LOG_TAIL = 1000;
/** Bytes kept per container (the tail of the text when the lines are longer). */
export const PREVIOUS_LOG_MAX_BYTES = 1024 * 1024;
/** Snapshots kept per service. */
export const PREVIOUS_LOGS_PER_SERVICE = 3;
/** Time allowed to read one container's log, so a slow server can't hold a deploy up. */
const READ_TIMEOUT_MS = 10_000;

const TS_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/;
const FILE_RE = /^[0-9TZ.-]+@[A-Za-z0-9._-]+@[0-9a-f]{12}\.jsonl$/;

export interface PreviousLogSnapshot {
  meta: Omit<PreviousLogMetaDto, "id" | "lineCount" | "replacedAt" | "deploymentId">;
  lines: PreviousLogLineDto[];
}

export const previousLogsDir = (slug: string, root?: string) =>
  root ? path.join(root, slug, "previous-logs") : path.join(panelProjectPaths(slug).base, "previous-logs");

/**
 * Turns raw Docker log frames (read with timestamps) into masked lines, newest last,
 * capped to `maxLines` and `maxBytes`.
 */
export function snapshotLines(
  frames: { stream: "out" | "err"; text: string }[],
  secrets: string[],
  maxLines = PREVIOUS_LOG_TAIL,
  maxBytes = PREVIOUS_LOG_MAX_BYTES,
): PreviousLogLineDto[] {
  const lines: PreviousLogLineDto[] = [];
  for (const f of frames) {
    for (const raw of f.text.split("\n")) {
      if (!raw.trim()) continue;
      const m = TS_LINE.exec(raw);
      lines.push({ t: m?.[1] ?? null, stream: f.stream, text: maskText(m ? m[2]! : raw, secrets) });
    }
  }
  // stdout and stderr arrive as separate frames: order by time (stable for lines without one).
  lines.sort((a, b) => (a.t && b.t ? a.t.localeCompare(b.t) : 0));
  let kept = lines.slice(-maxLines);
  let bytes = 0;
  for (let i = kept.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(kept[i]!.text) + 64;
    if (bytes > maxBytes) {
      kept = kept.slice(i + 1);
      break;
    }
  }
  return kept;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timed out")), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** Reads the log tail of every container of a project. Containers it can't read are skipped. */
export async function captureProjectLogs(serverId: string, slug: string, signal?: AbortSignal): Promise<Map<string, PreviousLogSnapshot>> {
  const docker = dockerOf(serverId);
  const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${slug}`] } });
  const out = new Map<string, PreviousLogSnapshot>();
  await Promise.all(
    list.map(async (c) => {
      if (signal?.aborted) return;
      try {
        const snap = await withTimeout(captureOne(docker, c.Id), READ_TIMEOUT_MS);
        if (snap) out.set(c.Id, snap);
      } catch {
        /* best effort: a container that vanished or a slow read is skipped */
      }
    }),
  );
  return out;
}

async function captureOne(docker: Docker, id: string): Promise<PreviousLogSnapshot | null> {
  const c = docker.getContainer(id);
  const info = await c.inspect();
  const buf = (await c.logs({ stdout: true, stderr: true, timestamps: true, follow: false, tail: PREVIOUS_LOG_TAIL })) as unknown as Buffer;
  const frames = info.Config.Tty ? [{ stream: "out" as const, text: buf.toString("utf8") }] : demuxDockerLogs(buf);
  const lines = snapshotLines(frames, secretValuesFor(info));
  if (!lines.length) return null;
  return {
    meta: {
      service: info.Config.Labels?.[COMPOSE_SERVICE_LABEL] ?? info.Name.replace(/^\//, ""),
      containerName: info.Name.replace(/^\//, ""),
      containerId: info.Id,
      image: info.Config.Image,
      state: info.State.Status,
      exitCode: info.State.Running ? null : info.State.ExitCode,
    },
    lines,
  };
}

/**
 * Saves the snapshots of containers that no longer exist (the deploy replaced or removed them) and
 * prunes each service to the newest PREVIOUS_LOGS_PER_SERVICE. Returns how many were saved.
 */
export function saveReplaced(
  slug: string,
  captured: Map<string, PreviousLogSnapshot>,
  remainingIds: Set<string>,
  deploymentId: string,
  opts: { root?: string; now?: Date } = {},
): number {
  const dir = previousLogsDir(slug, opts.root);
  const replacedAt = (opts.now ?? new Date()).toISOString();
  let saved = 0;
  for (const [id, snap] of captured) {
    if (remainingIds.has(id)) continue;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const service = snap.meta.service.replace(/[^A-Za-z0-9._-]/g, "_");
    const file = `${replacedAt.replace(/:/g, "-")}@${service}@${id.slice(0, 12)}.jsonl`;
    const meta = { ...snap.meta, deploymentId, replacedAt, lineCount: snap.lines.length };
    const body = [JSON.stringify(meta), ...snap.lines.map((l) => JSON.stringify(l))].join("\n") + "\n";
    fs.writeFileSync(path.join(dir, file), body, { mode: 0o600 });
    saved++;
  }
  if (saved) prune(dir);
  return saved;
}

function prune(dir: string) {
  const byService = new Map<string, string[]>();
  for (const f of fs.readdirSync(dir)) {
    if (!FILE_RE.test(f)) continue;
    const service = f.split("@")[1]!;
    byService.set(service, [...(byService.get(service) ?? []), f]);
  }
  for (const files of byService.values()) {
    files.sort().reverse(); // names start with the time
    for (const old of files.slice(PREVIOUS_LOGS_PER_SERVICE)) fs.rmSync(path.join(dir, old), { force: true });
  }
}

function readMeta(file: string): PreviousLogMetaDto | null {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const first = buf.subarray(0, n).toString("utf8").split("\n")[0]!;
      return { id: path.basename(file), ...JSON.parse(first) };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Saved snapshots of a project, newest first. */
export function listPreviousLogs(slug: string, root?: string): PreviousLogMetaDto[] {
  const dir = previousLogsDir(slug, root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort()
    .reverse()
    .map((f) => readMeta(path.join(dir, f)))
    .filter((m): m is PreviousLogMetaDto => m !== null);
}

/** One snapshot with its lines, or null when there is no such file. */
export function readPreviousLog(slug: string, id: string, root?: string): PreviousLogDto | null {
  if (!FILE_RE.test(id)) return null;
  const file = path.join(previousLogsDir(slug, root), id);
  if (!fs.existsSync(file)) return null;
  const [first, ...rest] = fs.readFileSync(file, "utf8").split("\n");
  try {
    const meta = JSON.parse(first!);
    const lines = rest.filter(Boolean).map((l) => JSON.parse(l) as PreviousLogLineDto);
    return { id, ...meta, lines };
  } catch {
    return null;
  }
}
