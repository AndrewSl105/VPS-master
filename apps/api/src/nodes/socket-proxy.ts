import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

let runDir: string | null = null;

/**
 * Directory for the panel's per-node unix sockets (0700). /run/panel in the container; a temp dir
 * where /run isn't writable (dev).
 */
export function panelRunDir(): string {
  if (runDir) return runDir;
  for (const dir of [process.env.PANEL_RUN_DIR, "/run/panel", path.join(os.tmpdir(), "panel-run")]) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      runDir = dir;
      return dir;
    } catch {
      /* next */
    }
  }
  throw new Error("No writable directory for node sockets (set PANEL_RUN_DIR)");
}

/**
 * A local unix socket whose every connection is piped to a stream on a node (Docker or Caddy admin
 * socket there). dockerode / http clients talk to the local path, so logs, attach, exec, stats and
 * events stream the same way for every transport.
 */
export class SocketProxy {
  private server: net.Server;
  private clients = new Set<net.Socket>();

  constructor(
    readonly socketPath: string,
    open: () => Promise<NodeJS.ReadWriteStream>,
  ) {
    this.server = net.createServer((local) => {
      this.clients.add(local);
      local.once("close", () => this.clients.delete(local));
      local.pause();
      open()
        .then((remote) => {
          const r = remote as NodeJS.ReadWriteStream & { destroy?: (e?: Error) => void; on: NodeJS.ReadWriteStream["on"] };
          const done = () => {
            local.destroy();
            r.destroy?.();
          };
          r.on("error", done);
          r.on("close", done);
          r.on("end", () => local.end());
          local.on("error", done);
          local.on("close", done);
          local.pipe(r as NodeJS.WritableStream);
          (r as NodeJS.ReadableStream).pipe(local);
          local.resume();
        })
        .catch(() => local.destroy());
    });
    fs.rmSync(socketPath, { force: true });
    // Binding a unix socket happens synchronously here, so the path is usable right after construction.
    this.server.listen(socketPath);
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      /* not bound yet on some platforms; the directory is 0700 anyway */
    }
  }

  close() {
    for (const c of this.clients) c.destroy();
    this.server.close();
    fs.rmSync(this.socketPath, { force: true });
  }
}
