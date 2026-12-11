import type Docker from "dockerode";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, dockerOf } from "../../lib/docker";
import { nodes } from "../../nodes/registry";

export interface ContainerSample {
  t: number;
  id: string;
  name: string;
  composeProject: string | null;
  service: string | null;
  cpuPct: number;
  memUsage: number;
  memLimit: number;
  netRxBps: number;
  netTxBps: number;
  blkReadBps: number;
  blkWriteBps: number;
}

interface Totals {
  t: number;
  rx: number;
  tx: number;
  rd: number;
  wr: number;
}

interface RawStats {
  read: string;
  cpu_stats: { cpu_usage: { total_usage: number; percpu_usage?: number[] }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: { op: string; value: number }[] | null };
}

const RING = 60;

type Listener = (serverId: string, samples: ContainerSample[]) => void;

/**
 * Polls `docker stats` (one-shot, in parallel) for running containers of one node every 10s; keeps
 * latest + short history.
 */
class ContainerStatsCollector {
  private latestById = new Map<string, ContainerSample>();
  private totals = new Map<string, Totals>();
  private restarts = new Map<string, { restartCount: number; startedAt: string | null }>();
  /** Per compose project: summed CPU% history for sparklines. */
  private projectRing = new Map<string, number[]>();
  private running = false;
  private started = false;
  private timer: NodeJS.Timeout | null = null;
  private tick = 0;

  constructor(
    readonly serverId: string,
    private emit: Listener,
  ) {}

  start(intervalMs = 10_000) {
    if (this.started) return;
    this.started = true;
    const tick = () => {
      if (this.running) return;
      this.running = true;
      this.collect()
        .catch(() => {})
        .finally(() => (this.running = false));
    };
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  private async collect() {
    const docker = dockerOf(this.serverId);
    const list = await docker.listContainers({ all: true });
    const running = list.filter((c) => c.State === "running");
    const now = Date.now();
    const samples = (await Promise.all(running.map((c) => this.sampleOne(c, now)))).filter((s): s is ContainerSample => !!s);

    // Restart counts/startedAt: refresh every ~60s, or immediately for containers we haven't seen.
    const fullInspect = this.tick++ % 6 === 0;
    await Promise.all(
      list.map(async (c) => {
        if (!fullInspect && this.restarts.has(c.Id)) return;
        try {
          const info = await docker.getContainer(c.Id).inspect();
          this.restarts.set(c.Id, {
            restartCount: info.RestartCount,
            startedAt: info.State.Running ? info.State.StartedAt : null,
          });
        } catch {
          /* container vanished */
        }
      }),
    );

    const alive = new Set(list.map((c) => c.Id));
    for (const id of [...this.latestById.keys()]) if (!alive.has(id) || !running.some((r) => r.Id === id)) this.latestById.delete(id);
    for (const id of [...this.totals.keys()]) if (!alive.has(id)) this.totals.delete(id);
    for (const id of [...this.restarts.keys()]) if (!alive.has(id)) this.restarts.delete(id);
    for (const s of samples) this.latestById.set(s.id, s);

    const byProject = new Map<string, number>();
    for (const s of samples) if (s.composeProject) byProject.set(s.composeProject, (byProject.get(s.composeProject) ?? 0) + s.cpuPct);
    for (const [proj, ring] of this.projectRing) if (!byProject.has(proj)) ring.push(0);
    for (const [proj, cpu] of byProject) {
      const ring = this.projectRing.get(proj) ?? [];
      ring.push(Math.round(cpu * 10) / 10);
      this.projectRing.set(proj, ring);
    }
    for (const ring of this.projectRing.values()) while (ring.length > RING) ring.shift();

    this.emit(this.serverId, samples);
  }

  private async sampleOne(c: Docker.ContainerInfo, now: number): Promise<ContainerSample | null> {
    try {
      const s = (await dockerOf(this.serverId).getContainer(c.Id).stats({ stream: false })) as unknown as RawStats;
      const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
      const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
      const cpus = s.cpu_stats.online_cpus ?? s.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
      const cpuPct = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
      const ms = s.memory_stats;
      // Like `docker stats`: exclude page cache (cgroup v2: inactive_file, v1: total_inactive_file).
      const cache = ms.stats?.inactive_file ?? ms.stats?.total_inactive_file ?? 0;
      const memUsage = Math.max(0, (ms.usage ?? 0) - cache);

      let rx = 0;
      let tx = 0;
      for (const n of Object.values(s.networks ?? {})) {
        rx += n.rx_bytes;
        tx += n.tx_bytes;
      }
      let rd = 0;
      let wr = 0;
      for (const e of s.blkio_stats?.io_service_bytes_recursive ?? []) {
        if (e.op.toLowerCase() === "read") rd += e.value;
        if (e.op.toLowerCase() === "write") wr += e.value;
      }
      const prev = this.totals.get(c.Id);
      this.totals.set(c.Id, { t: now, rx, tx, rd, wr });
      const dt = prev ? (now - prev.t) / 1000 : 0;
      const rate = (cur: number, p?: number) => (prev && dt > 0 && p !== undefined ? Math.max(0, (cur - p) / dt) : 0);

      return {
        t: now,
        id: c.Id,
        name: (c.Names?.[0] ?? "").replace(/^\//, ""),
        composeProject: c.Labels?.[COMPOSE_PROJECT_LABEL] ?? null,
        service: c.Labels?.[COMPOSE_SERVICE_LABEL] ?? null,
        cpuPct: Math.round(cpuPct * 10) / 10,
        memUsage,
        memLimit: ms.limit ?? 0,
        netRxBps: Math.round(rate(rx, prev?.rx)),
        netTxBps: Math.round(rate(tx, prev?.tx)),
        blkReadBps: Math.round(rate(rd, prev?.rd)),
        blkWriteBps: Math.round(rate(wr, prev?.wr)),
      };
    } catch {
      return null;
    }
  }

  get(id: string) {
    return this.latestById.get(id) ?? null;
  }

  restartInfo(id: string) {
    return this.restarts.get(id) ?? null;
  }

  all() {
    return [...this.latestById.values()];
  }

  projectCpu(slug: string): { pct: number | null; spark: number[] } {
    const ring = this.projectRing.get(slug);
    return { pct: ring?.length ? (ring.at(-1) ?? null) : null, spark: ring ? [...ring] : [] };
  }
}

/** One collector per node; listeners get every node's batches with its server id. */
class ContainerStatsCollectors {
  private collectors = new Map<string, ContainerStatsCollector>();
  private listeners = new Set<Listener>();

  for(serverId: string): ContainerStatsCollector {
    let c = this.collectors.get(serverId);
    if (!c) {
      c = new ContainerStatsCollector(serverId, (id, samples) => {
        for (const fn of this.listeners) fn(id, samples);
      });
      this.collectors.set(serverId, c);
    }
    return c;
  }

  /** Stop and forget a node's collector (server removed). */
  remove(serverId: string) {
    this.collectors.get(serverId)?.stop();
    this.collectors.delete(serverId);
  }

  startAll(intervalMs = 10_000) {
    for (const id of nodes.readyIds()) {
      try {
        this.for(id).start(intervalMs);
      } catch {
        /* transport not available (yet) */
      }
    }
  }

  onSamples(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export const containerStats = new ContainerStatsCollectors();
