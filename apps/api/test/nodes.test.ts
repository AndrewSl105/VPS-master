import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { db, runMigrations } from "../src/db/client";
import { domains, projects, servers } from "../src/db/schema";
import { ulid } from "../src/lib/ids";
import { buildCaddyConfig } from "../src/modules/domains/caddy";
import { assertInsideRoots } from "../src/nodes/local";
import { LOCAL_SERVER_ID, nodes } from "../src/nodes/registry";

beforeAll(() => runMigrations());

describe("LocalTransport", () => {
  const projectsDir = path.join(config.DATA_DIR, "projects");

  it("is the transport of the local server", () => {
    const t = nodes.get(LOCAL_SERVER_ID);
    expect(t.kind).toBe("local");
    expect(t.dataDir).toBe(config.DATA_DIR);
  });

  it("refuses paths outside the project directories", async () => {
    const fsApi = nodes.get(LOCAL_SERVER_ID).fs;
    await expect(fsApi.readFile(path.join(config.DATA_DIR, "panel.db"))).rejects.toThrow(/allowed roots/);
    await expect(fsApi.readFile(path.join(config.DATA_DIR, ".env.panel"))).rejects.toThrow(/allowed roots/);
    await expect(fsApi.writeFile("/etc/passwd", "x")).rejects.toThrow(/allowed roots/);
    await expect(fsApi.exists(`${projectsDir}/../panel.db`)).rejects.toThrow(/allowed roots/);
    await expect(fsApi.rm(projectsDir, { recursive: true })).rejects.toThrow(/node root/);
    expect(() => assertInsideRoots("relative/path", [projectsDir])).toThrow(/absolute/);
    expect(() => assertInsideRoots(`${projectsDir}-evil/x`, [projectsDir])).toThrow(/allowed roots/);
  });

  it("writes files atomically with the requested mode", async () => {
    const t = nodes.get(LOCAL_SERVER_ID);
    const dir = path.join(projectsDir, "demo", "repo");
    await t.fs.mkdirp(dir);
    const file = path.join(dir, ".env");
    await t.fs.writeFile(file, "A=1\n", 0o600);
    await t.fs.writeFile(file, "A=2\n", 0o600);
    expect((await t.fs.readFile(file)).toString()).toBe("A=2\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([".env"]); // no temp files left behind
    await t.fs.rm(path.join(projectsDir, "demo"), { recursive: true });
    expect(await t.fs.exists(dir)).toBe(false);
  });

  it("runs commands with a clean environment", async () => {
    process.env.PANEL_SHOULD_NOT_LEAK = "secret-value";
    const res = await nodes.get(LOCAL_SERVER_ID).exec("env", [], { env: { EXTRA: "1" } });
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain("PANEL_SHOULD_NOT_LEAK");
    expect(res.stdout).not.toContain("PANEL_MASTER_KEY");
    expect(res.stdout).toContain("EXTRA=1");
  });

  it("pipes a stream to stdin", async () => {
    const res = await nodes.get(LOCAL_SERVER_ID).exec("cat", [], { input: Readable.from(["a", "b"]) });
    expect(res.stdout).toBe("ab");
  });

  it("reads only allowlisted host files", async () => {
    const t = nodes.get(LOCAL_SERVER_ID);
    await expect(t.readHostFile("/etc/shadow")).rejects.toThrow(/not allowed/);
    await expect(t.readHostFile("/etc/../etc/shadow")).rejects.toThrow(/not allowed/);
    const hostname = await t.readHostFile("/etc/hostname"); // allowed: string, or null when missing
    expect(hostname === null || typeof hostname === "string").toBe(true);
  });
});

describe("node registry", () => {
  it("knows the local server and rejects unknown ones", () => {
    expect(nodes.ids()[0]).toBe(LOCAL_SERVER_ID);
    expect(() => nodes.get("nope")).toThrow(/not found/);
  });

  it("refuses an agent server without an enrolled agent", () => {
    db.insert(servers).values({ id: "ag1", name: "agent-one", transport: "agent", dataDir: "/var/lib/panel-node" }).run();
    expect(() => nodes.get("ag1")).toThrow(/no enrolled agent/);
  });

  it("refuses an SSH server that hasn't finished setup", () => {
    db.insert(servers).values({ id: "ssh1", name: "ssh-one", transport: "ssh", status: "onboarding", dataDir: "/var/lib/panel-node" }).run();
    expect(() => nodes.get("ssh1")).toThrow(/not set up/);
    expect(() => nodes.docker("ssh1")).toThrow(/not set up/);
    expect(nodes.readyIds()).not.toContain("ssh1");
  });
});

describe("Caddy config per server", () => {
  beforeAll(() => {
    db.insert(servers).values({ id: "n2", name: "node-two", transport: "ssh", dataDir: "/var/lib/panel-node", publicIpv4: "198.51.100.2" }).run();
    db.insert(projects).values({ id: "pl", name: "Local app", slug: "local-app", repoUrl: "u", authType: "public" }).run();
    db.insert(projects).values({ id: "pr", name: "Remote app", slug: "remote-app", repoUrl: "u", authType: "public", serverId: "n2" }).run();
    db.insert(domains).values({ id: ulid(), projectId: "pl", serviceName: "web", containerPort: 80, hostname: "l.example.com", status: "active" }).run();
    db.insert(domains).values({ id: ulid(), projectId: "pr", serviceName: "web", containerPort: 80, hostname: "r.example.com", status: "active" }).run();
  });

  type Route = { match: { host: string[] }[] };
  const hosts = (serverId: string) => (buildCaddyConfig(serverId).apps.http.servers.srv0.routes as Route[]).map((r) => r.match[0]!.host[0]);

  it("routes each node's domains only on that node", () => {
    expect(hosts(LOCAL_SERVER_ID)).toContain("l.example.com");
    expect(hosts(LOCAL_SERVER_ID)).not.toContain("r.example.com");
    expect(hosts("n2")).toEqual(["r.example.com"]);
  });

  it("puts the panel's own domain only on the panel's node", () => {
    expect(hosts(LOCAL_SERVER_ID)[0]).toBe("panel.example.com");
    expect(hosts("n2")).not.toContain("panel.example.com");
  });

  it("points Caddy's admin listener at the socket inside that node's Caddy container", () => {
    expect(buildCaddyConfig("n2").admin).toEqual({ listen: "unix//run/caddy-admin/admin.sock" });
    expect(buildCaddyConfig(LOCAL_SERVER_ID).admin).toEqual({ listen: `unix/${process.env.CADDY_ADMIN_SOCKET}` });
  });
});

describe("ulid", () => {
  it("is monotonic within the same millisecond", () => {
    const ids = Array.from({ length: 200 }, () => ulid(1_800_000_000_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("Docker routes per server", () => {
  it("are served under /api/servers/:serverId and as local aliases", async () => {
    const Fastify = (await import("fastify")).default;
    const { dockerRoutes } = await import("../src/modules/docker/routes");
    const app = Fastify();
    await app.register(dockerRoutes, { prefix: "/api/servers/:serverId" });
    await app.register(dockerRoutes, { prefix: "/api" });
    const unknown = await app.inject({ method: "GET", url: "/api/servers/nope/containers" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "server_not_found" });
    // Known server / alias: the route exists (Docker itself is absent in tests, hence not a 404).
    expect((await app.inject({ method: "GET", url: "/api/servers/local/containers" })).statusCode).not.toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/containers" })).statusCode).not.toBe(404);
    await app.close();
  });
});
