import { Decrypter } from "age-encryption";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, runMigrations } from "../src/db/client";
import { backupRuns, projects, settings } from "../src/db/schema";
import { assertRestorable } from "../src/modules/backups/restic";
import { recoverBackupRuns, runProjectBackup, saveProjectPolicy } from "../src/modules/backups/service";
import { createBackupKey, resticEscrowKey, resticPassword, saveStorage } from "../src/modules/backups/settings";
import { startFakeS3, type FakeS3 } from "./helpers/fake-s3";

let s3: FakeS3;
const decrypt = async (data: Buffer, identity: string) => {
  const d = new Decrypter();
  d.addIdentity(identity);
  return new TextDecoder().decode(await d.decrypt(new Uint8Array(data)));
};

beforeAll(async () => {
  runMigrations();
  s3 = await startFakeS3({ bucket: "safe", accessKeyId: "k", secretAccessKey: "s" });
  saveStorage({ endpoint: s3.url, region: "us-east-1", bucket: "safe", prefix: "p", pathStyle: true, accessKeyId: "k", secretAccessKey: "s" });
  db.insert(projects).values({ id: "sp", name: "Safe", slug: "safe", repoUrl: "https://github.com/a/b", authType: "public" }).run();
});
afterAll(() => s3.close());

describe("backup safety", () => {
  it("project backups are refused until a backup key exists", async () => {
    await saveProjectPolicy("sp", { enabled: true, schedule: null, targets: ["files"], keepDaily: 1, keepWeekly: 0, keepMonthly: 0 });
    await expect(runProjectBackup("sp", "manual")).rejects.toThrow(/Create the backup key first/);
  });

  it("the restic password is escrowed in S3 for the backup key, and follows key changes", async () => {
    const first = await createBackupKey();
    const password = await resticPassword();
    const obj = s3.objects.get(resticEscrowKey("p"))!;
    expect(await decrypt(obj.data, first.identity)).toBe(`RESTIC_PASSWORD=${password}\n`);
    expect(obj.data.includes(Buffer.from(password))).toBe(false);
    // Stored encrypted in panel.db too (never plain).
    expect(JSON.stringify(db.select().from(settings).all())).not.toContain(password);

    const second = await createBackupKey({ replace: true });
    const again = s3.objects.get(resticEscrowKey("p"))!;
    expect(await decrypt(again.data, second.identity)).toBe(`RESTIC_PASSWORD=${password}\n`); // same password, new key
    await expect(decrypt(again.data, first.identity)).rejects.toThrow();
  });

  it("restores only this project's snapshot of the requested target", () => {
    const snaps = [
      { id: "aaaa1111bbbb", shortId: "aaaa1111", time: "t", host: "s", target: "volume:shop_data" },
      { id: "cccc2222dddd", shortId: "cccc2222", time: "t", host: "s", target: "files" },
    ];
    const discovered = [
      { target: "files", kind: "files" as const, label: "", note: null },
      { target: "volume:shop_data", kind: "volume" as const, label: "", note: null },
    ];
    expect(() => assertRestorable(snaps, discovered, "aaaa1111", "volume:shop_data")).not.toThrow();
    expect(() => assertRestorable(snaps, discovered, "ffff9999", "volume:shop_data")).toThrow(/doesn't belong to this project/);
    expect(() => assertRestorable(snaps, discovered, "cccc2222", "volume:shop_data")).toThrow(/holds files/);
    expect(() => assertRestorable([...snaps, { ...snaps[0]!, id: "eeee", shortId: "eeee", target: "volume:panel_caddy_data" }], discovered, "eeee", "volume:panel_caddy_data")).toThrow(
      /not part of this project/,
    );
  });

  it("runs left 'running' by a restart are marked failed at startup", () => {
    db.insert(backupRuns).values({ id: "stuck", kind: "project", trigger: "schedule", status: "running" }).run();
    recoverBackupRuns();
    expect(db.select().from(backupRuns).where(eq(backupRuns.id, "stuck")).get()).toMatchObject({ status: "failed", error: "Interrupted by a panel restart" });
  });
});
