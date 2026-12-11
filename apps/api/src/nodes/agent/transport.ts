import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AgentInfo, ExecExit, FsExistsResult, FsReadResult, FsRemoveFilesResult, HostReadFileResult, RawHostStats } from "@panel/shared";
import type { RunResult } from "../../lib/exec";
import { assertInsideRoots } from "../local";
import { HOST_FILE_ALLOWLIST, type NodeExecOptions, type NodeFs, type NodeTransport, type PtySession } from "../types";
import { agentHub, type AgentSession } from "./hub";

/** A pushed host sample younger than this is used instead of asking the agent. */
const SAMPLE_FRESH_MS = 15_000;

/**
 * A node reached through its agent's outgoing WebSocket. Requests are RPCs; streams (exec output,
 * tar, Docker / Caddy sockets, terminals) are multiplexed channels with flow control.
 */
export class AgentTransport implements NodeTransport {
  readonly kind = "agent" as const;
  readonly roots: string[];

  constructor(
    readonly serverId: string,
    readonly dataDir: string,
  ) {
    this.roots = [dataDir];
  }

  private session(): AgentSession {
    const s = agentHub.session(this.serverId);
    if (!s) throw new Error("Server offline: the agent is not connected");
    return s;
  }

  private inRoot = (p: string) => assertInsideRoots(p, this.roots);

  async exec(cmd: string, args: string[], opts: NodeExecOptions = {}): Promise<RunResult> {
    const keep = opts.keepBytes ?? 256 * 1024;
    if (opts.signal?.aborted) return { code: -1, stdout: "", stderr: "", aborted: true, timedOut: false };
    const s = this.session();
    const ch = s.openChannel();
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let timedOut = false;
    const dec = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
    const partial = { out: "", err: "" };
    const emit = (stream: "out" | "err", text: string) => {
      if (stream === "out") stdout = (stdout + text).slice(-keep);
      else stderr = (stderr + text).slice(-keep);
      if (!opts.onLine) return;
      const lines = (partial[stream] + text).split(/\r?\n|\r/);
      partial[stream] = lines.pop() ?? "";
      for (const l of lines) opts.onLine(l, stream);
    };
    const exited = new Promise<ExecExit | null>((resolve) => {
      ch.on("data", (b: Buffer) => emit("out", dec.out.write(b)));
      ch.on("stderr", (b: Buffer) => emit("err", dec.err.write(b)));
      ch.once("exit", (e: ExecExit) => resolve(e));
      ch.once("close", () => resolve(null));
      ch.once("error", () => resolve(null));
    });

    await s.rpc("exec.start", {
      channel: ch.id,
      cmd,
      args,
      cwd: opts.cwd,
      env: opts.env,
      stdin: opts.input !== undefined,
      timeoutMs: opts.timeoutMs,
    }).catch((err: Error) => {
      ch.destroy();
      throw err;
    });

    const kill = () => {
      ch.signal("TERM");
      setTimeout(() => ch.signal("KILL"), 5000).unref();
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs)
      : null;

    if (typeof opts.input === "string") ch.end(opts.input);
    else if (opts.input) (opts.input as Readable).pipe(ch);
    else ch.end();

    const exit = await exited;
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    emit("out", dec.out.end());
    emit("err", dec.err.end());
    if (opts.onLine) {
      if (partial.out) opts.onLine(partial.out, "out");
      if (partial.err) opts.onLine(partial.err, "err");
    }
    if (!exit) stderr += "\nLost connection to the server";
    ch.destroy();
    return { code: exit ? Number(exit.code) : -1, stdout, stderr, aborted, timedOut };
  }

  fs: NodeFs = {
    readFile: async (p) => Buffer.from((await this.session().rpc<FsReadResult>("fs.read", { path: this.inRoot(p) })).data, "base64"),
    writeFile: async (p, data, mode = 0o600) => {
      await this.session().rpc("fs.write", { path: this.inRoot(p), data: Buffer.from(data).toString("base64"), mode });
    },
    exists: async (p) => (await this.session().rpc<FsExistsResult>("fs.exists", { path: this.inRoot(p) })).exists,
    mkdirp: async (p, mode = 0o700) => {
      await this.session().rpc("fs.mkdirp", { path: this.inRoot(p), mode });
    },
    rm: async (p, opts = {}) => {
      const abs = this.inRoot(p);
      if (this.roots.includes(abs)) throw new Error("Refusing to remove a node root");
      await this.session().rpc("fs.rm", { path: abs, recursive: !!opts.recursive });
    },
    removeFiles: async (dir, files) => {
      if (!files.length) return { removed: 0, skipped: [] };
      const r = await this.session().rpc<FsRemoveFilesResult>("fs.removeFiles", { dir: this.inRoot(dir), files });
      return { removed: Number(r.removed), skipped: r.skipped };
    },
    extractTar: async (dir, tar) => {
      const s = this.session();
      const ch = s.openChannel();
      const done = s.rpc("fs.extractTar", { channel: ch.id, dir: this.inRoot(dir) }, 30 * 60_000);
      (tar as Readable).on("error", (err) => ch.destroy(err));
      (tar as Readable).pipe(ch);
      try {
        await done;
      } finally {
        ch.destroy();
      }
    },
  };

  async openSocket(target: "docker" | "caddy-admin"): Promise<NodeJS.ReadWriteStream> {
    const s = this.session();
    const ch = s.openChannel();
    try {
      await s.rpc("socket.open", { channel: ch.id, target }, 15_000);
    } catch (err) {
      ch.destroy();
      throw err;
    }
    return ch;
  }

  async openPty(opts: { cols: number; rows: number }): Promise<PtySession> {
    const s = this.session();
    const ch = s.openChannel();
    try {
      await s.rpc("pty.open", { channel: ch.id, cols: opts.cols, rows: opts.rows }, 15_000);
    } catch (err) {
      ch.destroy();
      throw err;
    }
    return {
      stream: ch,
      resize: async (cols, rows) => ch.resize(Math.min(500, cols), Math.min(200, rows)),
      close: async () => {
        ch.destroy();
      },
    };
  }

  /** The agent pushes a sample every 5 s; ask only when none is fresh. */
  async readHostStats(opts: { dockerRoot?: string } = {}): Promise<RawHostStats> {
    const s = this.session();
    if (s.lastSample && Date.now() - s.lastSample.t < SAMPLE_FRESH_MS) {
      const sample = s.lastSample;
      return sample;
    }
    return s.rpc<RawHostStats>("host.stats", { dockerRoot: opts.dockerRoot }, 15_000);
  }

  async readHostFile(p: string): Promise<string | null> {
    if (!HOST_FILE_ALLOWLIST.test(p)) throw new Error(`Host file not allowed: ${p}`);
    const r = await this.session().rpc<HostReadFileResult>("host.readFile", { path: p }, 15_000);
    return r.text ?? null;
  }

  /** Online = the agent answers; Docker being down is reported, not treated as offline. */
  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string; docker?: AgentInfo["docker"] }> {
    const t0 = Date.now();
    const s = agentHub.session(this.serverId);
    if (!s) return { ok: false, latencyMs: 0, error: "The agent is not connected" };
    try {
      const info = await s.rpc<AgentInfo>("agent.info", {}, 10_000);
      return { ok: true, latencyMs: Date.now() - t0, docker: info.docker };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message };
    }
  }

  async info(): Promise<AgentInfo> {
    return this.session().rpc<AgentInfo>("agent.info", {}, 10_000);
  }

  async close(): Promise<void> {}
}
