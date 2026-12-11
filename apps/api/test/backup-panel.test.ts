import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import Database from "better-sqlite3";
import { generateX25519Identity } from "age-encryption";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { projects } from "../src/db/schema";
import { S3Client } from "../src/lib/s3/client";
import { backupPanel, listPanelBackups, panelBackupKey, prunePanelBackups, restorePanelBackup } from "../src/modules/backups/panel";
import { backupSettings, createBackupKey } from "../src/modules/backups/settings";
import { startFakeS3, type FakeS3 } from "./helpers/fake-s3";

let s3: FakeS3;
let client: S3Client;
let identity: string;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-bk-data-"));

beforeAll(async () => {
  runMigrations();
  db.insert(projects).values({ id: "bkp", name: "Backed up", slug: "backed-up", repoUrl: "https://github.com/a/b", authType: "public" }).run();
  fs.writeFileSync(path.join(dataDir, ".env.panel"), "PANEL_MASTER_KEY=test-master-key\nSESSION_SECRET=s\n", { mode: 0o600 });
  s3 = await startFakeS3({ bucket: "b", accessKeyId: "k", secretAccessKey: "s" });
  client = new S3Client({ endpoint: s3.url, region: "us-east-1", bucket: "b", accessKeyId: "k", secretAccessKey: "s", pathStyle: true }, { partSize: 64 * 1024 });
});
afterAll(() => s3.close());

describe("panel backup (panel.db + .env.panel, age-encrypted)", () => {
  it("the backup key is shown once; only the public recipient is stored", async () => {
    const k = await createBackupKey();
    identity = k.identity;
    expect(identity).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]+$/);
    expect(k.recipient).toMatch(/^age1[0-9a-z]+$/);
    expect(backupSettings().recipient).toBe(k.recipient);
    expect(JSON.stringify(db.$client.prepare("SELECT * FROM settings").all())).not.toContain(identity);
    await expect(createBackupKey()).rejects.toThrow(/already exists/);
  });

  it("uploads an encrypted archive that restores to a working database", async () => {
    const r = await backupPanel({ client, prefix: "panel", dataDir });
    expect(r.key).toMatch(/^panel\/panel\/panel-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.tar\.gz\.age$/);
    const stored = s3.objects.get(r.key)!.data;
    expect(stored.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    expect(stored.includes(Buffer.from("test-master-key"))).toBe(false); // encrypted, not just compressed

    const target = fs.mkdtempSync(path.join(os.tmpdir(), "panel-bk-restore-"));
    fs.writeFileSync(path.join(target, "panel.db"), "old");
    const restored = await restorePanelBackup(await client.getObject(r.key), identity, target);
    expect(restored).toEqual(["panel.db", ".env.panel"]);
    expect(fs.readFileSync(path.join(target, ".env.panel"), "utf8")).toContain("PANEL_MASTER_KEY=test-master-key");
    expect(fs.readdirSync(target).some((f) => f.startsWith("panel.db.pre-restore-"))).toBe(true);
    const restoredDb = new Database(path.join(target, "panel.db"), { readonly: true });
    expect(restoredDb.prepare("SELECT name FROM projects WHERE id = 'bkp'").get()).toEqual({ name: "Backed up" });
    restoredDb.close();
  });

  it("can't be restored without the key", async () => {
    const [latest] = await listPanelBackups({ client, prefix: "panel" });
    const other = await generateX25519Identity();
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "panel-bk-wrong-"));
    await expect(restorePanelBackup(await client.getObject(latest!.key), other, target)).rejects.toThrow();
    expect(fs.existsSync(path.join(target, "panel.db"))).toBe(false);
  });

  it("keeps the newest N backups", async () => {
    for (const d of ["2026-01-01T03:30:00Z", "2026-01-02T03:30:00Z", "2026-01-03T03:30:00Z"]) {
      await client.putObject(panelBackupKey("panel", new Date(d)), "x");
    }
    const before = await listPanelBackups({ client, prefix: "panel" });
    expect(before).toHaveLength(4);
    const deleted = await prunePanelBackups(2, { client, prefix: "panel" });
    expect(deleted).toEqual([panelBackupKey("panel", new Date("2026-01-02T03:30:00Z")), panelBackupKey("panel", new Date("2026-01-01T03:30:00Z"))]);
    expect((await listPanelBackups({ client, prefix: "panel" })).map((b) => b.key)[1]).toBe(panelBackupKey("panel", new Date("2026-01-03T03:30:00Z")));
  });

  it("streams large inputs through encryption and multipart upload", async () => {
    const big = Readable.from((function* () {
      for (let i = 0; i < 40; i++) yield Buffer.alloc(32 * 1024, i);
    })());
    const { encryptStream } = await import("../src/modules/backups/panel");
    const { backupRecipient } = await import("../src/modules/backups/settings");
    const r = await client.upload("panel/stream-test.age", await encryptStream(big, backupRecipient()));
    expect(r.parts).toBeGreaterThan(10);
  });

  it("dist/restore.js restores from a file or the newest S3 backup, and refuses a wrong key", async () => {
    const run = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const c = spawn("npx", ["tsx", "src/restore.ts", ...args], { env: { ...process.env, ...env }, cwd: path.resolve(__dirname, "..") });
        let out = "";
        c.stdout.on("data", (d: Buffer) => (out += d));
        c.stderr.on("data", (d: Buffer) => (out += d));
        c.on("close", (code) => resolve({ code, out }));
      });
    const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pk-")), "backup.key");
    fs.writeFileSync(keyFile, `# backup key\n${identity}\n`, { mode: 0o600 });
    const r = await backupPanel({ client, prefix: "panel", dataDir });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-")), "b.tar.gz.age");
    fs.writeFileSync(file, s3.objects.get(r.key)!.data);

    const fromFile = fs.mkdtempSync(path.join(os.tmpdir(), "pr-file-"));
    const a = await run(["--file", file, "--key-file", keyFile, "--data-dir", fromFile]);
    expect(a.out).toContain("Restored: panel.db, .env.panel");
    expect(a.code).toBe(0);
    expect(fs.existsSync(path.join(fromFile, "panel.db"))).toBe(true);

    const fromS3 = fs.mkdtempSync(path.join(os.tmpdir(), "pr-s3-"));
    const env = { S3_ENDPOINT: s3.url, S3_BUCKET: "b", S3_PREFIX: "panel", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", PANEL_BACKUP_KEY: identity };
    const b = await run(["--latest", "--data-dir", fromS3], env);
    expect(b.code, b.out).toBe(0);
    expect(fs.readFileSync(path.join(fromS3, ".env.panel"), "utf8")).toContain("test-master-key");

    const wrong = await run(["--file", file, "--data-dir", fs.mkdtempSync(path.join(os.tmpdir(), "pr-w-"))], { PANEL_BACKUP_KEY: await generateX25519Identity() });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toMatch(/Restore failed/);
  }, 60_000);
});
