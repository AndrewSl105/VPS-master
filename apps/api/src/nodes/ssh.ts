import crypto from "node:crypto";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import type { RawHostStats } from "@panel/shared";
import { parseDfBytes } from "@panel/shared";
import type { RunResult } from "../lib/exec";
import { shellJoin, shellQuote } from "../lib/shell";
import { assertInsideRoots } from "./local";
import { removeFilesViaShell } from "./remove-files";
import { HOST_FILE_ALLOWLIST, type NodeExecOptions, type NodeFs, type NodeStatus, type NodeTransport, type PtySession } from "./types";

// ───────────── Host keys ─────────────

/** OpenSSH-style fingerprint of a host key blob: "SHA256:<base64, no padding>". */
export function fingerprintOf(key: Buffer): string {
  return `SHA256:${crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** Key type from the SSH wire format ("ssh-ed25519", "ecdsa-sha2-nistp256", …). */
export function keyTypeOf(key: Buffer): string {
  if (key.length < 4) return "unknown";
  const len = key.readUInt32BE(0);
  return len > 0 && len < 64 && key.length >= 4 + len ? key.subarray(4, 4 + len).toString("ascii") : "unknown";
}

export class HostKeyMismatchError extends Error {
  constructor(
    public presented: string,
    public expected: string,
  ) {
    super(
      `The server's host key changed (now ${presented}, pinned ${expected}). Either the server was reinstalled, ` +
        `or someone is intercepting the connection (MITM). The panel will not connect until you accept the new key.`,
    );
  }
}

// ───────────── Connecting ─────────────

export interface SshAuth {
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** Pinned fingerprint; null only while probing during onboarding. */
  hostKeyFingerprint: string | null;
}

/** Turn ssh2 / socket errors into something a person can act on. */
export function humanizeSshError(err: unknown, t: { host: string; port: number; username: string }): string {
  if (err instanceof HostKeyMismatchError) return err.message;
  const e = err as { code?: string; level?: string; message?: string };
  const msg = e.message ?? String(err);
  if (e.level === "client-authentication" || /authentication methods failed/i.test(msg)) {
    return (
      `Login as "${t.username}" was refused: wrong password or key.` +
      (t.username === "root"
        ? " If the password is right, the server may forbid root password logins (PermitRootLogin in /etc/ssh/sshd_config) — use a private key, or a user with sudo."
        : "")
    );
  }
  if (e.code === "ECONNREFUSED") return `Connection refused on ${t.host}:${t.port}: SSH isn't listening on that port, or a firewall rejects it.`;
  if (e.code === "ETIMEDOUT" || /timed out/i.test(msg)) {
    return `No answer from ${t.host}:${t.port}. Check the address and that the firewall allows SSH from the panel's IP.`;
  }
  if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") return `The hostname ${t.host} doesn't resolve.`;
  if (e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH") return `${t.host} is unreachable from the panel (no route to host).`;
  if (e.code === "ECONNRESET") return `The connection to ${t.host}:${t.port} was reset (sshd closed it — e.g. fail2ban or MaxStartups).`;
  return `SSH error: ${msg}`;
}

/**
 * Open an authenticated connection. The host key is checked against `hostKeyFingerprint` before any
 * credentials are sent; a mismatch rejects with HostKeyMismatchError.
 */
export function connectSsh(target: SshTarget, opts: { readyTimeoutMs?: number; keepalive?: boolean } = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let mismatch: HostKeyMismatchError | null = null;
    const cfg: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.username,
      readyTimeout: opts.readyTimeoutMs ?? 20_000,
      keepaliveInterval: opts.keepalive === false ? 0 : 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => {
        const fp = fingerprintOf(key);
        if (!target.hostKeyFingerprint) return false; // never authenticate against an unpinned host
        if (fp !== target.hostKeyFingerprint) {
          mismatch = new HostKeyMismatchError(fp, target.hostKeyFingerprint);
          return false;
        }
        return true;
      },
    };
    if (target.auth.privateKey) {
      cfg.privateKey = target.auth.privateKey;
      if (target.auth.passphrase) cfg.passphrase = target.auth.passphrase;
    } else if (target.auth.password) {
      cfg.password = target.auth.password;
      cfg.tryKeyboard = true; // some sshd configs only offer keyboard-interactive for passwords
      client.on("keyboard-interactive", (_n, _i, _l, prompts, finish) => finish(prompts.map(() => target.auth.password!)));
    }
    client.once("ready", () => resolve(client));
    client.once("error", (err) => {
      client.end();
      reject(mismatch ?? err);
    });
    client.connect(cfg);
  });
}

/** Read a server's host key without authenticating (onboarding / accept-new-key). */
export function probeHostKey(host: string, port: number, timeoutMs = 15_000): Promise<{ fingerprint: string; type: string }> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let found: { fingerprint: string; type: string } | null = null;
    client.once("error", (err) => {
      client.end();
      if (found) resolve(found);
      else reject(err);
    });
    client.connect({
      host,
      port,
      username: "probe",
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => {
        found = { fingerprint: fingerprintOf(key), type: keyTypeOf(key) };
        return false; // abort before authentication
      },
    });
  });
}

// ───────────── Remote command wrapper ─────────────

/** Host path of the node Caddy's admin socket (see modules/servers/stack.ts). */
export const NODE_CADDY_ADMIN_SOCKET = "/run/panel-node/caddy/admin.sock";

const REMOTE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const PGID_MARK = "__PANEL_PGID:";

/**
 * Runs "$@" in its own process group and prints its id on stderr first, so the panel can kill the
 * whole tree (`docker compose build` and its children) — closing an SSH channel does not.
 * $1 = working directory. `setsid -w` on Linux; job control as a fallback where setsid is missing.
 */
const WRAPPER =
  `cd -- "$1" || exit 125; shift; ` +
  `if command -v setsid >/dev/null 2>&1; then exec setsid -w sh -c 'echo "${PGID_MARK}$$" >&2; exec "$@"' sh "$@"; ` +
  `else exec 3<&0; set -m; "$@" <&3 3<&- & p=$!; set +m; exec 3<&-; echo "${PGID_MARK}$p" >&2; wait "$p"; fi`;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The full remote command string: clean env (`env -i`), optional `sudo -n`, the process-group wrapper,
 * and every argument shell-quoted. Exported for tests.
 */
export function buildRemoteCommand(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; sudo: boolean }): string {
  const vars = [`PATH=${REMOTE_PATH}`, "LANG=C.UTF-8"];
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!ENV_KEY.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
    vars.push(`${k}=${v}`);
  }
  // HOME: the login user's (expanded by the remote shell), or root's under sudo.
  const home = opts.sudo ? "HOME=/root" : '"HOME=$HOME"';
  return [
    opts.sudo ? "sudo -n" : "",
    "env -i",
    home,
    shellJoin(vars),
    "sh -c",
    shellQuote(WRAPPER),
    "sh",
    shellQuote(opts.cwd ?? "."),
    shellJoin([cmd, ...args]),
  ]
    .filter(Boolean)
    .join(" ");
}

// ───────────── Transport ─────────────

interface ChannelExit {
  seen: boolean;
  code: number | null;
  signal: string | null;
}

/** sshd's default MaxSessions is 10 per connection; keep one spare. */
const MAX_SESSIONS_PER_CONN = 9;
const MAX_CONNS = 4;
const BACKOFF = [1, 2, 4, 8, 15, 30, 60];

interface Conn {
  client: Client;
  sessions: number;
}

export interface SshTransportOptions {
  serverId: string;
  target: SshTarget;
  useSudo: boolean;
  dataDir: string;
  onStatus?: (status: NodeStatus, message: string | null) => void;
}

export class SshTransport implements NodeTransport {
  readonly kind = "ssh" as const;
  readonly serverId: string;
  readonly dataDir: string;
  readonly roots: string[];
  private target: SshTarget;
  private useSudo: boolean;
  private onStatus?: SshTransportOptions["onStatus"];
  private conns: Conn[] = [];
  private connecting: Promise<Conn> | null = null;
  private waiters: (() => void)[] = [];
  private failures = 0;
  private retryAt = 0;
  private lastError: Error | null = null;
  private mismatch: HostKeyMismatchError | null = null;
  private closed = false;

  constructor(o: SshTransportOptions) {
    this.serverId = o.serverId;
    this.target = o.target;
    this.useSudo = o.useSudo;
    this.dataDir = o.dataDir;
    this.roots = [o.dataDir];
    this.onStatus = o.onStatus;
  }

  // ── connections ──

  private openConn(): Promise<Conn> {
    return connectSsh(this.target).then((client) => {
      const conn: Conn = { client, sessions: 0 };
      this.conns.push(conn);
      client.on("error", () => {}); // reported through "close"
      client.once("close", () => {
        this.conns = this.conns.filter((c) => c !== conn);
        if (!this.closed && !this.conns.length) this.onStatus?.("connecting", "Connection lost, reconnecting");
        this.wake();
      });
      return conn;
    });
  }

  /** The first connection, (re)connecting with backoff. */
  private async primary(): Promise<Conn> {
    if (this.closed) throw new Error("Transport closed");
    if (this.mismatch) throw this.mismatch;
    if (this.conns[0]) return this.conns[0];
    if (this.connecting) return this.connecting;
    if (Date.now() < this.retryAt) {
      const secs = Math.ceil((this.retryAt - Date.now()) / 1000);
      throw new Error(`Server offline (${this.lastError?.message ?? "unreachable"}; retrying in ${secs}s)`);
    }
    this.connecting = this.openConn()
      .then((c) => {
        this.failures = 0;
        this.lastError = null;
        this.onStatus?.("online", null);
        return c;
      })
      .catch((err: Error) => {
        if (err instanceof HostKeyMismatchError) {
          this.mismatch = err;
          this.onStatus?.("host_key_mismatch", err.message);
          throw err;
        }
        const human = new Error(humanizeSshError(err, this.target));
        this.lastError = human;
        this.retryAt = Date.now() + BACKOFF[Math.min(this.failures++, BACKOFF.length - 1)]! * 1000;
        this.onStatus?.("offline", human.message);
        throw human;
      })
      .finally(() => (this.connecting = null));
    return this.connecting;
  }

  private wake() {
    const w = this.waiters.splice(0);
    for (const fn of w) fn();
  }

  /**
   * A connection with a free session slot (exec, shell and — for non-root users — socket channels
   * count against sshd's MaxSessions). Opens extra connections up to MAX_CONNS, then waits.
   */
  private async session(): Promise<{ client: Client; release: () => void }> {
    for (;;) {
      await this.primary();
      let conn = this.conns.find((c) => c.sessions < MAX_SESSIONS_PER_CONN);
      if (!conn && this.conns.length < MAX_CONNS) conn = await this.openConn().catch(() => undefined);
      if (conn) {
        conn.sessions++;
        let released = false;
        const c = conn;
        return {
          client: c.client,
          release: () => {
            if (released) return;
            released = true;
            c.sessions--;
            this.wake();
          },
        };
      }
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /**
   * Raw command string on a session channel. The exit status and the close are recorded from the
   * moment the channel opens: a fast command's exit-status and close can arrive in the same read as
   * the exec confirmation, before the caller's code after `await` gets to add listeners.
   */
  private async channel(
    command: string,
    opts: { pty?: boolean } = {},
  ): Promise<{ ch: ClientChannel; client: Client; release: () => void; exit: ChannelExit; closed: Promise<void> }> {
    const { client, release } = await this.session();
    try {
      const exit: ChannelExit = { seen: false, code: null, signal: null };
      let closed!: Promise<void>;
      const ch = await new Promise<ClientChannel>((resolve, reject) =>
        client.exec(command, opts.pty ? { pty: true } : {}, (err, ch) => {
          if (err) return reject(err);
          ch.on("exit", (c: number | null, sig?: string) => {
            exit.seen = true;
            exit.code = c;
            exit.signal = sig ?? null;
          });
          closed = new Promise((r) => ch.once("close", () => r()));
          ch.once("close", release);
          resolve(ch);
        }),
      );
      return { ch, client, release, exit, closed };
    } catch (err) {
      release();
      throw err;
    }
  }

  // ── exec ──

  exec(cmd: string, args: string[], opts: NodeExecOptions = {}): Promise<RunResult> {
    return this.execWith(cmd, args, opts, this.useSudo).then((r) => r.result);
  }

  /** As the SSH login user, never through sudo (e.g. ~/.ssh/authorized_keys of that user). */
  execUser(cmd: string, args: string[], opts: NodeExecOptions = {}): Promise<RunResult> {
    return this.execWith(cmd, args, opts, false).then((r) => r.result);
  }

  private async execWith(
    cmd: string,
    args: string[],
    opts: NodeExecOptions,
    sudo: boolean,
    raw = false,
  ): Promise<{ result: RunResult; stdoutBuf: Buffer | null }> {
    const keep = opts.keepBytes ?? 256 * 1024;
    const command = buildRemoteCommand(cmd, args, { cwd: opts.cwd, env: opts.env, sudo });
    if (opts.signal?.aborted) return { result: { code: -1, stdout: "", stderr: "", aborted: true, timedOut: false }, stdoutBuf: null };
    const { ch, client, exit, closed: channelClosed } = await this.channel(command);

    return new Promise((resolve) => {
      // The SSH connection dropping mid-command (server rebooted, network gone) must read as such.
      let lost = false;
      const onConnClose = () => (lost = true);
      client.once("close", onConnClose);
      let stdout = "";
      let stderr = "";
      const outChunks: Buffer[] = [];
      let outBytes = 0;
      let aborted = false;
      let timedOut = false;
      let pgid: number | null = null;
      let killRequested = false;
      let closed = false;
      let markerDone = false;
      let errHead = ""; // stderr before the process-group marker
      const decoders = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
      const partial = { out: "", err: "" };

      const emit = (stream: "out" | "err", text: string) => {
        if (stream === "out") stdout = (stdout + text).slice(-keep);
        else stderr = (stderr + text).slice(-keep);
        if (!opts.onLine) return;
        const lines = (partial[stream] + text).split(/\r?\n|\r/);
        partial[stream] = lines.pop() ?? "";
        for (const l of lines) opts.onLine(l, stream);
      };

      const signalGroup = (sig: "TERM" | "KILL") => {
        if (pgid === null || closed) return;
        const killCmd = `${sudo ? "sudo -n " : ""}sh -c ${shellQuote(`kill -${sig} -${pgid} 2>/dev/null`)}`;
        void this.channel(killCmd)
          .then(({ ch: k }) => {
            k.on("data", () => {});
            k.stderr.on("data", () => {});
            k.end();
          })
          .catch(() => {});
      };
      const kill = () => {
        if (killRequested) return;
        killRequested = true;
        if (pgid !== null) signalGroup("TERM");
        setTimeout(() => signalGroup("KILL"), 5000).unref();
        setTimeout(() => !closed && ch.close(), 8000).unref();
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

      ch.on("data", (chunk: Buffer) => {
        if (raw) {
          outBytes += chunk.length;
          if (outBytes <= 64 * 1024 * 1024) outChunks.push(chunk);
        } else emit("out", decoders.out.write(chunk));
      });
      ch.stderr.on("data", (chunk: Buffer) => {
        let text = decoders.err.write(chunk);
        if (!markerDone) {
          errHead += text;
          const nl = errHead.indexOf("\n");
          if (nl < 0 && errHead.length < 4096) return;
          markerDone = true;
          const first = nl < 0 ? errHead : errHead.slice(0, nl);
          const m = new RegExp(`^${PGID_MARK}(\\d+)$`).exec(first.trim());
          if (m) {
            pgid = Number(m[1]);
            text = nl < 0 ? "" : errHead.slice(nl + 1);
            if (killRequested) signalGroup("TERM");
          } else text = errHead;
          errHead = "";
        }
        if (text) emit("err", text);
      });
      void channelClosed.then(() => {
        closed = true;
        client.removeListener("close", onConnClose);
        if (lost && !exit.seen && !aborted) stderr += "\nLost connection to the server";
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (!markerDone && errHead) emit("err", errHead);
        emit("out", decoders.out.end());
        emit("err", decoders.err.end());
        if (opts.onLine) {
          if (partial.out) opts.onLine(partial.out, "out");
          if (partial.err) opts.onLine(partial.err, "err");
        }
        resolve({
          result: { code: exit.code ?? -1, stdout, stderr, aborted, timedOut, signal: exit.signal, noExitStatus: !exit.seen && !lost && !aborted && !timedOut },
          stdoutBuf: raw ? Buffer.concat(outChunks) : null,
        });
      });

      if (typeof opts.input === "string") ch.end(opts.input);
      else if (opts.input) {
        opts.input.on("error", () => ch.end());
        opts.input.pipe(ch);
      } else ch.end();
    });
  }

  // ── files (through exec, so they work under sudo too; SFTP would run as the login user) ──

  private inRoot = (p: string) => assertInsideRoots(p, this.roots);

  private async ok(cmd: string, args: string[], opts: NodeExecOptions = {}): Promise<RunResult> {
    const r = await this.exec(cmd, args, opts);
    if (r.code !== 0) throw new Error(`${cmd} failed on the server: ${(r.stderr || r.stdout).trim().slice(-300) || `exit code ${r.code}`}`);
    return r;
  }

  fs: NodeFs = {
    readFile: async (p) => {
      const { result, stdoutBuf } = await this.execWith("cat", ["--", this.inRoot(p)], {}, this.useSudo, true);
      if (result.code !== 0) throw new Error(`Cannot read ${p}: ${result.stderr.trim()}`);
      return stdoutBuf!;
    },
    writeFile: async (p, data, mode = 0o600) => {
      const abs = this.inRoot(p);
      const script = 'umask 077; t="$1.tmp.$$"; if cat > "$t" && chmod "$2" "$t" && mv -f "$t" "$1"; then exit 0; fi; rm -f "$t"; exit 1';
      await this.ok("sh", ["-c", script, "sh", abs, mode.toString(8)], { input: typeof data === "string" ? data : Readable.from([data]) });
    },
    exists: async (p) => (await this.exec("test", ["-e", this.inRoot(p)])).code === 0,
    mkdirp: async (p, mode = 0o700) => {
      await this.ok("mkdir", ["-p", "-m", mode.toString(8), this.inRoot(p)]);
    },
    rm: async (p, opts = {}) => {
      const abs = this.inRoot(p);
      if (this.roots.includes(abs)) throw new Error("Refusing to remove a node root");
      await this.ok("rm", [opts.recursive ? "-rf" : "-f", "--", abs]);
    },
    removeFiles: async (dir, files) => removeFilesViaShell((c, a, o) => this.exec(c, a, o), this.inRoot(dir), files),
    extractTar: async (dir, tar) => {
      await this.ok("tar", ["-x", "--no-same-owner", "-C", this.inRoot(dir)], { input: tar, timeoutMs: 30 * 60_000 });
    },
  };

  // ── sockets, shell ──

  /** Host path of a node's unix sockets (Caddy's admin socket dir is bind-mounted from the node data dir). */
  socketPath(target: "docker" | "caddy-admin"): string {
    return target === "docker" ? "/var/run/docker.sock" : NODE_CADDY_ADMIN_SOCKET;
  }

  async openSocket(target: "docker" | "caddy-admin"): Promise<NodeJS.ReadWriteStream> {
    const path = this.socketPath(target);
    if (this.target.username === "root") {
      // Stream-local forwarding: no remote process, and doesn't count against MaxSessions.
      const { client } = await this.primary();
      return new Promise((resolve, reject) =>
        client.openssh_forwardOutStreamLocal(path, (err, stream) => (err ? reject(err) : resolve(stream))),
      );
    }
    // Non-root: the sockets are root-only, so relay through socat under sudo.
    const { ch } = await this.channel(`sudo -n socat STDIO UNIX-CONNECT:${shellQuote(path)}`);
    ch.stderr.on("data", () => {});
    return ch;
  }

  async openPty(opts: { cols: number; rows: number }): Promise<PtySession> {
    const { client, release } = await this.session();
    let ch: ClientChannel;
    try {
      ch = await new Promise<ClientChannel>((resolve, reject) =>
        client.shell({ term: "xterm-256color", cols: opts.cols, rows: opts.rows }, (err, c) => (err ? reject(err) : resolve(c))),
      );
    } catch (err) {
      release();
      throw err;
    }
    ch.once("close", release);
    ch.stderr.on("data", (d: Buffer) => ch.emit("data", d));
    let closed = false;
    return {
      stream: ch,
      resize: async (cols, rows) => {
        ch.setWindow(Math.min(200, rows), Math.min(500, cols), 0, 0);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        ch.close();
      },
    };
  }

  // ── host info ──

  async readHostStats(opts: { dockerRoot?: string } = {}): Promise<RawHostStats> {
    const sep = "__PANEL_SEP__";
    const script = [
      "cat /proc/stat",
      `echo ${sep}`,
      "cat /proc/meminfo",
      `echo ${sep}`,
      "cat /proc/loadavg",
      `echo ${sep}`,
      "cat /proc/net/dev",
      `echo ${sep}`,
      "df -B1 --output=used,avail / 2>/dev/null",
      `echo ${sep}`,
      'df -B1 --output=used,avail "$1" 2>/dev/null',
      "true",
    ].join("; ");
    const t = Date.now();
    const r = await this.exec("sh", ["-c", script, "sh", opts.dockerRoot ?? "/var/lib/docker"], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`Reading host stats failed: ${r.stderr.trim()}`);
    const [stat = "", meminfo = "", loadavg = "", netDev = "", dfRoot = "", dfDocker = ""] = r.stdout.split(`${sep}\n`);
    return { t, stat, meminfo, loadavg, netDev, diskRoot: parseDfBytes(dfRoot), diskDocker: parseDfBytes(dfDocker) };
  }

  async readHostFile(p: string): Promise<string | null> {
    if (!HOST_FILE_ALLOWLIST.test(p)) throw new Error(`Host file not allowed: ${p}`);
    const r = await this.exec("cat", ["--", p], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout : null;
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const t0 = Date.now();
    try {
      const r = await this.exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 });
      if (r.code === 0) return { ok: true, latencyMs: Date.now() - t0 };
      return { ok: false, latencyMs: Date.now() - t0, error: `Docker is not reachable on the server: ${(r.stderr || r.stdout).trim().slice(-200)}` };
    } catch (err) {
      if (err instanceof HostKeyMismatchError) throw err;
      return { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message };
    }
  }

  /** Is the host key pinned for this transport rejected? */
  get hostKeyMismatch(): HostKeyMismatchError | null {
    return this.mismatch;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const c of this.conns.splice(0)) c.client.end();
    this.wake();
  }
}
