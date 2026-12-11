import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { alerts, servers } from "../src/db/schema";
import { buildSlots } from "../src/modules/deploy/build-slots";
import { isSafeRepoPath, staleFiles } from "../src/modules/deploy/sync";
import { checkDns, type DnsResolverLike } from "../src/modules/domains/dns";
import { checkServersOffline, offlineAlertState } from "../src/modules/metrics/store";
import { nodes } from "../src/nodes/registry";

beforeAll(() => runMigrations());

describe("manifest sync helpers", () => {
  it("removes only files the previous deploy extracted and the new commit dropped", () => {
    expect(staleFiles(["a.txt", "src/x.js", "old/y.js"], ["a.txt", "src/x.js", "new.js"])).toEqual(["old/y.js"]);
    expect(staleFiles([], ["a"])).toEqual([]);
  });

  it("accepts only plain relative paths for deletion", () => {
    expect(isSafeRepoPath("src/app.js")).toBe(true);
    expect(isSafeRepoPath(".env.example")).toBe(true);
    for (const bad of ["", "/etc/passwd", "../x", "a/../../b", "a//b", "./a", "a\nb"]) expect(isSafeRepoPath(bad)).toBe(false);
  });
});

describe("build slots", () => {
  it("lets at most N builds run per server and hands slots over in order", async () => {
    const r1 = await buildSlots.acquire("s", 2);
    const r2 = await buildSlots.acquire("s", 2);
    const other = await buildSlots.acquire("other", 2); // another server is independent
    let third = false;
    const waits: number[] = [];
    const p3 = buildSlots.acquire("s", 2, undefined, (n) => waits.push(n)).then((r) => ((third = true), r));
    await new Promise((r) => setTimeout(r, 20));
    expect(third).toBe(false);
    expect(waits).toEqual([2]);
    r1();
    const r3 = await p3;
    expect(third).toBe(true);
    r2();
    r3();
    other();
  });

  it("stops waiting when the deploy is cancelled", async () => {
    const r1 = await buildSlots.acquire("c", 1);
    const ac = new AbortController();
    const p = buildSlots.acquire("c", 1, ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow(/Cancelled/);
    r1();
    (await buildSlots.acquire("c", 1))();
  });
});

describe("DNS pointing at another server of the panel", () => {
  it("names that server", async () => {
    db.insert(servers).values({ id: "dn1", name: "berlin-1", transport: "ssh", dataDir: "/var/lib/panel-node", publicIpv4: "198.51.100.77" }).run();
    const resolver: DnsResolverLike = { resolve4: async () => ["198.51.100.77"], resolve6: async () => [] };
    const r = await checkDns("app.example.com", { ipv4: "203.0.113.10", ipv6: null }, resolver);
    expect(r.code).toBe("wrong_ip");
    expect(r.message).toContain('"berlin-1"');
  });
});

describe("server_offline alert", () => {
  it("fires after 2 minutes offline and resolves when back", () => {
    expect(offlineAlertState("offline", undefined, 1000)).toEqual({ since: 1000, firing: false });
    expect(offlineAlertState("offline", 1000, 1000 + 119_000).firing).toBe(false);
    expect(offlineAlertState("host_key_mismatch", 1000, 1000 + 120_000).firing).toBe(true);
    expect(offlineAlertState("online", 1000, 999_999)).toEqual({ since: undefined, firing: false });
  });

  it("opens one alert per server and resolves it", () => {
    db.insert(servers)
      .values({ id: "off1", name: "tokyo-1", transport: "ssh", status: "offline", dataDir: "/var/lib/panel-node", dockerVersion: "27.0" })
      .run();
    nodes.setStatus("off1", "offline", "gone");
    const t0 = Date.now();
    checkServersOffline(t0);
    checkServersOffline(t0 + 3 * 60_000);
    checkServersOffline(t0 + 4 * 60_000);
    const open = () => db.select().from(alerts).all().filter((a) => a.kind === "server_offline" && !a.resolvedAt);
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ subject: "tokyo-1", serverId: "off1" });
    nodes.setStatus("off1", "online");
    checkServersOffline(t0 + 5 * 60_000);
    expect(open()).toHaveLength(0);
  });
});
