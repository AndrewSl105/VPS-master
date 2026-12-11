import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Called per complete output line (stdout and stderr), already decoded. */
  onLine?: (line: string, stream: "out" | "err") => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Max bytes of stdout/stderr kept in the result (tail). */
  keepBytes?: number;
  /** stdin: a string, or a stream piped in (e.g. a tar archive). */
  input?: string | NodeJS.ReadableStream;
  /**
   * Don't inherit the panel's environment (it holds PANEL_MASTER_KEY etc.). Only PATH/HOME plus `env`.
   * Use for anything that interpolates env (docker compose) or runs user-controlled code.
   */
  cleanEnv?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
  /** SSH only: the signal that ended the remote command (code is then -1). */
  signal?: string | null;
  /** SSH only: the channel closed without the server reporting an exit status or a signal. */
  noExitStatus?: boolean;
}

export class CommandError extends Error {
  constructor(
    message: string,
    public result: RunResult,
  ) {
    super(message);
  }
}

/**
 * Run a binary with an argument array (never a shell string). Streams lines, keeps output tails,
 * supports abort (SIGTERM, then SIGKILL after 5s) and timeouts.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const keep = opts.keepBytes ?? 256 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.cleanEnv
        ? { PATH: process.env.PATH, HOME: process.env.HOME ?? "/root", LANG: "C.UTF-8", ...opts.env }
        : { ...process.env, ...opts.env },
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let aborted = false;
    let timedOut = false;
    const partial = { out: "", err: "" };

    const kill = () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 5000).unref();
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

    const handle = (stream: "out" | "err") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stream === "out") stdout = (stdout + text).slice(-keep);
      else stderr = (stderr + text).slice(-keep);
      if (!opts.onLine) return;
      const lines = (partial[stream] + text).split(/\r?\n|\r/);
      partial[stream] = lines.pop() ?? "";
      for (const l of lines) opts.onLine(l, stream);
    };
    child.stdout?.on("data", handle("out"));
    child.stderr?.on("data", handle("err"));
    if (typeof opts.input === "string") child.stdin?.end(opts.input);
    else if (opts.input) {
      // A child that exits early closes stdin; don't crash on EPIPE, the exit code tells the story.
      child.stdin?.on("error", () => {});
      opts.input.on("error", (err) => child.stdin?.destroy(err as Error));
      opts.input.pipe(child.stdin!);
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.onLine) {
        if (partial.out) opts.onLine(partial.out, "out");
        if (partial.err) opts.onLine(partial.err, "err");
      }
      resolve({ code: code ?? -1, stdout, stderr, aborted, timedOut });
    });
  });
}

/** run() that throws CommandError on non-zero exit. */
export async function runOk(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const res = await run(cmd, args, opts);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim().split("\n").slice(-5).join("\n");
    const why = res.aborted ? "cancelled" : res.timedOut ? "timed out" : `exit code ${res.code}`;
    throw new CommandError(`${cmd} ${args[0] ?? ""} failed (${why})${detail ? `: ${detail}` : ""}`, res);
  }
  return res;
}
