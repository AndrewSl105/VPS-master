import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { deployments, domains, projects, servers } from "../src/db/schema";
import { encrypt } from "../src/lib/crypto";
import { consumeJoinToken } from "../src/modules/agents/tokens";
import { deployQueue, type EnqueueInput } from "../src/modules/deploy/queue";
import { agentHub, type AgentSession } from "../src/nodes/agent/hub";
import { startAgentBridge } from "../src/nodes/agent/bridge";
import { generateDeployKey } from "../src/modules/git/git";
import { onboardingJob, startOnboarding } from "../src/modules/servers/onboarding";
import { reprovisionServer, restoreProjects } from "../src/modules/servers/reprovision";
import { startTestSshServer, type TestSshServer } from "./helpers/ssh-server";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PASSWORD = "rebuild-password-123";

function liveDeployment(projectId: string, sha: string) {
  db.insert(deployments)
    .values({
      id: `${projectId}-live`,
      projectId,
      trigger: "manual",
      mode: "latest",
      status: "live",
      commitSha: sha,
      commitMessage: "last good",
      envResolvedEnc: encrypt(JSON.stringify({ vars: { A: "1" }, secretKeys: [] })),
      imageTags: { web: `x-web:${sha.slice(0, 7)}` },
      finishedAt: new Date(),
    })
    .run();
}

// Never run real deploys from these tests (no git fetch, nothing executed on this machine).
const enqueued: EnqueueInput[] = [];
vi.spyOn(deployQueue, "enqueue").mockImplementation((input: EnqueueInput) => {
  enqueued.push(input);
  return {} as ReturnType<typeof deployQueue.enqueue>;
});
beforeEach(() => {
  enqueued.length = 0;
});

describe("rebuilding a server", () => {
  let srv: TestSshServer;
  let key: { privateKey: string; publicKey: string };

  beforeAll(async () => {
    runMigrations();
    srv = await startTestSshServer({ password: PASSWORD });
    key = await generateDeployKey("panel@test:rb");
    // A set-up SSH server whose disk was wiped: the panel's key is no longer in authorized_keys.
    db.insert(servers)
      .values({
        id: "rb",
        name: "rebuilt",
        transport: "ssh",
        status: "offline",
        host: "127.0.0.1",
        port: srv.port,
        username: "root",
        sshPrivateKeyEnc: encrypt(key.privateKey),
        sshPublicKey: key.publicKey,
        hostKeyFingerprint: srv.fingerprint,
        dockerVersion: "27.0",
        dataDir: "/var/lib/panel-node",
      })
      .run();
    db.insert(projects).values({ id: "rp1", name: "Shop", slug: "shop", repoUrl: "https://github.com/a/shop", authType: "public", serverId: "rb" }).run();
    db.insert(projects).values({ id: "rp2", name: "Draft", slug: "draft", repoUrl: "https://github.com/a/draft", authType: "public", serverId: "rb" }).run();
    liveDeployment("rp1", "a".repeat(40));
    db.insert(domains).values({ id: "rd1", projectId: "rp1", serviceName: "web", containerPort: 80, hostname: "shop.example.com", status: "active", certStatus: "issued", wwwDnsOk: true }).run();
  });
  afterAll(() => srv.close());

  it("restoreProjects redeploys the last live commit with its env and re-checks domains", () => {
    const r = restoreProjects("rb");
    expect(r.queued).toEqual([{ project: "Shop", commit: "aaaaaaa" }]);
    expect(r.skipped).toEqual([{ project: "Draft", reason: "never deployed successfully" }]);
    expect(enqueued).toEqual([
      expect.objectContaining({ projectId: "rp1", trigger: "restore", mode: "restore", commitSha: "a".repeat(40), rollbackOfId: "rp1-live" }),
    ]);
    expect(db.select().from(domains).where(eq(domains.id, "rd1")).get()).toMatchObject({ status: "pending_dns", certStatus: "pending", wwwDnsOk: false });
  });

  it("refuses the local server and a server whose new host key isn't accepted yet", () => {
    expect(() => reprovisionServer("local", {})).toThrow(/can't be rebuilt/);
    db.update(servers).set({ status: "host_key_mismatch" }).where(eq(servers.id, "rb")).run();
    expect(() => reprovisionServer("rb", { password: "x" })).toThrow(/Accept the server's new host key/);
    db.update(servers).set({ status: "offline" }).where(eq(servers.id, "rb")).run();
    expect(() => reprovisionServer("rb", { via: "ssh" })).toThrow(); // password or key required
  });

  it("the agent path returns a one-time command bound to this server", () => {
    const r = reprovisionServer("rb", { via: "agent" });
    expect(r).toMatchObject({ via: "agent" });
    expect((r as { command: string }).command).toMatch(/--join pnj_/);
    expect(db.select().from(servers).where(eq(servers.id, "rb")).get()!.reprovisionAt).toBeInstanceOf(Date);
    db.update(servers).set({ reprovisionAt: null }).where(eq(servers.id, "rb")).run();
  });

  it("over SSH: logs in with the password, reinstalls the panel's existing key and restores projects", async () => {
    const job = startOnboarding(
      "rb",
      { password: PASSWORD },
      { allowUnsupportedOs: false, allowBusyPorts: false, autoName: false, restoreProjects: true, onlySteps: ["connect", "key", "projects"] },
    );
    for (let i = 0; i < 100 && job.state.status !== "done" && job.state.status !== "failed"; i++) await sleep(50);
    expect(job.state.error).toBeNull();
    expect(job.state.steps.find((s) => s.step === "projects")?.status).toBe("ok");
    // The same key pair as before: nothing else that trusts it needs updating.
    expect(fs.readFileSync(path.join(srv.home, ".ssh/authorized_keys"), "utf8").trim()).toBe(key.publicKey);
    expect(enqueued.map((e) => e.projectId)).toEqual(["rp1"]);
    expect(JSON.stringify(onboardingJob("rb")!.backlog())).not.toContain(PASSWORD);
  }, 20_000);

  describe("with the agent command", () => {
    const fakeSession = { docker: null } as unknown as AgentSession;
    beforeAll(() => startAgentBridge());

    it("an old agent reconnecting does not trigger the restore", async () => {
      const r = reprovisionServer("rb", { via: "agent" }) as { command: string };
      agentHub.emit("connected", "rb", fakeSession);
      await sleep(50);
      expect(enqueued).toEqual([]);
      expect(db.select().from(servers).where(eq(servers.id, "rb")).get()!.reprovisionAt).toBeInstanceOf(Date);

      // The reinstalled agent enrolls with the rebuild token, then connects: now the projects come back.
      expect(consumeJoinToken(/--join (\S+)/.exec(r.command)![1]!)).not.toBeNull();
      agentHub.emit("connected", "rb", fakeSession);
      await sleep(100);
      expect(enqueued.map((e) => [e.projectId, e.mode])).toEqual([["rp1", "restore"]]);
      const row = db.select().from(servers).where(eq(servers.id, "rb")).get()!;
      expect(row.reprovisionAt).toBeNull();
      expect(row.transport).toBe("agent");
    });

    it("a rebuild whose command expired unused is dropped", async () => {
      const { serverJoinTokens } = await import("../src/db/schema");
      reprovisionServer("rb", { via: "agent" });
      db.update(serverJoinTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(serverJoinTokens.serverId, "rb")).run();
      const { serverDto } = await import("../src/modules/servers/service");
      expect(serverDto(db.select().from(servers).where(eq(servers.id, "rb")).get()!).reprovisionPending).toBe(false);
      expect(db.select().from(servers).where(eq(servers.id, "rb")).get()!.reprovisionAt).toBeNull();
      agentHub.emit("connected", "rb", fakeSession);
      await sleep(50);
      expect(enqueued).toEqual([]);
    });
  });
});
