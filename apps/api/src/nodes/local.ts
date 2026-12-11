import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type Docker from "dockerode";
import { statfsUsage, type DiskUsage, type RawHostStats } from "@panel/shared";
import { config } from "../config";
import { run, type RunResult } from "../lib/exec";
import { removeFilesViaShell } from "./remove-files";
import { HOST_FILE_ALLOWLIST, type NodeExecOptions, type NodeFs, type NodeTransport, type PtySession } from "./types";

export const DOCKER_SOCKET = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
export const CADDY_SOCKET = process.env.CADDY_ADMIN_SOCKET ?? "/run/caddy-admin/admin.sock";

/** Throws unless `p` is absolute and inside one of `roots`. Returns the normalized path. */
export function assertInsideRoots(p: string, roots: string[]): string {
  if (!path.isAbsolute(p)) throw new Error(`Node path must be absolute: ${p}`);
  const abs = path.resolve(p);
  if (!roots.some((r) => abs === r || abs.startsWith(r + path.sep))) {
    throw new Error(`Path outside the node's allowed roots: ${p}`);
  }
  return abs;
}

function readFirst(paths: string[]): string | null {
  for (const p of paths) {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      /* next */
    }
  }
  return null;
}

function statfs(p: string): DiskUsage {
  try {
    return statfsUsage(fs.statfsSync(p));
  } catch {
    return { used: 0, total: 0 };
  }
}

/**
 * The machine the panel itself runs on: the Docker socket, Caddy's admin socket and the host's /proc
 * and / (mounted read-only at HOST_PROC / HOST_ROOT) are all local. This is exactly the pre-0.11
 * behaviour, moved behind the NodeTransport interface.
 */
export class LocalTransport implements NodeTransport {
  readonly kind = "local" as const;
  readonly dataDir = config.DATA_DIR;
  /** fs is limited to project directories: DATA_DIR also holds panel.db and .env.panel (master key). */
  readonly roots = [path.join(config.DATA_DIR, "projects")];
  // Prefer the host's /proc and / (read-only mounts); fall back to our own (dev).
  private procRoot = fs.existsSync(path.join(config.HOST_PROC, "stat")) ? config.HOST_PROC : "/proc";
  private hostRoot = fs.existsSync(config.HOST_ROOT) ? config.HOST_ROOT : "/";
  private selfImage: string | null = null;

  constructor(
    readonly serverId: string,
    private docker: Docker,
  ) {}

  exec(cmd: string, args: string[], opts: NodeExecOptions = {}): Promise<RunResult> {
    return run(cmd, args, { ...opts, cleanEnv: true });
  }

  fs: NodeFs = {
    readFile: async (p) => fs.promises.readFile(assertInsideRoots(p, this.roots)),
    writeFile: async (p, data, mode = 0o600) => {
      const abs = assertInsideRoots(p, this.roots);
      const tmp = `${abs}.tmp-${crypto.randomBytes(4).toString("hex")}`;
      try {
        await fs.promises.writeFile(tmp, data, { mode });
        await fs.promises.chmod(tmp, mode); // umask-proof
        await fs.promises.rename(tmp, abs);
      } catch (err) {
        await fs.promises.rm(tmp, { force: true });
        throw err;
      }
    },
    exists: async (p) => fs.existsSync(assertInsideRoots(p, this.roots)),
    mkdirp: async (p, mode = 0o700) => {
      await fs.promises.mkdir(assertInsideRoots(p, this.roots), { recursive: true, mode });
    },
    rm: async (p, opts = {}) => {
      const abs = assertInsideRoots(p, this.roots);
      if (this.roots.includes(abs)) throw new Error("Refusing to remove a node root");
      await fs.promises.rm(abs, { recursive: !!opts.recursive, force: true });
    },
    removeFiles: async (dir, files) => removeFilesViaShell((c, a, o) => this.exec(c, a, o), assertInsideRoots(dir, this.roots), files),
    extractTar: async (dir, tar) => {
      const abs = assertInsideRoots(dir, this.roots);
      const res = await this.exec("tar", ["-x", "--no-same-owner", "-C", abs], { input: tar, timeoutMs: 30 * 60_000 });
      if (res.code !== 0) throw new Error(`tar failed: ${(res.stderr || res.stdout).trim().slice(-300)}`);
    },
  };

  openSocket(target: "docker" | "caddy-admin"): Promise<NodeJS.ReadWriteStream> {
    const socketPath = target === "docker" ? DOCKER_SOCKET : CADDY_SOCKET;
    return new Promise((resolve, reject) => {
      const sock = net.connect(socketPath);
      sock.once("connect", () => {
        sock.off("error", reject);
        resolve(sock);
      });
      sock.once("error", reject);
    });
  }

  /** The panel's own image (contains nsenter + bash); avoids pulling anything. */
  private async panelImage(): Promise<string> {
    if (this.selfImage) return this.selfImage;
    const info = await this.docker.getContainer(os.hostname()).inspect();
    this.selfImage = info.Config.Image;
    return this.selfImage;
  }

  /**
   * Root shell on the host: a short-lived privileged helper container (host PID namespace) runs
   * `nsenter -t 1` into the host's mount/UTS/IPC/net/PID namespaces. Removed when the session ends.
   */
  async openPty(opts: { cols: number; rows: number }): Promise<PtySession> {
    const container = await this.docker.createContainer({
      Image: await this.panelImage(),
      Entrypoint: [],
      Cmd: [
        "nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--",
        "/bin/sh", "-c", "cd /root 2>/dev/null || cd /; if [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi",
      ],
      Tty: true,
      OpenStdin: true,
      StdinOnce: false,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Env: ["TERM=xterm-256color", "HOME=/root", "LANG=C.UTF-8"],
      Labels: { "panel.managed": "system", "panel.role": "host-shell" },
      Healthcheck: { Test: ["NONE"] }, // the panel image's health check doesn't apply to a shell
      HostConfig: { Privileged: true, PidMode: "host", NetworkMode: "none", AutoRemove: true },
    });
    let closed = false;
    try {
      const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
      await container.start();
      // Size comes from the client's first resize message (as before); opts matter for SSH shells.
      void opts;
      return {
        stream,
        resize: async (cols, rows) => {
          await container.resize({ w: Math.min(500, cols), h: Math.min(200, rows) }).catch(() => undefined);
        },
        close: async () => {
          if (closed) return;
          closed = true;
          stream.end();
          await container.kill().catch(() => undefined);
        },
      };
    } catch (err) {
      await container.remove({ force: true }).catch(() => undefined);
      throw err;
    }
  }

  async readHostStats(opts: { dockerRoot?: string } = {}): Promise<RawHostStats> {
    const proc = (rel: string) => fs.readFileSync(path.join(this.procRoot, rel), "utf8");
    // PID 1's view = the host network namespace (our own /proc/net would be the container's).
    let netDev: string;
    try {
      netDev = proc("1/net/dev");
    } catch {
      netDev = proc("net/dev");
    }
    return {
      t: Date.now(),
      stat: proc("stat"),
      meminfo: proc("meminfo"),
      loadavg: proc("loadavg"),
      netDev,
      diskRoot: statfs(this.hostRoot),
      diskDocker: statfs(path.join(this.hostRoot, opts.dockerRoot ?? "/var/lib/docker")),
    };
  }

  async readHostFile(p: string): Promise<string | null> {
    if (!HOST_FILE_ALLOWLIST.test(p)) throw new Error(`Host file not allowed: ${p}`);
    const rel = p.slice(1);
    // Host mount first, then our own filesystem (dev / no mounts).
    const base = rel.startsWith("proc/") ? [path.join(config.HOST_PROC, rel.slice("proc/".length))] : [path.join(config.HOST_ROOT, rel)];
    return readFirst([...base, p]);
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const t0 = Date.now();
    const ok = await this.docker
      .ping()
      .then(() => true)
      .catch(() => false);
    return { ok, latencyMs: Date.now() - t0 };
  }

  async close(): Promise<void> {}
}
