import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations, sqlite } from "../src/db/client";
import { containerMetrics, hostMetrics, servers } from "../src/db/schema";
import { rollup } from "../src/modules/metrics/store";

const MIN = 60_000;

describe("metrics rollup per server", () => {
  const base = 1_800_000_000_000 - (1_800_000_000_000 % (15 * MIN)); // aligned to a 15-min bucket

  beforeAll(() => {
    runMigrations();
    db.insert(servers).values({ id: "n2", name: "node-two", transport: "ssh", dataDir: "/var/lib/panel-node" }).run();
    for (const [serverId, cpu] of [["local", 10], ["n2", 50]] as const) {
      for (const dt of [0, 5_000, 10_000]) {
        db.insert(hostMetrics).values({ serverId, ts: base + dt, resolution: "raw", cpuPct: cpu + dt / 5_000, memUsed: 1, memTotal: 2 }).run();
        db.insert(containerMetrics).values({ serverId, ts: base + dt, resolution: "raw", containerId: "c1", composeProject: "app", cpuPct: cpu, memUsage: 1 }).run();
      }
    }
    rollup(base + 2 * MIN);
  });

  it("aggregates host rows into 1m buckets separately for each server", () => {
    const rows = sqlite.prepare("SELECT server_id, ts, cpu_pct FROM host_metrics WHERE resolution = '1m' ORDER BY server_id").all();
    expect(rows).toEqual([
      { server_id: "local", ts: base, cpu_pct: 11 },
      { server_id: "n2", ts: base, cpu_pct: 51 },
    ]);
  });

  it("aggregates container rows per server even when container ids collide", () => {
    const rows = sqlite.prepare("SELECT server_id, container_id, cpu_pct FROM container_metrics WHERE resolution = '1m' ORDER BY server_id").all();
    expect(rows).toEqual([
      { server_id: "local", container_id: "c1", cpu_pct: 10 },
      { server_id: "n2", container_id: "c1", cpu_pct: 50 },
    ]);
  });
});
