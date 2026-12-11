import type { RawHostStats } from "@panel/shared";
import type { RunResult } from "../lib/exec";

export type { RawHostStats };

export type TransportKind = "local" | "ssh" | "agent";
export type NodeStatus = "online" | "offline" | "connecting" | "host_key_mismatch" | "error";

export interface NodeExecOptions {
  cwd?: string;
  /** Extra variables. The command always runs with a clean env (PATH/HOME/LANG + these), never the panel's. */
  env?: Record<string, string>;
  onLine?: (line: string, stream: "out" | "err") => void;
  /** Abort must really kill the process on the node (TERM, then KILL after 5 s). */
  signal?: AbortSignal;
  timeoutMs?: number;
  keepBytes?: number;
  input?: string | NodeJS.ReadableStream;
}

/** Interactive shell with a PTY on the node's host. */
export interface PtySession {
  /** Raw terminal bytes both ways. */
  stream: NodeJS.ReadWriteStream;
  resize(cols: number, rows: number): Promise<void>;
  /** Ends the shell and frees whatever runs it (helper container, SSH channel). Idempotent. */
  close(): Promise<void>;
}

export interface NodeFs {
  readFile(path: string): Promise<Buffer>;
  /** Atomic: written to a temp file next to the target, then renamed. */
  writeFile(path: string, data: string | Buffer, mode?: number): Promise<void>;
  exists(path: string): Promise<boolean>;
  mkdirp(path: string, mode?: number): Promise<void>;
  rm(path: string, opts?: { recursive?: boolean }): Promise<void>;
  /** Extract a tar stream into dir. */
  extractTar(dir: string, tar: NodeJS.ReadableStream): Promise<void>;
  /**
   * Delete repo-relative files under dir, skipping any whose parent directory resolves elsewhere
   * (a symlink must never redirect a delete). Returns how many were removed and which were skipped.
   */
  removeFiles(dir: string, files: string[]): Promise<{ removed: number; skipped: string[] }>;
}

/**
 * Everything the panel needs from a machine it deploys to. Paths are paths on the node; `fs` only
 * works inside the node's allowed roots (see docs/MULTI_SERVER.md).
 */
export interface NodeTransport {
  readonly serverId: string;
  readonly kind: TransportKind;
  /** Node data root: projects live in <dataDir>/projects/<slug>. */
  readonly dataDir: string;

  /** Run a binary with an argument array. Same semantics as run() in lib/exec.ts. */
  exec(cmd: string, args: string[], opts?: NodeExecOptions): Promise<RunResult>;

  fs: NodeFs;

  /** Bidirectional stream to a unix socket on the node. */
  openSocket(target: "docker" | "caddy-admin"): Promise<NodeJS.ReadWriteStream>;

  /** Interactive shell on the node's host (Terminal page). */
  openPty(opts: { cols: number; rows: number }): Promise<PtySession>;

  /** Raw host metrics; parsing is shared (packages/shared/src/host-stats.ts). */
  readHostStats(opts?: { dockerRoot?: string }): Promise<RawHostStats>;

  /**
   * Read one host file from a fixed allowlist (os-release, hostname, ufw config, /proc/…/net/*),
   * outside the fs roots. Null when missing. See docs/MULTI_SERVER.md, «Рішення».
   */
  readHostFile(path: string): Promise<string | null>;

  ping(): Promise<{ ok: boolean; latencyMs: number }>;
  close(): Promise<void>;
}

/** Host files a transport may read through readHostFile(). */
export const HOST_FILE_ALLOWLIST =
  /^\/(etc\/(os-release|hostname|ufw\/(ufw\.conf|user\.rules|user6\.rules))|proc\/(1\/)?net\/(fib_trie|if_inet6|dev))$/;
