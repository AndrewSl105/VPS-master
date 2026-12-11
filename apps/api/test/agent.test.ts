// Cross-language test: the real Go agent (built from /agent) against the panel's TypeScript side.
// Skipped when Go isn't installed.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { db, runMigrations } from "../src/db/client";
import { servers } from "../src/db/schema";
import { runOk } from "../src/lib/exec";
import { agentPublicRoutes } from "../src/modules/agents/routes";
import { consumeJoinToken, createJoinToken } from "../src/modules/agents/tokens";
import { syncTree } from "../src/modules/deploy/sync";
import { agentHub } from "../src/nodes/agent/hub";
import { AgentTransport } from "../src/nodes/agent/transport";

const hasGo = spawnSync("go", ["version"]).status === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!hasGo)("Go agent ↔ panel", () => {
  const tmp = fs.mkdtempSync("/tmp/pa-");
  const bin = path.join(tmp, "panel-agent");
  const configDir = path.join(tmp, "etc");
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-data-")));
  const dockerSock = path.join(tmp, "d.sock");
  let app: FastifyInstance;
  let url: string;
  let agent: ChildProcess;
  let serverId: string;
  let t: AgentTransport;
  let fakeDocker: http.Server;

  beforeAll(async () => {
    runMigrations();
    const agentDir = path.resolve(__dirname, "../../../agent");
    const b = spawnSync("go", ["build", "-o", bin, "-ldflags", "-X panel/agent/internal/version.Version=0.12.0-test", "./cmd/panel-agent"], { cwd: agentDir, encoding: "utf8" });
    if (b.status !== 0) throw new Error(b.stderr);
    // A fake Docker daemon on a unix socket: /version answers, everything else 404.
    fakeDocker = http.createServer((req, res) => {
      if (req.url === "/version") return res.end(JSON.stringify({ Version: "27.3.1" }));
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => fakeDocker.listen(dockerSock, r));

    app = Fastify();
    await app.register(websocket, { options: { maxPayload: 32 * 1024 * 1024 } });
    await app.register(agentPublicRoutes);
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    process.env.PANEL_PUBLIC_URL = url;
  }, 120_000);

  afterAll(async () => {
    agent?.kill("SIGTERM");
    await app?.close();
    fakeDocker?.close();
    delete process.env.PANEL_PUBLIC_URL;
  });

  it("enrolls with a one-time token (only its hash is stored) and refuses reuse", async () => {
    const tok = createJoinToken();
    // Async: the panel answering the enroll request runs in this same process.
    const enroll = (token: string) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const c = spawn(bin, ["enroll", "--panel", url, "--token", token, "--config-dir", configDir]);
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (d: Buffer) => (stdout += d));
        c.stderr.on("data", (d: Buffer) => (stderr += d));
        c.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    const r = await enroll(tok.token);
    expect(r.status, r.stderr).toBe(0);
    serverId = /enrolled as server (\S+)/.exec(r.stdout)![1]!;
    const row = db.select().from(servers).where(eq(servers.id, serverId)).get()!;
    expect(row).toMatchObject({ transport: "agent", agentVersion: "0.12.0-test" });
    expect(JSON.stringify(db.select().from(servers).all())).not.toContain(tok.token);
    expect(fs.statSync(path.join(configDir, "agent.key")).mode & 0o777).toBe(0o600);
    const again = await enroll(tok.token);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toMatch(/invalid, already used or expired/);
    expect(consumeJoinToken("pnj_nonsense")).toBeNull();
  }, 60_000);

  it("connects (challenge-response) and reports Docker", async () => {
    agent = spawn(bin, ["run", "--config-dir", configDir, "--data-dir", dataDir, "--docker-socket", dockerSock, "--caddy-socket", dockerSock], { stdio: "ignore" });
    const s = await agentHub.waitFor(serverId, 15_000);
    expect(s.facts.agentVersion).toBe("0.12.0-test");
    t = new AgentTransport(serverId, dataDir);
    const ping = await t.ping();
    expect(ping).toMatchObject({ ok: true, docker: { ok: true, version: "27.3.1" } });
  }, 30_000);

  it("refuses a connection with a forged signature", async () => {
    const ws = new WebSocket(`${url.replace("http", "ws")}/agent/connect`);
    const code = await new Promise<number>((resolve) => {
      ws.on("message", (m) => {
        const msg = JSON.parse(String(m)) as { type: string };
        if (msg.type === "challenge") {
          ws.send(JSON.stringify({ type: "auth", serverId, signature: Buffer.alloc(64).toString("base64"), protocol: 1, agentVersion: "x", hostname: "evil", os: "linux", arch: "amd64" }));
        }
      });
      ws.on("close", (c) => resolve(c));
    });
    expect(code).toBe(4401);
    expect(agentHub.session(serverId)?.facts.hostname).not.toBe("evil"); // the real agent's session is untouched
  });

  it("limits unauthenticated connections", async () => {
    const wsUrl = `${url.replace("http", "ws")}/agent/connect`;
    const sockets = Array.from({ length: 8 }, () => new WebSocket(wsUrl));
    await Promise.all(sockets.map((s) => new Promise((r) => s.once("message", r)))); // challenge = accepted, pending
    const extra = new WebSocket(wsUrl);
    const code = await new Promise<number>((r) => extra.once("close", (c) => r(c)));
    expect(code).toBe(1013);
    for (const s of sockets) s.close();
    await sleep(100);
  });

  it("runs allowlisted commands with a clean env and refuses the rest", async () => {
    const r = await t.exec("cat", [], { input: "hello agent" });
    expect(r).toMatchObject({ code: 0, stdout: "hello agent" });
    await expect(t.exec("sh", ["-c", "id"])).rejects.toThrow(/not allowed/);
    await expect(t.exec("rm", ["-rf", "/"])).rejects.toThrow(/not allowed/);
    const lines: string[] = [];
    const big = await t.exec("cat", [], { input: "x".repeat(3 * 1024 * 1024), onLine: (l) => lines.push(l) }); // > window: credits
    expect(big.stdout.length).toBe(256 * 1024); // kept tail
    expect(lines.join("").length).toBe(3 * 1024 * 1024);
  }, 30_000);

  it("cancelling kills the command on the node", async () => {
    const stdin = new PassThrough(); // never ends: cat would run forever
    const ac = new AbortController();
    const p = t.exec("cat", [], { input: stdin, signal: ac.signal });
    await sleep(300);
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(r.code).not.toBe(0);
  }, 20_000);

  it("keeps file access inside the node root, on both sides", async () => {
    const f = path.join(dataDir, "projects/app/.env");
    await t.fs.mkdirp(path.dirname(f));
    await t.fs.writeFile(f, "A=1\n", 0o600);
    expect((await t.fs.readFile(f)).toString()).toBe("A=1\n");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    await expect(t.fs.readFile("/etc/passwd")).rejects.toThrow(/allowed roots/); // panel-side check
    const s = agentHub.session(serverId)!;
    await expect(s.rpc("fs.read", { path: "/etc/passwd" })).rejects.toMatchObject({ code: "outside_roots" }); // agent-side check
    await expect(s.rpc("host.readFile", { path: "/etc/shadow" })).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("deploy sync works through the agent: ./data survives, dropped files go", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "pa-src-"));
    const git = (...a: string[]) => runOk("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false", ...a], { cleanEnv: true });
    await runOk("git", ["init", "-q", src]);
    fs.writeFileSync(path.join(src, "compose.yml"), "services: {}\n");
    fs.writeFileSync(path.join(src, "old.txt"), "old");
    await git("add", "-A");
    await git("commit", "-qm", "one");
    const repoDir = path.join(dataDir, "projects/app/repo");
    const head = async () => (await git("rev-parse", "HEAD")).stdout.trim();
    await syncTree({ node: t, gitDir: src, sha: await head(), repoDir });
    fs.mkdirSync(path.join(repoDir, "data"));
    fs.writeFileSync(path.join(repoDir, "data/db"), "precious");
    fs.rmSync(path.join(src, "old.txt"));
    fs.writeFileSync(path.join(src, "new.txt"), "new");
    await git("add", "-A");
    await git("commit", "-qm", "two");
    const r = await syncTree({ node: t, gitDir: src, sha: await head(), repoDir });
    expect(r.removed).toBe(1);
    expect(fs.existsSync(path.join(repoDir, "old.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, "new.txt"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(repoDir, "data/db"), "utf8")).toBe("precious");
  }, 30_000);

  it("relays the Docker socket (what dockerode uses through the socket proxy)", async () => {
    const sock = await t.openSocket("docker");
    const answer = await new Promise<string>((resolve) => {
      let buf = "";
      sock.on("data", (d: Buffer) => {
        buf += d.toString();
        if (buf.includes("27.3.1")) resolve(buf);
      });
      sock.write("GET /version HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n");
    });
    expect(answer).toMatch(/^HTTP\/1.1 200/);
  });

  it("opens a shell with a PTY", async () => {
    const pty = await t.openPty({ cols: 80, rows: 24 });
    let out = "";
    pty.stream.on("data", (d: Buffer) => (out += d.toString()));
    pty.stream.write("echo agent-pty-$((40+2))\n");
    for (let i = 0; i < 50 && !out.includes("agent-pty-42"); i++) await sleep(100);
    expect(out).toContain("agent-pty-42");
    await pty.resize(120, 40);
    await pty.close();
  }, 20_000);

  it("stays online when Docker stops, and says so", async () => {
    // Drop keep-alive connections too, or the agent's pooled connection could still reach the old server.
    const closed = new Promise<void>((r) => fakeDocker.close(() => r()));
    fakeDocker.closeAllConnections();
    await closed;
    const ping = await t.ping();
    expect(ping.ok).toBe(true); // the agent answers…
    expect(ping.docker?.ok).toBe(false); // …and reports Docker as down
    expect(ping.docker?.error).toMatch(/Docker is not running/);
    fs.rmSync(dockerSock, { force: true });
    await new Promise<void>((r) => fakeDocker.listen(dockerSock, r));
    expect((await t.ping()).docker?.ok).toBe(true);
  });

  it("uses little memory when idle (< 25 MB RSS)", async () => {
    await sleep(2000);
    const rssKb = Number(spawnSync("ps", ["-o", "rss=", "-p", String(agent.pid)], { encoding: "utf8" }).stdout.trim());
    expect(rssKb).toBeGreaterThan(0);
    console.log(`agent RSS when idle: ${Math.round(rssKb / 1024)} MB`);
    expect(rssKb).toBeLessThan(25 * 1024);
  });

  it("reconnects by itself after the connection drops", async () => {
    agentHub.disconnect(serverId);
    expect(agentHub.session(serverId)).toBeNull();
    const s = await agentHub.waitFor(serverId, 15_000);
    expect(s.closed).toBe(false);
    expect((await t.exec("cat", [], { input: "back" })).stdout).toBe("back");
  }, 30_000);
});
