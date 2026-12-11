import { sql } from "drizzle-orm";
import { db, sqlite } from "../../db/client";
import { alerts, containerMetrics, hostMetrics } from "../../db/schema";
import { ulid } from "../../lib/ids";
import type { AlertDto } from "@panel/shared";
import { containerStats, type ContainerSample } from "../docker/stats";
import { hostSamplers, type HostSample } from "../host/sampler";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";

/** Prepare on first use: statements must not be compiled before migrations have run. */
function lazyStmt(source: string) {
  let stmt: ReturnType<typeof sqlite.prepare> | null = null;
  const get = () => (stmt ??= sqlite.prepare(source));
  return {
    run: (...args: unknown[]) => (get() as unknown as { run: (...a: unknown[]) => unknown }).run(...args),
    all: (...args: unknown[]) => (get() as unknown as { all: (...a: unknown[]) => unknown[] }).all(...args),
  };
}

const MIN = 60_000;
const RETENTION = { raw: 60 * MIN, "1m": 24 * 60 * MIN, "15m": 30 * 24 * 60 * MIN } as const;

function insertHost(serverId: string, s: HostSample) {
  db.insert(hostMetrics)
    .values({
      serverId,
      ts: s.t,
      resolution: "raw",
      cpuPct: s.cpuPct,
      cpuPerCore: s.cpuPerCore,
      load1: s.load[0],
      load5: s.load[1],
      load15: s.load[2],
      memUsed: s.memUsed,
      memCached: s.memCached,
      memTotal: s.memTotal,
      swapUsed: s.swapUsed,
      swapTotal: s.swapTotal,
      diskRootUsed: s.diskRootUsed,
      diskRootTotal: s.diskRootTotal,
      diskDockerUsed: s.diskDockerUsed,
      diskDockerTotal: s.diskDockerTotal,
      netRxBps: s.netRxBps,
      netTxBps: s.netTxBps,
    })
    .onConflictDoNothing()
    .run();
}

function insertContainers(serverId: string, samples: ContainerSample[]) {
  if (!samples.length) return;
  db.insert(containerMetrics)
    .values(
      samples.map((s) => ({
        serverId,
        ts: s.t,
        resolution: "raw" as const,
        containerId: s.id,
        composeProject: s.composeProject,
        service: s.service ?? s.name,
        cpuPct: s.cpuPct,
        memUsage: s.memUsage,
        memLimit: s.memLimit,
        netRxBps: s.netRxBps,
        netTxBps: s.netTxBps,
        blkReadBps: s.blkReadBps,
        blkWriteBps: s.blkWriteBps,
      })),
    )
    .onConflictDoNothing()
    .run();
}

/**
 * Aggregate finer rows into coarser buckets (avg; max for totals). Idempotent (INSERT OR REPLACE)
 * so re-running over the last few buckets is safe.
 */
const rollupHost = lazyStmt(`
  INSERT OR REPLACE INTO host_metrics (server_id, ts, resolution, cpu_pct, cpu_per_core, load1, load5, load15, mem_used, mem_cached, mem_total,
    swap_used, swap_total, disk_root_used, disk_root_total, disk_docker_used, disk_docker_total, net_rx_bps, net_tx_bps)
  SELECT server_id, (ts / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) AS b, @to, avg(cpu_pct), NULL, avg(load1), avg(load5), avg(load15), CAST(avg(mem_used) AS INTEGER),
    CAST(avg(mem_cached) AS INTEGER), max(mem_total), CAST(avg(swap_used) AS INTEGER), max(swap_total), CAST(avg(disk_root_used) AS INTEGER),
    max(disk_root_total), CAST(avg(disk_docker_used) AS INTEGER), max(disk_docker_total), avg(net_rx_bps), avg(net_tx_bps)
  FROM host_metrics WHERE resolution = @from AND ts >= @since AND ts < @until GROUP BY server_id, b`);

const rollupContainers = lazyStmt(`
  INSERT OR REPLACE INTO container_metrics (server_id, ts, resolution, container_id, compose_project, service, cpu_pct, mem_usage, mem_limit,
    net_rx_bps, net_tx_bps, blk_read_bps, blk_write_bps)
  SELECT server_id, (ts / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) AS b, @to, container_id, max(compose_project), max(service), avg(cpu_pct), CAST(avg(mem_usage) AS INTEGER),
    max(mem_limit), avg(net_rx_bps), avg(net_tx_bps), avg(blk_read_bps), avg(blk_write_bps)
  FROM container_metrics WHERE resolution = @from AND ts >= @since AND ts < @until GROUP BY server_id, b, container_id`);

export function rollup(now = Date.now()) {
  const steps: { from: string; to: string; bucket: number; lookback: number }[] = [
    { from: "raw", to: "1m", bucket: MIN, lookback: 5 * MIN },
    { from: "1m", to: "15m", bucket: 15 * MIN, lookback: 60 * MIN },
  ];
  sqlite.transaction(() => {
    for (const s of steps) {
      const until = Math.floor(now / s.bucket) * s.bucket; // only completed buckets
      const since = until - s.lookback;
      const args = { bucket: s.bucket, to: s.to, from: s.from, since, until };
      rollupHost.run(args);
      rollupContainers.run(args);
    }
    for (const [res, keep] of Object.entries(RETENTION)) {
      db.delete(hostMetrics).where(sql`${hostMetrics.resolution} = ${res} AND ${hostMetrics.ts} < ${now - keep}`).run();
      db.delete(containerMetrics).where(sql`${containerMetrics.resolution} = ${res} AND ${containerMetrics.ts} < ${now - keep}`).run();
    }
  })();
}

// ───────────── Alerts: disk > 85% or RAM > 90% for more than 5 minutes (per server) ─────────────

const ALERT_RULES = [
  { kind: "disk" as const, threshold: 85, value: (s: HostSample) => (s.diskRootUsed / (s.diskRootTotal || 1)) * 100 },
  { kind: "ram" as const, threshold: 90, value: (s: HostSample) => (s.memUsed / (s.memTotal || 1)) * 100 },
];
const ALERT_AFTER_MS = 5 * MIN;
const since = new Map<string, number>();

function evaluateAlerts(serverId: string, s: HostSample) {
  for (const rule of ALERT_RULES) {
    const v = rule.value(s);
    const key = `${serverId}/${rule.kind}`;
    const open = db
      .select()
      .from(alerts)
      .where(sql`${alerts.kind} = ${rule.kind} AND ${alerts.serverId} = ${serverId} AND ${alerts.resolvedAt} IS NULL`)
      .get();
    if (v > rule.threshold) {
      if (!since.has(key)) since.set(key, s.t);
      if (!open && s.t - since.get(key)! >= ALERT_AFTER_MS) {
        db.insert(alerts).values({ id: ulid(), kind: rule.kind, serverId, value: v }).run();
      } else if (open) {
        db.update(alerts).set({ value: v }).where(sql`${alerts.id} = ${open.id}`).run();
      }
    } else {
      since.delete(key);
      if (open) db.update(alerts).set({ resolvedAt: new Date(s.t) }).where(sql`${alerts.id} = ${open.id}`).run();
    }
  }
}

const ALERT_TEXT: Record<AlertDto["kind"], (subject: string | null, v: number) => string> = {
  disk: (_s, v) => `Disk ${Math.round(v)}% full`,
  ram: (_s, v) => `Memory ${Math.round(v)}% used`,
  domain_down: (s, v) => `${s} is unreachable (${v} checks in a row)`,
  cert_expiring: (s, v) => `Certificate for ${s} expires in ${Math.max(0, Math.round(v))} days and is not renewing`,
  domain_dns: (s) => `${s} no longer points to this server`,
  server_offline: (s, v) => `Server ${s} is offline${v ? ` for ${v} min` : ""}`,
};

export function openAlerts(): AlertDto[] {
  return db
    .select()
    .from(alerts)
    .where(sql`${alerts.resolvedAt} IS NULL`)
    .all()
    .map((a) => {
      const text = ALERT_TEXT[a.kind](a.subject, a.value);
      // Host alerts are per server: name it once there is more than the local one.
      const server = (a.kind === "disk" || a.kind === "ram") && a.serverId && a.serverId !== LOCAL_SERVER_ID ? serverName(a.serverId) : null;
      return { kind: a.kind, subject: a.subject, serverId: a.serverId, value: Math.round(a.value), message: server ? `${server}: ${text}` : text };
    });
}

function serverName(id: string): string | null {
  try {
    return nodes.server(id).name;
  } catch {
    return null;
  }
}

/** Open/refresh an alert while `firing`, resolve it otherwise. One open alert per kind+subject. */
export function setAlert(kind: AlertDto["kind"], subject: string, firing: boolean, value: number, serverId: string | null = null) {
  const open = db
    .select()
    .from(alerts)
    .where(sql`${alerts.kind} = ${kind} AND ${alerts.subject} = ${subject} AND ${alerts.resolvedAt} IS NULL`)
    .get();
  if (firing) {
    if (open) db.update(alerts).set({ value }).where(sql`${alerts.id} = ${open.id}`).run();
    else db.insert(alerts).values({ id: ulid(), kind, subject, value, serverId }).run();
  } else if (open) {
    db.update(alerts).set({ resolvedAt: new Date() }).where(sql`${alerts.id} = ${open.id}`).run();
  }
}

/** Resolve every open alert about a subject (e.g. a deleted domain). */
export function resolveAlertsFor(subject: string) {
  db.update(alerts).set({ resolvedAt: new Date() }).where(sql`${alerts.subject} = ${subject} AND ${alerts.resolvedAt} IS NULL`).run();
}

// ───────────── Server offline: a provisioned remote server unreachable for more than 2 minutes ─────────────

const OFFLINE_AFTER_MS = 2 * MIN;
const offlineSince = new Map<string, number>();

/** Pure decision for one tick; exported for tests. */
export function offlineAlertState(status: string, since: number | undefined, now: number) {
  if (status === "online") return { since: undefined, firing: false };
  const s = since ?? now;
  return { since: s, firing: now - s >= OFFLINE_AFTER_MS };
}

export function checkServersOffline(now = Date.now()) {
  for (const id of nodes.readyIds()) {
    if (id === LOCAL_SERVER_ID) continue;
    const row = nodes.server(id);
    const r = offlineAlertState(nodes.status(id), offlineSince.get(id), now);
    if (r.since === undefined) offlineSince.delete(id);
    else offlineSince.set(id, r.since);
    setAlert("server_offline", row.name, r.firing, Math.round((now - (r.since ?? now)) / MIN), id);
  }
}

export function startMetricsStore() {
  nodes.onStatusChange((id, status) => {
    if (status !== "online" && !offlineSince.has(id)) offlineSince.set(id, Date.now());
  });
  setInterval(() => {
    try {
      checkServersOffline();
    } catch {
      /* ignore */
    }
  }, 30_000).unref();

  hostSamplers.onSample((serverId, s) => {
    try {
      insertHost(serverId, s);
      evaluateAlerts(serverId, s);
    } catch {
      /* never let metrics break the app */
    }
  });
  containerStats.onSamples((serverId, samples) => {
    try {
      insertContainers(serverId, samples);
    } catch {
      /* ignore */
    }
  });
  rollup();
  setInterval(() => {
    try {
      rollup();
    } catch {
      /* ignore */
    }
  }, MIN).unref();
}
