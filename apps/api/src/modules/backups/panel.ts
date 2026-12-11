import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PanelBackupDto } from "@panel/shared";
import { config } from "../../config";
import { sqlite } from "../../db/client";
import type { S3Client } from "../../lib/s3/client";
import { encryptStream, tarStream } from "./archive";
import { backupRecipient, s3Client } from "./settings";

export { decryptStream, encryptStream, restorePanelBackup } from "./archive";

/** Object keys: <prefix>/panel/panel-2026-12-11T03-30-00Z.tar.gz.age (sortable by time). */
export const panelBackupKey = (prefix: string, at = new Date()) =>
  `${prefix ? `${prefix}/` : ""}panel/panel-${at.toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z")}.tar.gz.age`;

/**
 * Snapshot panel.db (VACUUM INTO: consistent while the panel runs) plus .env.panel (the master key),
 * tar + gzip, encrypt with the backup key, stream to S3. Returns the object key and size.
 */
export async function backupPanel(opts: { client?: S3Client; prefix?: string; dataDir?: string } = {}): Promise<{ key: string; bytes: number }> {
  const recipient = backupRecipient();
  const { client, prefix } = opts.client ? { client: opts.client, prefix: opts.prefix ?? "" } : s3Client();
  const dataDir = opts.dataDir ?? config.DATA_DIR;
  const envFile = path.join(dataDir, ".env.panel");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "panel-backup-"));
  try {
    const dbCopy = path.join(tmp, "panel.db");
    sqlite.prepare("VACUUM INTO ?").run(dbCopy);
    const files = ["panel.db"];
    if (fs.existsSync(envFile)) {
      fs.copyFileSync(envFile, path.join(tmp, ".env.panel"));
      fs.chmodSync(path.join(tmp, ".env.panel"), 0o600);
      files.push(".env.panel");
    } else if (process.env.PANEL_MASTER_KEY) {
      // Dev / unusual installs: rebuild the essentials so the backup is still restorable.
      fs.writeFileSync(path.join(tmp, ".env.panel"), `PANEL_MASTER_KEY=${process.env.PANEL_MASTER_KEY}\nSESSION_SECRET=${process.env.SESSION_SECRET ?? ""}\n`, { mode: 0o600 });
      files.push(".env.panel");
    }
    const key = panelBackupKey(prefix);
    const encrypted = await encryptStream(tarStream(tmp, files), recipient);
    const r = await client.upload(key, encrypted, { contentType: "application/octet-stream" });
    return { key, bytes: r.bytes };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function listPanelBackups(opts: { client?: S3Client; prefix?: string } = {}): Promise<PanelBackupDto[]> {
  const { client, prefix } = opts.client ? { client: opts.client, prefix: opts.prefix ?? "" } : s3Client();
  const list = await client.listObjects(`${prefix ? `${prefix}/` : ""}panel/`);
  return list
    .filter((o) => o.key.endsWith(".tar.gz.age"))
    .sort((a, b) => b.key.localeCompare(a.key))
    .map((o) => ({ key: o.key, size: o.size, createdAt: o.lastModified.toISOString() }));
}

/** Keep the newest `keep` panel backups, delete the rest. */
export async function prunePanelBackups(keep: number, opts: { client?: S3Client; prefix?: string } = {}): Promise<string[]> {
  const { client } = opts.client ? { client: opts.client } : s3Client();
  const all = await listPanelBackups(opts);
  const extra = all.slice(keep);
  for (const o of extra) await client.deleteObject(o.key);
  return extra.map((o) => o.key);
}
