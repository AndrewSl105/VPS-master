import net from "node:net";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { projects, servers } from "../src/db/schema";
import { encrypt } from "../src/lib/crypto";
import { generateDeployKey } from "../src/modules/git/git";
import { projectRoutes } from "../src/modules/projects/routes";
import { projectDtos } from "../src/modules/projects/service";
import { removeServer } from "../src/modules/servers/service";

/** A local port nothing listens on. */
async function closedPort(): Promise<number> {
  const s = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

describe("a server that is gone for good", () => {
  beforeAll(async () => {
    runMigrations();
    const key = await generateDeployKey("dead");
    db.insert(servers)
      .values({
        id: "dead1",
        name: "dead-vps",
        transport: "ssh",
        status: "offline",
        host: "127.0.0.1",
        port: await closedPort(),
        username: "root",
        sshPrivateKeyEnc: encrypt(key.privateKey),
        sshPublicKey: key.publicKey,
        hostKeyFingerprint: "SHA256:gone",
        dockerVersion: "27.0",
        dataDir: "/var/lib/panel-node",
      })
      .run();
    db.insert(projects).values({ id: "dp1", name: "Ghost", slug: "ghost", repoUrl: "https://github.com/x/y", authType: "public", serverId: "dead1" }).run();
  });

  it("its projects show as unknown instead of breaking the list", async () => {
    const [dto] = await projectDtos([db.select().from(projects).where(eq(projects.id, "dp1")).get()!]);
    expect(dto!.health).toBe("unknown");
  });

  it("its projects can still be deleted from the panel (with a warning)", async () => {
    const app = Fastify();
    await app.register(projectRoutes, { prefix: "/api" });
    const res = await app.inject({ method: "DELETE", url: "/api/projects/dp1", payload: { confirmName: "Ghost" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().warnings[0]).toMatch(/Could not clean up on server "dead-vps"/);
    expect(db.select().from(projects).where(eq(projects.id, "dp1")).get()).toBeUndefined();
    await app.close();
  });

  it("and then the server itself can be removed", async () => {
    const r = await removeServer("dead1", { confirmName: "dead-vps", mode: "detach" }, () => {});
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBe(1);
    expect(db.select().from(servers).where(eq(servers.id, "dead1")).get()).toBeUndefined();
  });
});
