import fs from "node:fs";
import path from "node:path";
import type { OnboardingEvent, OnboardingState, OnboardingStep, SetupRunDto } from "@panel/shared";
import { config } from "../../config";

/**
 * Setup log of a server on the panel's disk: <DATA_DIR>/servers/<id>/setup.log, one JSON event per
 * line. Every setup run (first setup, retries, rebuilds, transport switches) appends a "run" marker,
 * its log lines and its final state, so the log stays readable after setup and after a panel restart.
 * Lines are masked before they get here (OnboardingJob.line).
 */

type LineEvent = Extract<OnboardingEvent, { type: "line" }>;
type FileEvent = { type: "run"; t: number; from: OnboardingStep; onlySteps: OnboardingStep[] | null } | LineEvent | { type: "state"; t: number; state: OnboardingState };

/** Above this size the oldest part is dropped when a new run starts. */
const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_BYTES = 1024 * 1024;
/** Runs returned by readSetupLog (newest first). */
const MAX_RUNS = 10;

export function setupLogPath(serverId: string, dataDir = config.DATA_DIR): string {
  if (!/^[A-Za-z0-9_-]+$/.test(serverId)) throw new Error(`Invalid server id: ${serverId}`);
  return path.join(dataDir, "servers", serverId, "setup.log");
}

function trim(file: string) {
  try {
    const size = fs.statSync(file).size;
    if (size <= MAX_BYTES) return;
    const buf = fs.readFileSync(file);
    let tail = buf.subarray(buf.length - KEEP_BYTES);
    const nl = tail.indexOf(0x0a);
    tail = nl >= 0 ? tail.subarray(nl + 1) : Buffer.alloc(0);
    fs.writeFileSync(file, tail, { mode: 0o600 });
  } catch {
    // no file yet
  }
}

/** Appends one setup run's events. Write errors are ignored: the live log must never fail a setup. */
export class SetupLogWriter {
  private fd: number | null = null;

  constructor(serverId: string, run: { from: OnboardingStep; onlySteps?: OnboardingStep[] }, dataDir?: string) {
    try {
      const file = setupLogPath(serverId, dataDir);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      trim(file);
      this.fd = fs.openSync(file, "a", 0o600);
      this.write({ type: "run", t: Date.now(), from: run.from, onlySteps: run.onlySteps ?? null });
    } catch {
      this.fd = null;
    }
  }

  private write(e: FileEvent) {
    if (this.fd === null) return;
    try {
      fs.writeSync(this.fd, `${JSON.stringify(e)}\n`);
    } catch {
      this.close();
    }
  }

  line(e: LineEvent) {
    this.write(e);
  }

  /** Final state of the run, then close. */
  finish(state: OnboardingState) {
    this.write({ type: "state", t: Date.now(), state });
    this.close();
  }

  close() {
    if (this.fd === null) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // already closed
    }
    this.fd = null;
  }
}

/** Setup runs of a server, newest first (at most MAX_RUNS). A run without a final state was interrupted or is still running. */
export function readSetupLog(serverId: string, dataDir?: string): SetupRunDto[] {
  let text: string;
  try {
    text = fs.readFileSync(setupLogPath(serverId, dataDir), "utf8");
  } catch {
    return [];
  }
  const runs: SetupRunDto[] = [];
  let cur: SetupRunDto | null = null;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let e: FileEvent;
    try {
      e = JSON.parse(raw) as FileEvent;
    } catch {
      continue;
    }
    if (e.type === "run") {
      cur = { startedAt: new Date(e.t).toISOString(), finishedAt: null, from: e.from, onlySteps: e.onlySteps, status: "interrupted", state: null, lines: [] };
      runs.push(cur);
    } else if (cur && e.type === "line") {
      cur.lines.push(e);
    } else if (cur && e.type === "state") {
      cur.state = e.state;
      cur.finishedAt = new Date(e.t).toISOString();
      cur.status = e.state.status === "done" ? "done" : "failed";
    }
  }
  return runs.reverse().slice(0, MAX_RUNS);
}

export function deleteSetupLog(serverId: string, dataDir?: string) {
  try {
    fs.rmSync(path.dirname(setupLogPath(serverId, dataDir)), { recursive: true, force: true });
  } catch {
    // nothing to delete
  }
}
