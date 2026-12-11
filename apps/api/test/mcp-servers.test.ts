import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { desc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { auditLog, projects, servers } from "../src/db/schema";
import { mcpRoutes } from "../src/modules/mcp/server";
import { createToken } from "../src/modules/tokens/service";

let app: FastifyInstance;
let readTok: string;
let adminTok: string;
let id = 0;

async function rpc(token: string, method: string, params?: unknown) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: { jsonrpc: "2.0", id: ++id, method, params },
  });
  return res.json() as { result?: { content: { text: string }[]; isError?: boolean; tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] } };
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => rpc(token, "tools/call", { name, arguments: args });
const text = (r: Awaited<ReturnType<typeof call>>) => r.result!.content[0]!.text;
const data = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(text(r));

beforeAll(async () => {
  runMigrations();
  readTok = createToken("reader", "read", null).token;
  adminTok = createToken("assistant", "admin", null).token;
  app = Fastify();
  await app.register(rateLimit, { global: false });
  await app.register(mcpRoutes);
});
afterAll(() => app.close());

describe("MCP server tools", () => {
  it("exposes server tools by scope and a server argument on host tools", async () => {
    const tools = (await rpc(readTok, "tools/list")).result!.tools!;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_servers", "get_server"]));
    expect(names).not.toContain("server_action");
    for (const t of ["list_containers", "get_server_status", "cleanup_dry_run"]) {
      expect(tools.find((x) => x.name === t)!.inputSchema!.properties).toHaveProperty("server");
    }
    const admin = (await rpc(adminTok, "tools/list")).result!.tools!.map((t) => t.name);
    expect(admin).toEqual(expect.arrayContaining(["server_action", "run_cleanup", "create_server_join_token"]));
    expect(admin.some((n) => /password|add_server/.test(n))).toBe(false); // passwords never go through MCP
  });

  it("with one server the argument may be omitted", async () => {
    const list = data(await call(readTok, "list_servers"));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "local", name: "local", transport: "local" });
    const status = await call(readTok, "get_server_status");
    expect(status.result!.isError).toBeFalsy();
  });

  it("with several servers it must be named, and errors list the choices", async () => {
    db.insert(servers)
      .values({ id: "s2", name: "berlin-1", transport: "ssh", status: "offline", host: "198.51.100.5", dataDir: "/var/lib/panel-node", dockerVersion: "27.0", publicIpv4: "198.51.100.5" })
      .run();
    const r = await call(readTok, "get_server_status");
    expect(r.result!.isError).toBe(true);
    expect(text(r)).toMatch(/pass "server" \(one of: local, berlin-1\)/);
    const unknown = await call(readTok, "get_server", { server: "nope" });
    expect(text(unknown)).toMatch(/not found.*local, berlin-1/);
    const remote = await call(readTok, "get_server_status", { server: "berlin-1" });
    expect(data(remote).server).toMatchObject({ name: "berlin-1", status: "offline", publicIpv4: "198.51.100.5" });
  });

  it("get_server shows facts and projects; list_projects names the server", async () => {
    db.insert(projects).values({ id: "pb", name: "Berlin App", slug: "berlin-app", repoUrl: "https://github.com/a/b.git", authType: "public", serverId: "s2" }).run();
    const s = data(await call(readTok, "get_server", { server: "berlin-1" }));
    expect(s).toMatchObject({ name: "berlin-1", transport: "ssh", projects: [{ name: "Berlin App", slug: "berlin-app" }] });
    const projectsList = data(await call(readTok, "list_projects"));
    expect(projectsList.find((p: { slug: string }) => p.slug === "berlin-app")).toMatchObject({ server: "berlin-1", health: "unknown" });
  });

  it("create_server_join_token returns a one-time install command (token hashed in the DB)", async () => {
    const r = data(await call(adminTok, "create_server_join_token"));
    expect(r.command).toMatch(/^curl -fsSL https:\/\/panel\.example\.com\/node\/install\.sh \| sudo bash -s -- --join pnj_\S+$/);
    const token = /--join (\S+)/.exec(r.command)![1]!;
    const { serverJoinTokens } = await import("../src/db/schema");
    expect(JSON.stringify(db.select().from(serverJoinTokens).all())).not.toContain(token);
    expect((await call(readTok, "create_server_join_token")).result!.isError).toBe(true);
  });

  it("server_action is admin-only and audited", async () => {
    const denied = await call(readTok, "server_action", { server: "local", action: "check" });
    expect(denied.result!.isError).toBe(true);
    const r = await call(adminTok, "server_action", { server: "local", action: "check" });
    expect(data(r)).toHaveProperty("ok");
    const a = db.select().from(auditLog).orderBy(desc(auditLog.id)).get()!;
    expect(a).toMatchObject({ action: "server.check", targetType: "server", targetId: "local" });
    expect(a.meta).toMatchObject({ via: "mcp", token: "assistant" });
  });
});
