import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ContainerSeries, HostSeries, MetricsRange, TopConsumer } from "@panel/shared";
import { sqlite } from "../../db/client";
import { listAllContainers } from "../../lib/docker";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { containerStats } from "../docker/stats";
import { hostSamplers } from "../host/sampler";
import { getProject } from "../projects/service";

/** Prepare on first use: statements must not be compiled before migrations have run. */
function lazyStmt(source: string) {
  let stmt: ReturnType<typeof sqlite.prepare> | null = null;
  const get = () => (stmt ??= sqlite.prepare(source));
  return {
    run: (...args: unknown[]) => (get() as unknown as { run: (...a: unknown[]) => unknown }).run(...args),
    all: (...args: unknown[]) => (get() as unknown as { all: (...a: unknown[]) => unknown[] }).all(...args),
  };
}

const RANGES: Record<MetricsRange, { ms: number; resolution: "raw" | "1m" | "15m"; step: number }> = {
  "1h": { ms: 3600_000, resolution: "raw", step: 5_000 },
  "24h": { ms: 24 * 3600_000, resolution: "1m", step: 60_000 },
  "7d": { ms: 7 * 24 * 3600_000, resolution: "15m", step: 900_000 },
  "30d": { ms: 30 * 24 * 3600_000, resolution: "15m", step: 900_000 },
};
const rangeSchema = z.object({
  range: z.enum(["1h", "24h", "7d", "30d"]).default("1h"),
  project: z.string().optional(),
  /** Server id; defaults to the local node. */
  server: z.string().default(LOCAL_SERVER_ID),
});
const serverQuery = z.object({ server: z.string().default(LOCAL_SERVER_ID) });

/** Validated server id from a query (404 for an unknown server). */
const serverParam = (q: unknown) => nodes.server(serverQuery.parse(q ?? {}).server).id;

const hostQuery = lazyStmt(`
  SELECT ts, cpu_pct, load1, mem_used, mem_cached, mem_total, swap_used, disk_root_used, disk_root_total, disk_docker_used, net_rx_bps, net_tx_bps
  FROM host_metrics WHERE server_id = ? AND resolution = ? AND ts >= ? ORDER BY ts`);

// Container samples of one tick share the same ts, so per-service sums group cleanly.
const containerQuery = lazyStmt(`
  SELECT ts, service, sum(cpu_pct) cpu, sum(mem_usage) mem, sum(net_rx_bps) rx, sum(net_tx_bps) tx
  FROM container_metrics WHERE server_id = ? AND resolution = ? AND ts >= ? AND compose_project = ?
  GROUP BY ts, service ORDER BY ts`);

/** Insert nulls where samples are missing so charts show gaps instead of straight lines across outages. */
function withGaps<T extends { ts: number }>(rows: T[], step: number): (T | null)[] {
  const out: (T | null)[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && rows[i]!.ts - rows[i - 1]!.ts > step * 3) out.push(null);
    out.push(rows[i]!);
  }
  return out;
}

export async function metricsRoutes(app: FastifyInstance) {
  app.get("/metrics/host", async (req): Promise<HostSeries> => {
    const { range, server } = rangeSchema.parse(req.query);
    const serverId = nodes.server(server).id;
    const r = RANGES[range];
    type Row = {
      ts: number; cpu_pct: number; load1: number | null; mem_used: number; mem_cached: number | null; mem_total: number;
      swap_used: number | null; disk_root_used: number | null; disk_root_total: number | null; disk_docker_used: number | null;
      net_rx_bps: number | null; net_tx_bps: number | null;
    };
    const rows = withGaps(hostQuery.all(serverId, r.resolution, Date.now() - r.ms) as Row[], r.step);
    const pick = <K extends keyof Row>(k: K) => rows.map((x) => (x ? (x[k] as number | null) : null));
    const last = rows.filter(Boolean).at(-1) ?? null;
    return {
      range,
      resolution: r.resolution,
      ts: rows.map((x, i) => (x ? x.ts : (rows[i - 1]?.ts ?? 0) + r.step)),
      cpuPct: pick("cpu_pct"),
      load1: pick("load1"),
      memUsed: pick("mem_used"),
      memCached: pick("mem_cached"),
      memTotal: last?.mem_total ?? 0,
      diskUsed: pick("disk_root_used"),
      diskTotal: last?.disk_root_total ?? 0,
      netRx: pick("net_rx_bps"),
      netTx: pick("net_tx_bps"),
    };
  });

  app.get("/metrics/containers", async (req): Promise<ContainerSeries> => {
    const q = rangeSchema.parse(req.query);
    if (!q.project) throw Object.assign(new Error("project is required"), { statusCode: 400 });
    const p = getProject(q.project);
    const r = RANGES[q.range];
    type Row = { ts: number; service: string; cpu: number; mem: number; rx: number; tx: number };
    const rows = containerQuery.all(p.serverId, r.resolution, Date.now() - r.ms, p.slug) as Row[];
    const tsList = [...new Set(rows.map((x) => x.ts))].sort((a, b) => a - b);
    const services = [...new Set(rows.map((x) => x.service))].sort();
    const idx = new Map(tsList.map((t, i) => [t, i]));
    const series = Object.fromEntries(
      services.map((s) => [s, { cpu: tsList.map(() => null as number | null), mem: tsList.map(() => null as number | null), rx: tsList.map(() => null as number | null), tx: tsList.map(() => null as number | null) }]),
    );
    for (const x of rows) {
      const i = idx.get(x.ts)!;
      const s = series[x.service]!;
      s.cpu[i] = Math.round(x.cpu * 10) / 10;
      s.mem[i] = x.mem;
      s.rx[i] = x.rx;
      s.tx[i] = x.tx;
    }
    return { range: q.range, resolution: r.resolution, ts: tsList, services, series };
  });

  app.get("/metrics/top", async (req): Promise<{ cpu: TopConsumer[]; mem: TopConsumer[] }> => {
    const serverId = serverParam(req.query);
    const all = containerStats.for(serverId).all();
    const names = new Map((await listAllContainers(serverId)).map((c) => [c.Id, c]));
    const toDto = (s: (typeof all)[number]): TopConsumer => ({
      id: s.id,
      name: s.name,
      composeProject: s.composeProject,
      service: s.service,
      cpuPct: s.cpuPct,
      memUsage: s.memUsage,
      memLimit: s.memLimit,
      image: names.get(s.id)?.Image ?? "",
    });
    return {
      cpu: [...all].sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 5).map(toDto),
      mem: [...all].sort((a, b) => b.memUsage - a.memUsage).slice(0, 5).map(toDto),
    };
  });
}

export async function metricsWsRoutes(app: FastifyInstance) {
  /** Live feed of one server (?server=, default local): every host sample (5s) and container batch (10s). */
  app.get<{ Querystring: { server?: string } }>("/ws/metrics/live", { websocket: true }, (socket, req) => {
    const serverId = req.query.server || LOCAL_SERVER_ID;
    const send = (msg: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(msg));
    const offHost = hostSamplers.onSample((id, s) => id === serverId && send({ type: "host", sample: s }));
    const offCtr = containerStats.onSamples((id, samples) =>
      id === serverId &&
      send({ type: "containers", t: samples[0]?.t ?? Date.now(), samples: samples.map((s) => ({ id: s.id, composeProject: s.composeProject, service: s.service, cpuPct: s.cpuPct, memUsage: s.memUsage, netRxBps: s.netRxBps, netTxBps: s.netTxBps })) }),
    );
    socket.on("close", () => {
      offHost();
      offCtr();
    });
  });
}
