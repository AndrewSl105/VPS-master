// Pure parsers for Linux host metrics. Input is raw file text (/proc/*) or statfs numbers, so the
// same code serves the panel (local /host/proc), SSH nodes (`cat` output) and the agent.

// DiskUsage and RawHostStats are part of the agent protocol (generated from proto/agent-protocol.schema.json).
import type { DiskUsage, RawHostStats } from "./agent-protocol.gen";

export interface CpuTimes {
  idle: number;
  total: number;
}

/** Aggregate (index 0) and per-core CPU times from /proc/stat. */
export function parseCpuTimes(stat: string): CpuTimes[] {
  return stat
    .split("\n")
    .filter((l) => /^cpu\d* /.test(l))
    .map((l) => {
      const v = l.trim().split(/\s+/).slice(1).map(Number);
      const idle = (v[3] ?? 0) + (v[4] ?? 0); // idle + iowait
      const total = v.slice(0, 8).reduce((a, b) => a + b, 0); // exclude guest (already in user)
      return { idle, total };
    });
}

/** Busy percentage between two readings of the same CPU, 0–100. */
export function cpuBusyPct(cur: CpuTimes, prev: CpuTimes): number {
  const dt = cur.total - prev.total;
  return dt > 0 ? Math.max(0, Math.min(100, (1 - (cur.idle - prev.idle) / dt) * 100)) : 0;
}

export interface MemInfo {
  total: number;
  used: number;
  cached: number;
  swapTotal: number;
  swapUsed: number;
}

/** /proc/meminfo → bytes. used = total − available (what `free` calls used + what can't be reclaimed). */
export function parseMeminfo(text: string): MemInfo {
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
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

export function parseLoadavg(text: string): [number, number, number] {
  const v = text.trim().split(/\s+/).slice(0, 3).map(Number);
  return [v[0] || 0, v[1] || 0, v[2] || 0];
}

const VIRTUAL_IF = /^(lo|veth|docker|br-|virbr|cni|flannel|cali|tun|tap|wg)/;

/** Total rx/tx bytes over physical interfaces from /proc/net/dev. */
export function parseNetDev(text: string): { rx: number; tx: number } {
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

/** statfs numbers → usage like `df`: the percentage base is used + available (reserved blocks excluded). */
export function statfsUsage(s: { blocks: number; bfree: number; bavail: number; bsize: number }): DiskUsage {
  const total = s.blocks * s.bsize;
  const avail = s.bavail * s.bsize;
  const used = (s.blocks - s.bfree) * s.bsize;
  return { used, total: used + avail || total };
}

/**
 * `df -B1 --output=used,avail <path>` → usage (same base as statfsUsage). Returns zeros when the
 * output has no data row (path missing).
 */
export function parseDfBytes(text: string): DiskUsage {
  const row = text
    .trim()
    .split("\n")
    .slice(1)
    .find((l) => /^\s*\d+\s+\d+/.test(l));
  if (!row) return { used: 0, total: 0 };
  const [used = 0, avail = 0] = row.trim().split(/\s+/).map(Number);
  return { used, total: used + avail };
}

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

/** State carried between two readings (CPU and network are deltas). */
export interface HostSampleState {
  cpu: CpuTimes[] | null;
  net: { rx: number; tx: number; t: number } | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Turn a raw reading into a sample, using `prev` for deltas. Returns the sample and the state for the
 * next call. The first reading has no deltas (CPU/network are 0).
 */
export function computeHostSample(
  raw: RawHostStats,
  prev: HostSampleState,
): { sample: HostSample; state: HostSampleState; first: boolean; duplicate: boolean } {
  // The same reading twice (an agent's pushed sample read again before the next push) has no deltas:
  // publishing it would show 0% CPU and 0 B/s. The caller skips it.
  const duplicate = !!prev.net && prev.net.t === raw.t;
  const cpu = parseCpuTimes(raw.stat);
  let cpuPct = 0;
  let perCore: number[] = [];
  const first = !prev.cpu || prev.cpu.length !== cpu.length;
  if (!first) {
    cpuPct = cpuBusyPct(cpu[0]!, prev.cpu![0]!);
    perCore = cpu.slice(1).map((c, i) => cpuBusyPct(c, prev.cpu![i + 1]!));
  }
  const mem = parseMeminfo(raw.meminfo);
  const net = parseNetDev(raw.netDev);
  let rxBps = 0;
  let txBps = 0;
  if (prev.net) {
    const dt = (raw.t - prev.net.t) / 1000;
    if (dt > 0) {
      rxBps = Math.max(0, (net.rx - prev.net.rx) / dt);
      txBps = Math.max(0, (net.tx - prev.net.tx) / dt);
    }
  }
  if (duplicate) return { first, duplicate, state: prev, sample: undefined as unknown as HostSample };
  return {
    first,
    duplicate,
    state: { cpu, net: { ...net, t: raw.t } },
    sample: {
      t: raw.t,
      cpuPct: round1(cpuPct),
      cpuPerCore: perCore.map(round1),
      load: parseLoadavg(raw.loadavg),
      memUsed: mem.used,
      memCached: mem.cached,
      memTotal: mem.total,
      swapUsed: mem.swapUsed,
      swapTotal: mem.swapTotal,
      diskRootUsed: raw.diskRoot.used,
      diskRootTotal: raw.diskRoot.total,
      diskDockerUsed: raw.diskDocker.used,
      diskDockerTotal: raw.diskDocker.total,
      netRxBps: Math.round(rxBps),
      netTxBps: Math.round(txBps),
    },
  };
}
