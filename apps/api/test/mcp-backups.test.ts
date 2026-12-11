import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { desc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { auditLog, backupRuns, projects } from "../src/db/schema";
import { mcpRoutes } from "../src/modules/mcp/server";
import { createToken } from "../src/modules/tokens/service";

let app: FastifyInstance;
let readTok: string;
let deployTok: string;
let adminTok: string;
let id = 0;

async function rpc(token: string, method: string, params?: unknown) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: ++id, method, params },
  });
  return res.json() as { result?: { content: { text: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { code: number; message: string } };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
const data = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.result!.content[0]!.text);
const names = (t: string) => rpc(t, "tools/list").then((r) => r.result!.tools!.map((x) => x.name));

beforeAll(async () => {
  runMigrations();
  db.insert(projects).values({ id: "bk", name: "Shop", slug: "shop", repoUrl: "https://github.com/a/b.git", authType: "public" }).run();
  db.insert(backupRuns)
    .values({ id: "RUN1", kind: "project", trigger: "manual", projectId: "bk", status: "failed", log: "line 1\nline 2\nline 3", error: "1 of 1 target(s) failed" })
    .run();
  readTok = createToken("reader", "read", null).token;
  deployTok = createToken("deployer", "deploy", null).token;
  adminTok = createToken("assistant", "admin", null).token;
  app = Fastify();
  await app.register(rateLimit, { global: false });
  await app.register(mcpRoutes);
});
afterAll(async () => {
  await app.close();
});

describe("MCP backup tools", () => {
  it("are listed by scope; there is no restore tool", async () => {
    const read = await names(readTok);
    expect(read).toEqual(expect.arrayContaining(["get_backup_status", "list_backup_runs", "get_backup_run", "get_project_backup", "list_backup_snapshots"]));
    expect(read).not.toContain("run_backup");
    expect(await names(deployTok)).toContain("run_backup");
    expect(await names(deployTok)).not.toContain("set_project_backup");
    const admin = await names(adminTok);
    expect(admin).toContain("set_project_backup");
    expect(admin.some((n) => n.includes("restore"))).toBe(false);
  });

  it("get_backup_status says what is missing", async () => {
    const s = data(await call(readTok, "get_backup_status"));
    expect(s.ready).toBe(false);
    expect(s.storage).toBeNull();
    expect(s.backupKey.exists).toBe(false);
    expect(s.missing).toHaveLength(2);
    expect(s.projects.find((p: { name: string }) => p.name === "Shop").lastRun.status).toBe("failed");
  });

  it("lists runs without logs and returns the log tail of one run", async () => {
    const runs = data(await call(readTok, "list_backup_runs", { project: "Shop" }));
    expect(runs).toHaveLength(1);
    expect(runs[0].project).toBe("Shop");
    expect(runs[0]).not.toHaveProperty("log");
    const one = data(await call(readTok, "get_backup_run", { runId: "RUN1", tail: 2 }));
    expect(one.log).toBe("line 2\nline 3");
    expect((await call(readTok, "get_backup_run", { runId: "nope" })).result!.isError).toBe(true);
  });

  it("run_backup refuses without storage", async () => {
    const r = await call(deployTok, "run_backup", { kind: "project", project: "shop" });
    expect(r.result!.isError).toBe(true);
    expect(r.result!.content[0]!.text).toMatch(/storage/i);
  });

  it("set_project_backup changes only the given fields and validates them", async () => {
    const r = data(await call(adminTok, "set_project_backup", { project: "shop", targets: ["files", "postgres:db"], schedule: "0 4 * * *" }));
    expect(r.policy).toMatchObject({ enabled: false, schedule: "0 4 * * *", targets: ["files", "postgres:db"], keepDaily: 7 });
    const r2 = data(await call(adminTok, "set_project_backup", { project: "shop", enabled: true }));
    expect(r2.policy).toMatchObject({ enabled: true, schedule: "0 4 * * *", targets: ["files", "postgres:db"] });
    const audit = db.select().from(auditLog).orderBy(desc(auditLog.id)).get()!;
    expect(audit.action).toBe("backup.project_policy_update");

    const bad = await call(adminTok, "set_project_backup", { project: "shop", schedule: "every day" });
    expect(bad.result!.isError).toBe(true);
    expect(bad.result!.content[0]!.text).toMatch(/schedule: Invalid cron/);
  });
});
