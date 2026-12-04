import fs from "node:fs";
import path from "node:path";
import type { HostKpi } from "@panel/shared";
import { config } from "../../config";
import { docker } from "../../lib/docker";

export interface HostSample {
  t: number;
  cpuPct: number;
  cpuPerCore: number[];
  load: [number, number, number];
  memUsed: number;
  memCached: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  diskRootUsed: number;
  diskRootTotal: number;
  diskDockerUsed: number;
  diskDockerTotal: number;
  netRxBps: number;
  netTxBps: number;
}

// Prefer the host's /proc (mounted read-only); fall back to our own (dev).
const procRoot = fs.existsSync(path.join(config.HOST_PROC, "stat")) ? config.HOST_PROC : "/proc";
const hostRoot = fs.existsSync(config.HOST_ROOT) ? config.HOST_ROOT : "/";
const read = (rel: string) => fs.readFileSync(path.join(procRoot, rel), "utf8");

type CpuTimes = { idle: number; total: number };

function readCpu(): CpuTimes[] {
  return read("stat")
    .split("\n")
    .filter((l) => /^cpu\d* /.test(l))
    .map((l) => {
      const v = l.trim().split(/\s+/).slice(1).map(Number);
      const idle = (v[3] ?? 0) + (v[4] ?? 0); // idle + iowait
      const total = v.slice(0, 8).reduce((a, b) => a + b, 0); // exclude guest (already in user)
      return { idle, total };
    });
}

function readMem() {
  const m = new Map<string, number>();
  for (const line of read("meminfo").split("\n")) {
    const match = /^(\w+):\s+(\d+)/.exec(line);
    if (match) m.set(match[1]!, Number(match[2]) * 1024);
  }
  const total = m.get("MemTotal") ?? 0;
  const available = m.get("MemAvailable") ?? 0;
  return {
    total,
    used: total - available,
    cached: (m.get("Cached") ?? 0) + (m.get("Buffers") ?? 0) + (m.get("SReclaimable") ?? 0),
    swapTotal: m.get("SwapTotal") ?? 0,
    swapUsed: (m.get("SwapTotal") ?? 0) - (m.get("SwapFree") ?? 0),
  };
}

const VIRTUAL_IF = /^(lo|veth|docker|br-|virbr|cni|flannel|cali|tun|tap|wg)/;

function readNet(): { rx: number; tx: number } {
  // PID 1's view = the host network namespace (our own /proc/net would be the container's).
  let text: string;
  try {
    text = read("1/net/dev");
  } catch {
    text = read("net/dev");
  }
  let rx = 0;
  let tx = 0;
  for (const line of text.split("\n").slice(2)) {
    const [ifacePart, rest] = line.split(":");
    if (!rest) continue;
    const iface = ifacePart!.trim();
    if (VIRTUAL_IF.test(iface)) continue;
    const v = rest.trim().split(/\s+/).map(Number);
    rx += v[0] ?? 0;
    tx += v[8] ?? 0;
  }
  return { rx, tx };
}

function statfs(p: string): { used: number; total: number } {
  try {
    const s = fs.statfsSync(p);
    const total = s.blocks * s.bsize;
    const avail = s.bavail * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    // Match `df`: percentage base is used + available (excludes reserved blocks).
    return { used, total: used + avail || total };
  } catch {
    return { used: 0, total: 0 };
  }
}

const RING = 120; // 10 min at 5s

class HostSampler {
  private prevCpu: CpuTimes[] | null = null;
  private prevNet: { rx: number; tx: number; t: number } | null = null;
  private ring: HostSample[] = [];
  private timer: NodeJS.Timeout | null = null;
  private dockerRoot = "/var/lib/docker";
  private dockerUsedBytes: number | null = null;
  private listeners = new Set<(s: HostSample) => void>();

  start(intervalMs = 5000) {
    if (this.timer) return;
    docker
      .info()
      .then((i: { DockerRootDir?: string }) => (this.dockerRoot = i.DockerRootDir ?? this.dockerRoot))
      .catch(() => {});
    this.refreshDockerUsage();
    setInterval(() => this.refreshDockerUsage(), 5 * 60_000).unref();
    this.sample();
    this.timer = setInterval(() => this.sample(), intervalMs);
    this.timer.unref();
  }

  /** `docker system df` is slow-ish; refresh rarely. */
  refreshDockerUsage() {
    docker
      .df()
      .then((df: { LayersSize?: number; Volumes?: { UsageData?: { Size?: number } }[]; Containers?: { SizeRw?: number }[]; BuildCache?: { Size?: number }[] }) => {
        const vols = (df.Volumes ?? []).reduce((n, v) => n + Math.max(0, v.UsageData?.Size ?? 0), 0);
        const ctrs = (df.Containers ?? []).reduce((n, c) => n + (c.SizeRw ?? 0), 0);
        const cache = (df.BuildCache ?? []).reduce((n, b) => n + (b.Size ?? 0), 0);
        this.dockerUsedBytes = (df.LayersSize ?? 0) + vols + ctrs + cache;
      })
      .catch(() => {});
  }

  onSample(fn: (s: HostSample) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private sample() {
    try {
      const now = Date.now();
      const cpu = readCpu();
      let cpuPct = 0;
      let perCore: number[] = [];
      if (this.prevCpu && this.prevCpu.length === cpu.length) {
        const pct = (a: CpuTimes, b: CpuTimes) => {
          const dt = a.total - b.total;
          return dt > 0 ? Math.max(0, Math.min(100, (1 - (a.idle - b.idle) / dt) * 100)) : 0;
        };
        cpuPct = pct(cpu[0]!, this.prevCpu[0]!);
        perCore = cpu.slice(1).map((c, i) => pct(c, this.prevCpu![i + 1]!));
      }
      this.prevCpu = cpu;

      const load = read("loadavg").split(" ").slice(0, 3).map(Number) as [number, number, number];
      const mem = readMem();
      const root = statfs(hostRoot);
      const dockerFs = statfs(path.join(hostRoot, this.dockerRoot));

      const net = readNet();
      let rxBps = 0;
      let txBps = 0;
      if (this.prevNet) {
        const dt = (now - this.prevNet.t) / 1000;
        rxBps = Math.max(0, (net.rx - this.prevNet.rx) / dt);
        txBps = Math.max(0, (net.tx - this.prevNet.tx) / dt);
      }
      this.prevNet = { ...net, t: now };

      const s: HostSample = {
        t: now,
        cpuPct: round(cpuPct),
        cpuPerCore: perCore.map(round),
        load,
        memUsed: mem.used,
        memCached: mem.cached,
        memTotal: mem.total,
        swapUsed: mem.swapUsed,
        swapTotal: mem.swapTotal,
        diskRootUsed: root.used,
        diskRootTotal: root.total,
        diskDockerUsed: dockerFs.used,
        diskDockerTotal: dockerFs.total,
        netRxBps: Math.round(rxBps),
        netTxBps: Math.round(txBps),
      };
      // The first sample has no deltas; don't publish zero CPU/network.
      if (this.prevCpu && this.ring.length === 0 && cpuPct === 0 && perCore.length === 0) return;
      this.ring.push(s);
      if (this.ring.length > RING) this.ring.shift();
      for (const fn of this.listeners) fn(s);
    } catch {
      /* transient read errors: skip this tick */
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

export const hostSampler = new HostSampler();
