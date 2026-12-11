/**
 * Restore the panel from an encrypted backup (panel.db + .env.panel). Run with the panel STOPPED —
 * `install.sh --restore` does that — because panel.db is replaced:
 *
 *   node dist/restore.js --file backup.tar.gz.age [--data-dir /var/lib/panel]
 *   node dist/restore.js --latest   (S3 from env: S3_ENDPOINT S3_BUCKET [S3_REGION S3_PREFIX S3_PATH_STYLE=true]
 *                                     AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY)
 *
 * The backup key (AGE-SECRET-KEY-1…) comes from --key-file, $PANEL_BACKUP_KEY, or is asked for.
 * Without it the backup cannot be decrypted: the panel never stored it.
 */
import fs from "node:fs";
import readline from "node:readline";
import { restorePanelBackup } from "./modules/backups/archive";
import { S3Client } from "./lib/s3/client";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function askKey(): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("No backup key: pass --key-file or set PANEL_BACKUP_KEY");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  process.stdout.write("Backup key (AGE-SECRET-KEY-1…, input hidden): ");
  out._writeToOutput = () => {}; // don't echo the key
  const key = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return key.trim();
}

async function main() {
  const dataDir = arg("data-dir") ?? process.env.DATA_DIR ?? "/var/lib/panel";
  const keyFile = arg("key-file");
  const identity = keyFile ? fs.readFileSync(keyFile, "utf8").split("\n").find((l) => l.startsWith("AGE-SECRET-KEY-"))?.trim() : process.env.PANEL_BACKUP_KEY || (await askKey());
  if (!identity?.startsWith("AGE-SECRET-KEY-")) throw new Error("That is not an age secret key (it starts with AGE-SECRET-KEY-1)");

  let source: NodeJS.ReadableStream;
  let label: string;
  const file = arg("file");
  if (file) {
    source = fs.createReadStream(file);
    label = file;
  } else if (flag("latest") || arg("object")) {
    const env = process.env;
    if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
      throw new Error("Set S3_ENDPOINT, S3_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and S3_REGION, S3_PREFIX if used)");
    }
    const client = new S3Client({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION || "us-east-1",
      pathStyle: (env.S3_PATH_STYLE ?? "true") !== "false",
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    });
    let key = arg("object");
    if (!key) {
      const prefix = (env.S3_PREFIX ?? "panel").replace(/^\/+|\/+$/g, "");
      const list = (await client.listObjects(`${prefix ? `${prefix}/` : ""}panel/`)).filter((o) => o.key.endsWith(".tar.gz.age")).sort((a, b) => b.key.localeCompare(a.key));
      if (!list.length) throw new Error("No panel backups found in the bucket");
      key = list[0]!.key;
    }
    source = await client.getObject(key);
    label = key;
  } else {
    throw new Error("Usage: restore.js --file <backup.tar.gz.age> | --latest | --object <key>  [--data-dir DIR] [--key-file F]");
  }
  console.log(`Restoring ${label} into ${dataDir}`);
  const restored = await restorePanelBackup(source as import("node:stream").Readable, identity, dataDir);
  console.log(`Restored: ${restored.join(", ")}. The previous files were kept as *.pre-restore-<time>. Start the panel again.`);
}

main().catch((err: Error) => {
  console.error(`Restore failed: ${err.message}`);
  process.exit(1);
});
