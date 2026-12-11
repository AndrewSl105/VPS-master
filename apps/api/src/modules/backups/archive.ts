// Panel backup archives: tar.gz of panel.db + .env.panel, encrypted with age. No panel config or
// database imports here: the restore tool (src/restore.ts) uses this with the panel stopped.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Decrypter, Encrypter } from "age-encryption";

/** gzip'ed tar of a directory's files, as a stream (system tar). */
export function tarStream(dir: string, files: string[]): Readable {
  const child = spawn("tar", ["-czf", "-", "-C", dir, ...files], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d: Buffer) => (err += d));
  child.on("close", (code) => {
    if (code !== 0) child.stdout.destroy(new Error(`tar failed: ${err.trim()}`));
  });
  return child.stdout;
}

/** Encrypt a stream for an age recipient (streaming: nothing is held whole in memory). */
export async function encryptStream(src: Readable, recipient: string): Promise<Readable> {
  const e = new Encrypter();
  e.addRecipient(recipient);
  const out = await e.encrypt(Readable.toWeb(src) as ReadableStream<Uint8Array>);
  return Readable.fromWeb(out as import("node:stream/web").ReadableStream<Uint8Array>);
}

export async function decryptStream(src: Readable, identity: string): Promise<Readable> {
  const d = new Decrypter();
  d.addIdentity(identity.trim());
  const out = await d.decrypt(Readable.toWeb(src) as ReadableStream<Uint8Array>);
  return Readable.fromWeb(out as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
}

/**
 * Restore a panel backup into dataDir (the panel must be stopped: `install.sh --restore` does that).
 * The current panel.db / .env.panel are kept as *.pre-restore-<time>.
 */
export async function restorePanelBackup(encrypted: Readable, identity: string, dataDir: string): Promise<string[]> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "panel-restore-"));
  try {
    const plain = await decryptStream(encrypted, identity);
    await new Promise<void>((resolve, reject) => {
      const child = spawn("tar", ["-xzf", "-", "-C", tmp], { stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d: Buffer) => (err += d));
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed: ${err.trim()}`))));
      plain.on("error", (e) => {
        child.kill();
        reject(e);
      });
      plain.pipe(child.stdin);
    });
    if (!fs.existsSync(path.join(tmp, "panel.db"))) throw new Error("The backup has no panel.db");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const restored: string[] = [];
    for (const f of ["panel.db", ".env.panel"]) {
      const src = path.join(tmp, f);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(dataDir, f);
      if (fs.existsSync(dst)) fs.renameSync(dst, `${dst}.pre-restore-${stamp}`);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o600);
      restored.push(f);
    }
    // A WAL left from the old database would be replayed onto the restored one.
    for (const f of ["panel.db-wal", "panel.db-shm"]) {
      const p = path.join(dataDir, f);
      if (fs.existsSync(p)) fs.renameSync(p, `${p}.pre-restore-${stamp}`);
    }
    return restored;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
