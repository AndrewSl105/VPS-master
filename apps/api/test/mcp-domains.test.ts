import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { desc, eq } from "drizzle-orm";
import { db, runMigrations } from "../src/db/client";
import { auditLog, domains, projects } from "../src/db/schema";
import { setDnsResolverForTests, type DnsResolverLike } from "../src/modules/domains/dns";
import { mcpRoutes } from "../src/modules/mcp/server";
import { createToken } from "../src/modules/tokens/service";

// Fake DNS: hostnames in `pointsHere` resolve to the server, others don't exist.
const pointsHere = new Set<string>();
const resolver: DnsResolverLike = {
  resolve4: async (h) => {
    if (pointsHere.has(h)) return ["203.0.113.10"];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  },
  resolve6: async () => {
    throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
  },
};

let app: FastifyInstance;
let readTok: string;
let adminTok: string;
let deployTok: string;
let id = 0;

async function rpc(token: string, method: string, params?: unknown) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: ++id, method, params },
  });
  return res.json() as { result?: { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown>; tools?: { name: string }[] }; error?: { code: number; message: string } };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
const data = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.result!.content[0]!.text);
const lastAudit = () => db.select().from(auditLog).orderBy(desc(auditLog.id)).get()!;

beforeAll(async () => {
  runMigrations();
  setDnsResolverForTests(resolver);
  db.insert(projects).values({ id: "rc", name: "Red Cube", slug: "red-cube", repoUrl: "https://github.com/a/b.git", authType: "public" }).run();
  readTok = createToken("reader", "read", null).token;
  deployTok = createToken("deployer", "deploy", null).token;
  adminTok = createToken("assistant", "admin", null).token;
  app = Fastify();
  await app.register(rateLimit, { global: false });
  await app.register(mcpRoutes);
});
afterAll(async () => {
  setDnsResolverForTests(null);
  await app.close();
});

describe("MCP domain tools", () => {
  it("lists domain tools by scope: read sees read tools only", async () => {
    const names = (t: string) => rpc(t, "tools/list").then((r) => r.result!.tools!.map((x) => x.name));
    const read = await names(readTok);
    expect(read).toEqual(expect.arrayContaining(["list_domains", "list_compose_services", "check_domain_dns"]));
    expect(read).not.toContain("add_domain");
    expect(await names(deployTok)).not.toContain("add_domain");
    expect(await names(adminTok)).toEqual(expect.arrayContaining(["add_domain", "update_domain", "remove_domain", "sync_proxy"]));
  });

  it("read and deploy tokens cannot write", async () => {
    for (const t of [readTok, deployTok]) {
      const r = await call(t, "add_domain", { project: "red-cube", hostname: "x.example.com", service: "web", port: 80 });
      expect(r.result!.isError).toBe(true);
      expect(r.result!.content[0]!.text).toMatch(/needs "admin"/);
    }
    expect(db.select().from(domains).all()).toHaveLength(0);
  });

  it("rejects invalid input with a clear message", async () => {
    const r = await call(adminTok, "add_domain", { project: "red-cube", hostname: "not a host", service: "web", port: 80 });
    expect(r.result!.isError).toBe(true);
    expect(r.result!.content[0]!.text).toMatch(/hostname like app\.example\.com/);
    const bad = await call(adminTok, "add_domain", { project: "red-cube", hostname: "a.example.com", service: "web", port: 70000 });
    expect(bad.error?.code).toBe(-32602);
    expect(bad.error?.message).toMatch(/port/);
  });

  it("check_domain_dns works for a hostname that isn't added yet", async () => {
    const r = data(await call(readTok, "check_domain_dns", { hostname: "app.example.com" }));
    expect(r.ready).toBe(false);
    expect(r.createRecords[0]).toEqual({ type: "A", name: "app.example.com", value: "203.0.113.10" });
  });

  it("add_domain → pending_dns with DNS hint, audited with the token name", async () => {
    const r = data(await call(adminTok, "add_domain", { project: "red-cube", hostname: "app.example.com", service: "tg-video-feed", port: 8080 }));
    expect(r.domain.status).toBe("pending_dns");
    expect(r.dnsReady).toBe(false);
    expect(r.next).toMatch(/Create the DNS record/);
    const a = lastAudit();
    expect(a.action).toBe("domain.add");
    expect(a.meta).toMatchObject({ via: "mcp", token: "assistant", hostname: "app.example.com", service: "tg-video-feed" });
  });

  it("refuses duplicates and the panel's own domain", async () => {
    const dup = await call(adminTok, "add_domain", { project: "red-cube", hostname: "app.example.com", service: "x", port: 1 });
    expect(dup.result!.content[0]!.text).toMatch(/already used by project Red Cube/);
    const own = await call(adminTok, "add_domain", { project: "red-cube", hostname: "panel.example.com", service: "x", port: 1 });
    expect(own.result!.content[0]!.text).toMatch(/panel’s own domain/);
  });

  it("check_domain_dns activates a pending domain once DNS points here", async () => {
    pointsHere.add("app.example.com");
    const r = data(await call(readTok, "check_domain_dns", { hostname: "app.example.com" }));
    expect(r.ready).toBe(true);
    expect(r.activatedNow).toBe(true);
    expect(r.domain.status).toBe("active");
  });

  it("add_domain with DNS already pointing here is active right away (S3 preset)", async () => {
    pointsHere.add("s3.example.com");
    const r = data(await call(adminTok, "add_domain", { project: "red-cube", hostname: "s3.example.com", service: "minio", port: 9000, preset: "s3" }));
    expect(r.domain.status).toBe("active");
    expect(r.domain.routeOptions).toMatchObject({ readTimeoutSec: 3600, writeTimeoutSec: 3600, maxBodyMb: null });
  });

  it("update_domain sets basic auth (stored as bcrypt, never audited) and can disable", async () => {
    const r = data(await call(adminTok, "update_domain", { domain: "s3.example.com", basicAuth: { username: "ops", password: "very-secret-pw" } }));
    expect(r.domain.routeOptions.basicAuthUser).toBe("ops");
    const row = db.select().from(domains).where(eq(domains.hostname, "s3.example.com")).get()!;
    expect(row.basicAuthHash).toMatch(/^\$2[aby]\$12\$/);
    const a = lastAudit();
    expect(a.action).toBe("domain.update");
    expect(JSON.stringify(a.meta)).not.toContain("very-secret-pw");
    expect(a.meta).toMatchObject({ basicAuth: "set (ops)", token: "assistant" });

    const off = data(await call(adminTok, "update_domain", { domain: "s3.example.com", enabled: false }));
    expect(off.domain.status).toBe("disabled");
  });

  it("list_domains (read) shows status, DNS and options", async () => {
    const list = data(await call(readTok, "list_domains", { project: "red-cube" }));
    expect(list.map((d: { hostname: string; status: string }) => [d.hostname, d.status])).toEqual([
      ["app.example.com", "active"],
      ["s3.example.com", "disabled"],
    ]);
    expect(list[0].dns.ok).toBe(true);
  });

  it("sync_proxy reports Caddy's state instead of failing", async () => {
    const r = data(await call(adminTok, "sync_proxy"));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Caddy admin socket not found/);
    expect(lastAudit().action).toBe("proxy.sync");
  });

  it("remove_domain deletes it and audits", async () => {
    const r = data(await call(adminTok, "remove_domain", { domain: "app.example.com" }));
    expect(r.removed).toBe("app.example.com");
    expect(db.select().from(domains).where(eq(domains.hostname, "app.example.com")).get()).toBeUndefined();
    expect(lastAudit()).toMatchObject({ action: "domain.remove" });
    const missing = await call(adminTok, "remove_domain", { domain: "app.example.com" });
    expect(missing.result!.content[0]!.text).toMatch(/Domain not found/);
  });

  it("list_compose_services returns an empty list for a never-deployed project", async () => {
    const r = data(await call(readTok, "list_compose_services", { project: "red-cube" }));
    expect(r).toEqual({ project: "Red Cube", services: [] });
  });
});
