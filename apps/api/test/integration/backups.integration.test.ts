// @integration — real MinIO (test/fixtures/minio) + the local Docker daemon. Run: pnpm test:integration
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../../src/db/client";
import { S3Client } from "../../src/lib/s3/client";
import { backupPanel, listPanelBackups, restorePanelBackup } from "../../src/modules/backups/panel";
import { backupPostgres, listSnapshots, restoreSnapshot, runBackup, type ResticContext } from "../../src/modules/backups/restic";
import { createBackupKey } from "../../src/modules/backups/settings";
import { LocalTransport } from "../../src/nodes/local";
import Docker from "dockerode";

const COMPOSE = path.resolve(__dirname, "../fixtures/minio/docker-compose.yml");
const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const docker = (...a: string[]) => execFileSync("docker", a, { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The panel reaches MinIO on localhost; restic containers through the host gateway (Docker Desktop:
// host.docker.internal; on Linux set MINIO_ENDPOINT_CONTAINERS=http://172.17.0.1:19000).
const ENDPOINT = process.env.MINIO_ENDPOINT ?? "http://127.0.0.1:19000";
const ENDPOINT_FROM_CONTAINERS = process.env.MINIO_ENDPOINT_CONTAINERS ?? "http://host.docker.internal:19000";
const creds = { accessKeyId: "panel-test", secretAccessKey: "panel-test-secret" };

describe.skipIf(!hasDocker)("@integration backups against real MinIO and Docker", () => {
  const client = new S3Client({ endpoint: ENDPOINT, region: "us-east-1", bucket: "backups", pathStyle: true, ...creds }, { partSize: 5 * 1024 * 1024 });
  const runId = crypto.randomBytes(3).toString("hex");
  const vol = `panel-it-vol-${runId}`;
  const pgName = `panel-it-pg-${runId}`;
  let ctx: ResticContext;

  beforeAll(async () => {
    runMigrations();
    docker("compose", "-f", COMPOSE, "up", "-d", "--wait", "minio");
    docker("compose", "-f", COMPOSE, "run", "--rm", "createbucket");
    const node = new LocalTransport("local", new Docker());
    ctx = {
      node,
      serverId: "local",
      slug: `it-${runId}`,
      repo: { endpoint: ENDPOINT_FROM_CONTAINERS, region: "us-east-1", bucket: "backups", prefix: `it-${runId}`, pathStyle: true, ...creds, password: "integration-restic-password" },
      scratchDir: path.join(process.env.DATA_DIR!, "projects", ".panel-backup"),
      runId,
      onLine: (l) => process.env.DEBUG_IT && console.log(l),
    };
  });

  afterAll(() => {
    spawnSync("docker", ["rm", "-f", pgName]);
    spawnSync("docker", ["volume", "rm", "-f", vol]);
    spawnSync("docker", ["compose", "-f", COMPOSE, "down", "-v"]);
  });

  it("S3 client: multipart upload of 17 MB (4 parts), list, read back, delete", async () => {
    const data = crypto.randomBytes(17 * 1024 * 1024);
    const r = await client.upload(`it-${runId}/big.bin`, Readable.from([data.subarray(0, 9e6), data.subarray(9e6)]));
    expect(r.parts).toBe(4);
    expect((await client.listObjects(`it-${runId}/`)).map((o) => o.size)).toEqual([data.length]);
    expect((await client.getObjectBuffer(`it-${runId}/big.bin`)).equals(data)).toBe(true);
    await client.deleteObject(`it-${runId}/big.bin`);
  });

  it("panel backup round trip through MinIO", async () => {
    const { identity } = await createBackupKey({ replace: true });
    fs.writeFileSync(path.join(process.env.DATA_DIR!, ".env.panel"), "PANEL_MASTER_KEY=it\n");
    const b = await backupPanel({ client, prefix: `it-${runId}` });
    expect((await listPanelBackups({ client, prefix: `it-${runId}` }))[0]!.key).toBe(b.key);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "it-restore-"));
    expect(await restorePanelBackup(await client.getObject(b.key), identity, target)).toEqual(["panel.db", ".env.panel"]);
    void db;
  });

  it("restic on the node: volume backup → snapshot → restore puts the data back", async () => {
    docker("volume", "create", vol);
    docker("run", "--rm", "-v", `${vol}:/v`, "alpine:3.20", "sh", "-c", "echo precious > /v/data.txt && mkdir -p /v/sub && echo deep > /v/sub/x");
    const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "it-files-"));
    fs.writeFileSync(path.join(filesDir, "upload.bin"), "user upload");
    const results = await runBackup(ctx, { targets: [`volume:${vol}`, "files"], filesDir, postgres: {}, keep: { daily: 3, weekly: 0, monthly: 0 } });
    expect(results.every((r) => r.snapshotId && !r.error), JSON.stringify(results)).toBe(true);

    const snaps = await listSnapshots(ctx);
    expect(snaps.map((s) => s.target).sort()).toEqual(["files", `volume:${vol}`]);

    docker("run", "--rm", "-v", `${vol}:/v`, "alpine:3.20", "sh", "-c", "rm -rf /v/* && echo junk > /v/junk");
    await restoreSnapshot(ctx, snaps.find((s) => s.target === `volume:${vol}`)!.id, `volume:${vol}`, { filesDir });
    expect(docker("run", "--rm", "-v", `${vol}:/v`, "alpine:3.20", "sh", "-c", "cat /v/data.txt /v/sub/x; ls /v")).toBe("precious\ndeep\ndata.txt\nsub"); // junk removed (--delete)
  });

  it("Postgres: pg_dumpall next to the database, restore with psql", async () => {
    docker("run", "-d", "--name", pgName, "-e", "POSTGRES_PASSWORD=pw-it", "-e", "POSTGRES_USER=app", "postgres:16-alpine");
    const psql = (sql: string) => docker("exec", pgName, "psql", "-U", "app", "-d", "app", "-tAc", sql);
    for (let i = 0; i < 60; i++) {
      if (spawnSync("docker", ["exec", pgName, "pg_isready", "-U", "app"]).status === 0) break;
      await sleep(1000);
    }
    await sleep(2000);
    psql("CREATE TABLE notes(t text); INSERT INTO notes VALUES ('kept by the dump');");
    const id = docker("inspect", "-f", "{{.Id}}", pgName);
    const pg = { containerId: id, image: "postgres:16-alpine", user: "app", password: "pw-it" };
    await runBackup(ctx, { targets: ["postgres:db"], filesDir: "/tmp", postgres: { db: pg }, keep: { daily: 0, weekly: 0, monthly: 0 } });
    const snap = (await listSnapshots(ctx)).find((s) => s.target === "postgres:db")!;
    psql("DROP TABLE notes;");
    await restoreSnapshot(ctx, snap.id, "postgres:db", { filesDir: "/tmp", postgres: pg });
    expect(psql("SELECT t FROM notes")).toBe("kept by the dump");
    void backupPostgres;
  });
});
