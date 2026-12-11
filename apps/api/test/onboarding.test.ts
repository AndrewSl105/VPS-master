import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations, sqlite } from "../src/db/client";
import { auditLog, servers } from "../src/db/schema";
import { decrypt } from "../src/lib/crypto";
import { onboardingJob, startOnboarding } from "../src/modules/servers/onboarding";
import { addServer, confirmHostKey, removeServer } from "../src/modules/servers/service";
import { SshTransport } from "../src/nodes/ssh";
import { startTestSshServer, type TestSshServer } from "./helpers/ssh-server";

const PASSWORD = "Pa55-word-onboarding-SECRET";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error("timed out");
    await sleep(50);
  }
}

describe("server onboarding over SSH (connect + key steps)", () => {
  let srv: TestSshServer;
  const actorLog: { action: string; meta?: Record<string, unknown> }[] = [];
  const actor = (action: string, serverId: string, meta?: Record<string, unknown>) => {
    actorLog.push({ action, meta });
    db.insert(auditLog).values({ id: `${Date.now()}${Math.random()}`, action, targetType: "server", targetId: serverId, meta }).run();
  };

  beforeAll(async () => {
    runMigrations();
    srv = await startTestSshServer({ password: PASSWORD });
  });
  afterAll(() => srv.close());

  it("pins the confirmed host key, installs the panel's key and forgets the password", async () => {
    const dto = addServer({ host: "127.0.0.1", port: srv.port, username: "root", password: PASSWORD }, actor);
    // addServer starts the full job; replace it with one limited to the steps a test server supports.
    const full = onboardingJob(dto.id)!;
    await waitFor(() => full.state.status === "awaiting_confirmation");
    confirmHostKey(dto.id, "SHA256:not-the-key", true, actor); // wrong fingerprint → treated as rejected
    await full.done;
    expect(full.state.status).toBe("failed");
    expect(full.state.error).toMatch(/not confirmed/);
    expect(srv.commands).toEqual([]); // nothing ran: no credentials went to an unconfirmed host
    expect(db.select().from(servers).where(eq(servers.id, dto.id)).get()!.hostKeyFingerprint).toBeNull();

    const job = startOnboarding(dto.id, { password: PASSWORD }, { allowUnsupportedOs: false, allowBusyPorts: false, autoName: false, onlySteps: ["connect", "key"] });
    const state = await waitFor(() => (job.state.status === "awaiting_confirmation" ? job.state : null));
    expect(state.hostKey?.fingerprint).toBe(srv.fingerprint);
    expect(job.confirm(srv.fingerprint, true)).toBe(true);
    await job.done;
    expect(job.state.error).toBeNull();
    expect(job.state.status).toBe("done");

    const row = db.select().from(servers).where(eq(servers.id, dto.id)).get()!;
    expect(row.hostKeyFingerprint).toBe(srv.fingerprint);
    expect(row.sshPublicKey).toMatch(new RegExp(`^ssh-ed25519 \\S+ panel@panel\\.example\\.com:${dto.id}$`));
    const authorized = fs.readFileSync(path.join(srv.home, ".ssh/authorized_keys"), "utf8");
    expect(authorized.trim().split("\n")).toEqual([row.sshPublicKey]);

    // The stored key logs in on its own.
    const t = new SshTransport({
      serverId: row.id,
      target: { host: "127.0.0.1", port: srv.port, username: "root", auth: { privateKey: decrypt(row.sshPrivateKeyEnc!) }, hostKeyFingerprint: row.hostKeyFingerprint },
      useSudo: false,
      dataDir: row.dataDir,
    });
    expect((await t.exec("echo", ["ok"])).stdout.trim()).toBe("ok");
    await t.close();

    // The password is nowhere: not in the database (incl. audit), not in the onboarding log.
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    const dump = Buffer.concat([sqlite.serialize(), fs.readFileSync(path.join(process.env.DATA_DIR!, "panel.db"))]);
    expect(dump.includes(PASSWORD)).toBe(false);
    expect(JSON.stringify(job.backlog())).not.toContain(PASSWORD);
    expect(JSON.stringify(full.backlog())).not.toContain(PASSWORD);
    expect(JSON.stringify(actorLog)).not.toContain(PASSWORD);
    expect(actorLog.map((a) => a.action)).toContain("server.add");
    // …and never on the wire as part of a command.
    expect(srv.commands.join("\n")).not.toContain(PASSWORD);
  }, 30_000);

  it("removing a server takes the panel's key out of authorized_keys", async () => {
    const row = db.select().from(servers).where(eq(servers.host, "127.0.0.1")).get()!;
    const r = await removeServer(row.id, { confirmName: row.name, mode: "detach" }, actor);
    expect(r.warnings).toEqual([]);
    expect(fs.readFileSync(path.join(srv.home, ".ssh/authorized_keys"), "utf8").trim()).toBe("");
    expect(db.select().from(servers).where(eq(servers.id, row.id)).get()).toBeUndefined();
    expect(actorLog.at(-1)?.action).toBe("server.remove");
  }, 20_000);
});
