import { computeHostSample, type HostKpi, type HostSample, type HostSampleState } from "@panel/shared";
import { dockerOf } from "../../lib/docker";
import { nodes } from "../../nodes/registry";

export type { HostSample };

const RING = 120; // 10 min at 5s

type Listener = (serverId: string, s: HostSample) => void;

/** Host metrics of one node: raw readings through its transport, parsed by the shared parsers. */
class HostSampler {
  private state: HostSampleState = { cpu: null, net: null };
  private ring: HostSample[] = [];
  private timer: NodeJS.Timeout | null = null;
  private dockerRoot = "/var/lib/docker";
  private dockerUsedBytes: number | null = null;
  private busy = false;

  constructor(
    readonly serverId: string,
    private emit: Listener,
  ) {}

  start(intervalMs = 5000) {
    if (this.timer) return;
    dockerOf(this.serverId)
      .info()
      .then((i: { DockerRootDir?: string }) => (this.dockerRoot = i.DockerRootDir ?? this.dockerRoot))
      .catch(() => {});
    this.refreshDockerUsage();
    setInterval(() => this.refreshDockerUsage(), 5 * 60_000).unref();
    void this.sample();
    this.timer = setInterval(() => void this.sample(), intervalMs);
    this.timer.unref();
  }

  /** `docker system df` is slow-ish; refresh rarely. */
  refreshDockerUsage() {
    dockerOf(this.serverId)
      .df()
      .then((df: { LayersSize?: number; Volumes?: { UsageData?: { Size?: number } }[]; Containers?: { SizeRw?: number }[]; BuildCache?: { Size?: number }[] }) => {
        const vols = (df.Volumes ?? []).reduce((n, v) => n + Math.max(0, v.UsageData?.Size ?? 0), 0);
        const ctrs = (df.Containers ?? []).reduce((n, c) => n + (c.SizeRw ?? 0), 0);
        const cache = (df.BuildCache ?? []).reduce((n, b) => n + (b.Size ?? 0), 0);
        this.dockerUsedBytes = (df.LayersSize ?? 0) + vols + ctrs + cache;
      })
      .catch(() => {});
  }

  private async sample() {
    if (this.busy) return;
    this.busy = true;
    try {
      const raw = await nodes.get(this.serverId).readHostStats({ dockerRoot: this.dockerRoot });
      const { sample, state, first } = computeHostSample(raw, this.state);
      this.state = state;
      // The first sample has no deltas; don't publish zero CPU/network.
      if (first) return;
      this.ring.push(sample);
      if (this.ring.length > RING) this.ring.shift();
      this.emit(this.serverId, sample);
    } catch {
      /* transient read errors (or node offline): skip this tick */
    } finally {
      this.busy = false;
    }
  }

  latest(): HostSample | null {
    return this.ring.at(-1) ?? null;
  }

  kpi(): HostKpi | null {
    const s = this.latest();
    if (!s) return null;
    const last = this.ring.slice(-60);
    return {
      cpu: { pct: s.cpuPct, load: s.load, spark: last.map((x) => x.cpuPct) },
      mem: {
        used: s.memUsed,
        cached: s.memCached,
        total: s.memTotal,
        swapUsed: s.swapUsed,
        spark: last.map((x) => round((x.memUsed / (x.memTotal || 1)) * 100)),
      },
      disk: {
        used: s.diskRootUsed,
        total: s.diskRootTotal,
        dockerUsed: this.dockerUsedBytes,
        spark: last.map((x) => round((x.diskRootUsed / (x.diskRootTotal || 1)) * 100)),
      },
      net: { rxBps: s.netRxBps, txBps: s.netTxBps, rxSpark: last.map((x) => x.netRxBps), txSpark: last.map((x) => x.netTxBps) },
    };
  }
}

const round = (n: number) => Math.round(n * 10) / 10;

/** One sampler per node; listeners get samples of every node with its server id. */
class HostSamplers {
  private samplers = new Map<string, HostSampler>();
  private listeners = new Set<Listener>();

  for(serverId: string): HostSampler {
    let s = this.samplers.get(serverId);
    if (!s) {
      s = new HostSampler(serverId, (id, sample) => {
        for (const fn of this.listeners) fn(id, sample);
      });
      this.samplers.set(serverId, s);
    }
    return s;
  }

  /** Start sampling every known node. */
  startAll(intervalMs = 5000) {
    for (const id of nodes.ids()) {
      try {
        this.for(id).start(intervalMs);
      } catch {
        /* transport not available (yet) */
      }
    }
  }

  kpi(serverId: string): HostKpi | null {
    return this.samplers.get(serverId)?.kpi() ?? null;
  }

  onSample(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export const hostSamplers = new HostSamplers();
