import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { DeployLogEvent, DeploymentStatus, DeployStep } from "@panel/shared";

/** In-process pub/sub of log events, keyed by deployment id. */
export const logBus = new EventEmitter();
logBus.setMaxListeners(200);

const MASK = "••••••";
// eslint-disable-next-line no-control-regex -- matching ANSI escape sequences is the point
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MAX_LINE = 4000;

/**
 * Values shorter than this are never masked: a 3-letter value like "app" would otherwise be
 * blanked out inside every word and path that contains it ("/app/", "application"), making logs
 * unreadable while protecting nothing (such a value is guessable anyway).
 */
export const MIN_SECRET_MASK_LEN = 6;

export function maskText(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= MIN_SECRET_MASK_LEN && out.includes(s)) out = out.split(s).join(MASK);
  return out;
}

/** Writes NDJSON events to a file and broadcasts them. All text is masked with known secrets. */
export class DeployLog {
  private secrets: string[] = [];

  constructor(
    private deploymentId: string,
    private file: string,
  ) {}

  addSecrets(values: string[]) {
    this.secrets = [...new Set([...this.secrets, ...values.filter((v) => v.length >= MIN_SECRET_MASK_LEN)])].sort((a, b) => b.length - a.length);
  }

  private emit(ev: DeployLogEvent) {
    fs.appendFileSync(this.file, JSON.stringify(ev) + "\n", { mode: 0o600 });
    logBus.emit(this.deploymentId, ev);
  }

  line(text: string, stream: "out" | "err" | "info" = "out") {
    // Strip ANSI cursor/erase sequences from build output; keep it readable.
    const clean = maskText(text, this.secrets).replace(ANSI_RE, "");
    if (!clean.trim()) return;
    this.emit({ t: Date.now(), type: "line", stream, text: clean.length > MAX_LINE ? clean.slice(0, MAX_LINE) + " …" : clean });
  }

  info(text: string) {
    this.line(text, "info");
  }

  stepStart(step: DeployStep) {
    this.emit({ t: Date.now(), type: "step", step, phase: "start" });
  }

  stepEnd(step: DeployStep, ok: boolean, durationMs: number) {
    this.emit({ t: Date.now(), type: "step", step, phase: "end", ok, durationMs });
  }

  status(status: DeploymentStatus, failedStep: DeployStep | null = null) {
    this.emit({ t: Date.now(), type: "status", status, failedStep });
  }
}

export function readLogEvents(file: string | null): DeployLogEvent[] {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as DeployLogEvent;
      } catch {
        return null;
      }
    })
    .filter((e): e is DeployLogEvent => e !== null);
}
