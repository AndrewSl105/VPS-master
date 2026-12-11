import { describe, expect, it } from "vitest";
import { computeHostSample, parseCpuTimes, parseDfBytes, parseLoadavg, parseMeminfo, parseNetDev, statfsUsage } from "./host-stats";
import type { RawHostStats } from "./agent-protocol.gen";

// Real samples from an Ubuntu 24.04 VPS (2 vCPU).
const STAT_A = `cpu  10132153 290696 3084719 46828483 16683 0 25195 0 0 0
cpu0 1393137 32418 418234 6164328 2287 0 3142 0 0 0
cpu1 1312345 29870 401002 6211234 2001 0 2900 0 0 0
intr 1462898 0 0 0 0 0 0 0 0 0
ctxt 115315
btime 1700000000
processes 7000
procs_running 1
procs_blocked 0
`;
const STAT_B = `cpu  10132253 290696 3084769 46828833 16683 0 25195 0 0 0
cpu0 1393187 32418 418259 6164503 2287 0 3142 0 0 0
cpu1 1312395 29870 401027 6211409 2001 0 2900 0 0 0
`;
const MEMINFO = `MemTotal:        4015000 kB
MemFree:          212000 kB
MemAvailable:    2015000 kB
Buffers:          100000 kB
Cached:          1500000 kB
SwapCached:            0 kB
SwapTotal:       1048572 kB
SwapFree:         548572 kB
SReclaimable:     200000 kB
`;
const NETDEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 5000000   50000    0    0    0     0          0         0  5000000   50000    0    0    0     0       0          0
  eth0: 1000000    9000    0    0    0     0          0         0   400000    3000    0    0    0     0       0          0
docker0: 777777    100    0    0    0     0          0         0   888888     100    0    0    0     0       0          0
vethab12: 1        1    0    0    0     0          0         0        1       1    0    0    0     0       0          0
`;

describe("host-stats parsers", () => {
  it("parses /proc/stat into aggregate + per-core times", () => {
    const t = parseCpuTimes(STAT_A);
    expect(t).toHaveLength(3);
    expect(t[0]!.idle).toBe(46828483 + 16683);
    expect(t[0]!.total).toBe(10132153 + 290696 + 3084719 + 46828483 + 16683 + 0 + 25195 + 0);
  });

  it("parses meminfo in bytes", () => {
    const m = parseMeminfo(MEMINFO);
    expect(m.total).toBe(4015000 * 1024);
    expect(m.used).toBe((4015000 - 2015000) * 1024);
    expect(m.cached).toBe((1500000 + 100000 + 200000) * 1024);
    expect(m.swapUsed).toBe(500000 * 1024);
  });

  it("parses loadavg", () => {
    expect(parseLoadavg("0.52 0.40 0.31 2/345 12345\n")).toEqual([0.52, 0.4, 0.31]);
    expect(parseLoadavg("")).toEqual([0, 0, 0]);
  });

  it("sums only physical interfaces", () => {
    expect(parseNetDev(NETDEV)).toEqual({ rx: 1000000, tx: 400000 });
  });

  it("computes disk usage like df", () => {
    expect(statfsUsage({ blocks: 1000, bfree: 300, bavail: 250, bsize: 4096 })).toEqual({ used: 700 * 4096, total: 950 * 4096 });
    expect(parseDfBytes("     Used     Avail\n 2867200 1024000\n")).toEqual({ used: 2867200, total: 3891200 });
    expect(parseDfBytes("df: /nope: No such file or directory\n")).toEqual({ used: 0, total: 0 });
  });

  it("computes CPU and network deltas between two readings", () => {
    const base: Omit<RawHostStats, "t" | "stat" | "netDev"> = {
      meminfo: MEMINFO,
      loadavg: "1 2 3 1/1 1",
      diskRoot: { used: 1, total: 2 },
      diskDocker: { used: 3, total: 4 },
    };
    const a = computeHostSample({ ...base, t: 1000, stat: STAT_A, netDev: NETDEV }, { cpu: null, net: null });
    expect(a.first).toBe(true);
    expect(a.sample.cpuPct).toBe(0);
    const netB = NETDEV.replace("eth0: 1000000", "eth0: 1500000");
    const b = computeHostSample({ ...base, t: 6000, stat: STAT_B, netDev: netB }, a.state);
    expect(b.first).toBe(false);
    // Δtotal = 100+50+350 = 500, Δidle = 350 → 30% busy
    expect(b.sample.cpuPct).toBe(30);
    expect(b.sample.cpuPerCore).toEqual([30, 30]);
    expect(b.sample.netRxBps).toBe(100000);
    expect(b.sample.load).toEqual([1, 2, 3]);
    expect(b.sample.diskDockerTotal).toBe(4);
  });

  it("flags the same reading seen twice instead of producing a 0% sample", () => {
    const raw = { t: 1000, stat: STAT_A, netDev: NETDEV, meminfo: MEMINFO, loadavg: "1 2 3", diskRoot: { used: 1, total: 2 }, diskDocker: { used: 1, total: 2 } };
    const a = computeHostSample(raw, { cpu: null, net: null });
    const again = computeHostSample(raw, a.state);
    expect(again.duplicate).toBe(true);
    expect(again.state).toBe(a.state);
    expect(computeHostSample({ ...raw, t: 6000, stat: STAT_B }, again.state).duplicate).toBe(false);
  });
});
