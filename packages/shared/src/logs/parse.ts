import type { AccessInfo, LifecycleEvent, LogEntry, LogLevel, ParsedLine } from "./types";

// ───────────── Levels ─────────────

export const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

const LEVEL_ALIASES: Record<string, LogLevel> = {
  trace: "trace",
  verbose: "debug",
  debug: "debug",
  dbug: "debug",
  info: "info",
  information: "info",
  notice: "info",
  log: "info",
  warn: "warn",
  warning: "warn",
  wrn: "warn",
  error: "error",
  err: "error",
  eror: "error",
  fatal: "fatal",
  critical: "fatal",
  crit: "fatal",
  panic: "fatal",
  emerg: "fatal",
  alert: "fatal",
};

/** Maps level names ("WARNING", "crit") and pino/bunyan numbers (30, 50) to a LogLevel. */
export function normalizeLevel(v: unknown): LogLevel | null {
  if (typeof v === "number") {
    if (v >= 60) return "fatal";
    if (v >= 50) return "error";
    if (v >= 40) return "warn";
    if (v >= 30) return "info";
    if (v >= 20) return "debug";
    return "trace";
  }
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (/^\d+$/.test(s)) return normalizeLevel(Number(s));
  return LEVEL_ALIASES[s] ?? null;
}

const LEADING_TS =
  /^\[?(\d{4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:\s?(?:Z|UTC|[+-]\d\d:?\d\d))?)\]?\s*/;
const LEVEL_UPPER =
  /(?:^|[\s[(|<])(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC|LOG(?=:))(?=[\s\])|>:,-]|$)/;
const LEVEL_BRACKET =
  /[[(<](trace|debug|info|notice|warn|warning|error|err|crit|critical|alert|emerg|fatal)[\])>]/i;
const LEVEL_KV = /\b(?:level|lvl|severity)=["']?([a-z]+)/i;

/**
 * Detects a level from a plain text line: an upper-case token near the start (INFO, WARNING:, [ERROR]),
 * a bracketed lower-case token ([error], as nginx writes), logfmt level=…, then keywords as a fallback.
 */
export function detectLevel(text: string): LogLevel | null {
  const head = text.slice(0, 160);
  const kv = LEVEL_KV.exec(head);
  if (kv && normalizeLevel(kv[1])) return normalizeLevel(kv[1]);
  const up = LEVEL_UPPER.exec(head);
  if (up) return normalizeLevel(up[1]);
  const br = LEVEL_BRACKET.exec(head);
  if (br) return normalizeLevel(br[1]);
  // Keywords: exception class names, "panic:", "error:" at the start.
  if (/^(?:panic|fatal error):/i.test(text)) return "fatal";
  if (
    /^(?:error|err)\b[:\s]/i.test(text) ||
    /\b[A-Z]\w*(?:Error|Exception)\b(?::|\s|$)/.test(head) ||
    /^Traceback \(most recent/.test(text)
  )
    return "error";
  if (/^warn(?:ing)?\b[:\s]/i.test(text) || /\b\w*Warning:/.test(head)) return "warn";
  return null;
}

/** Strips a leading timestamp and level token: "2026-12-05 11:00:01,123 [INFO] app: started" → "app: started". */
function stripPrefixes(text: string): { message: string; lineTs: string | null } {
  let s = text;
  let lineTs: string | null = null;
  const ts = LEADING_TS.exec(s);
  if (ts) {
    lineTs = toIso(ts[1]!);
    s = s.slice(ts[0].length);
  }
  const lvl =
    /^(?:\[\d+\]\s+)?[[(<]?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC|LOG(?=:)|trace|debug|info|notice|warn|warning|error|crit|alert|emerg)[\])>]?(?::(?=\s)|:(?=[\w.]+:)|\s*[-|:]?\s+|$)/.exec(
      s,
    );
  if (lvl) s = s.slice(lvl[0].length);
  s = s.replace(/^\d+#\d+:\s+(?:\*\d+\s+)?/, ""); // nginx error log: "29#29: *1 connect() failed"
  return { message: s.trim() || text.trim(), lineTs };
}

function toIso(s: string): string | null {
  let v = s
    .replace(",", ".")
    .replace(/\//g, "-")
    .replace(" ", "T")
    .replace(/\s?UTC$/, "Z");
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(v)) v += "Z"; // no zone written: assume UTC (Docker's own timestamp wins anyway)
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// ───────────── Access logs ─────────────

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

/** "05/Dec/2026:11:10:32 +0000" → ISO UTC. Date.parse can't read this format. */
export function parseClfDate(s: string): string | null {
  const m =
    /^(\d{1,2})\/([A-Z][a-z]{2})\/(\d{4}):(\d\d):(\d\d):(\d\d)(?:\.(\d+))?\s*([+-])(\d\d):?(\d\d)$/.exec(
      s.trim(),
    );
  if (!m) return null;
  const mon = MONTHS[m[2]!];
  if (mon === undefined) return null;
  const ms = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  const offset = (m[8] === "-" ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10])) * 60_000;
  const t = Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]), ms) - offset;
  return new Date(t).toISOString();
}

// ip ident user [time] "request" status bytes ["referer" "ua"] ["xff"] [rest]
const ACCESS_RE =
  /^(\S+) \S+ \S+ \[([^\]]+)\] "((?:[^"\\]|\\.)*)" (\d{3}) (\d+|-)(?: "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)")?(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

/** Parses a trailing $request_time: "0.042", rt=0.042, request_time=0.042, urt="0.040", 42ms. Returns ms. */
function parseDuration(rest: string): number | null {
  const s = rest.trim();
  if (!s) return null;
  const kv = /\b(?:rt|request_time|req_time|duration|took)=["']?(\d+(?:\.\d+)?)(ms|s)?/.exec(s);
  if (kv) return kv[2] === "ms" ? Number(kv[1]) : Number(kv[1]) * 1000;
  const ms = /(?:^|\s)(\d+(?:\.\d+)?)ms(?:\s|$)/.exec(s);
  if (ms) return Number(ms[1]);
  const sec = /(?:^|\s)"?(\d+\.\d+)"?(?:\s|$)/.exec(s);
  if (sec) return Number(sec[1]) * 1000;
  return null;
}

const unq = (v: string | undefined): string | null =>
  v === undefined || v === "" || v === "-" ? null : v.replace(/\\(.)/g, "$1");

export function parseAccessLine(text: string): AccessInfo | null {
  const m = ACCESS_RE.exec(text);
  if (!m) return null;
  const req = /^([A-Z]{3,10}) (\S+)(?: (HTTP\/[\d.]+))?$/.exec(m[3] ?? "");
  const xff = unq(m[8]);
  const firstXff = xff?.split(",")[0]?.trim();
  return {
    upstreamIp: m[1]!,
    method: req?.[1] ?? null,
    path: req?.[2] ?? null,
    protocol: req?.[3] ?? null,
    status: Number(m[4]),
    bytes: m[5] === "-" ? null : Number(m[5]),
    referer: unq(m[6]),
    userAgent: unq(m[7]),
    clientIp: firstXff && firstXff !== "-" ? firstXff : m[1]!,
    durationMs: parseDuration(m[9] ?? ""),
    loggedAt: parseClfDate(m[2]!),
  };
}

// ───────────── JSON & logfmt ─────────────

const JSON_LEVEL_KEYS = ["level", "lvl", "severity", "levelname", "log.level", "loglevel"];
const JSON_MSG_KEYS = ["msg", "message", "event", "error", "err"];
const JSON_TIME_KEYS = ["time", "ts", "timestamp", "@timestamp", "t", "datetime", "asctime"];

function fieldText(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 300 ? `${s.slice(0, 299)}…` : s;
}

function jsonTime(v: unknown): string | null {
  if (typeof v === "number") {
    const ms = v > 1e14 ? v / 1000 : v > 1e11 ? v : v * 1000; // µs, ms or s
    return new Date(ms).toISOString();
  }
  return typeof v === "string" ? toIso(v) : null;
}

function parseJsonLine(text: string): ParsedLine | null {
  const s = text.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(s);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const flat: Record<string, unknown> = { ...rec };
  // ECS style: {"log": {"level": "info"}}
  if (rec.log && typeof rec.log === "object" && "level" in (rec.log as object))
    flat["log.level"] = (rec.log as Record<string, unknown>).level;
  const pick = (keys: string[]) => keys.find((k) => flat[k] !== undefined && flat[k] !== null);
  const lk = pick(JSON_LEVEL_KEYS);
  const mk = pick(JSON_MSG_KEYS);
  const tk = pick(JSON_TIME_KEYS);
  const level = lk ? normalizeLevel(flat[lk]) : null;
  const message = mk ? fieldText(flat[mk]) : "";
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === lk || k === mk || k === tk || (k === "log" && lk === "log.level")) continue;
    if (k === "stack" || k === "stack_trace" || k === "exc_info") continue;
    fields[k] = fieldText(v);
  }
  const stackSrc = rec.stack ?? rec.stack_trace ?? rec.exc_info;
  const out: ParsedLine = {
    type: "app",
    level: level ?? (mk === "error" || mk === "err" ? "error" : null),
    message: message || s,
    raw: text,
    fields: Object.keys(fields).length ? fields : undefined,
    lineTs: tk ? jsonTime(flat[tk]) : null,
  };
  if (typeof stackSrc === "string" && stackSrc.includes("\n"))
    (out as ParsedLine & { stack?: string[] }).stack = stackSrc.split("\n");
  return out;
}

/** key=value key2="quoted value" (Go loggers). Only used when the line has both level= and msg=. */
function parseLogfmt(text: string): ParsedLine | null {
  if (!/\blevel=/.test(text) || !/\bmsg=/.test(text)) return null;
  const kv: Record<string, string> = {};
  const re = /([\w.@-]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
  for (let m = re.exec(text); m; m = re.exec(text))
    kv[m[1]!] = m[2]!.startsWith('"') ? m[2]!.slice(1, -1).replace(/\\(.)/g, "$1") : m[2]!;
  const { level, msg, time, ts, ...rest } = kv;
  return {
    type: "app",
    level: normalizeLevel(level),
    message: msg || text,
    raw: text,
    fields: Object.keys(rest).length ? rest : undefined,
    lineTs: time || ts ? toIso((time || ts)!) : null,
  };
}

// ───────────── Single line ─────────────

/** Parses one line of text. Never throws, never drops: unrecognised input becomes a "raw" entry. */
export function parseLine(text: string): ParsedLine & { stack?: string[] } {
  const access = parseAccessLine(text);
  if (access) {
    const message = access.method ? `${access.method} ${access.path ?? ""}` : text;
    return {
      type: "access",
      level: access.status >= 500 ? "error" : access.status >= 400 ? "warn" : "info",
      message,
      raw: text,
      access,
      lineTs: access.loggedAt,
    };
  }
  const json = parseJsonLine(text);
  if (json) return json;
  const lf = parseLogfmt(text);
  if (lf) return lf;
  const level = detectLevel(text);
  const { message, lineTs } = stripPrefixes(text);
  if (level) return { type: "app", level, message, raw: text, lineTs };
  return { type: "raw", level: null, message: text, raw: text, lineTs };
}

// ───────────── Lifecycle events ─────────────

export function lifecycleMessage(e: LifecycleEvent): string {
  switch (e.action) {
    case "start":
      return "Container started";
    case "restart":
      return "Container restarted";
    case "oom":
      return "Container ran out of memory (OOM kill)";
    case "health":
      return `Health check: ${e.detail ?? "changed"}`;
    case "die":
      return e.exitCode === null
        ? "Container stopped"
        : `Container exited with code ${e.exitCode}${e.exitCode === 0 ? "" : e.exitCode === 137 ? " (killed)" : e.exitCode === 143 ? " (terminated)" : " (error)"}`;
  }
}

export function lifecycleEntry(
  id: number,
  ts: string,
  service: string,
  containerId: string,
  event: LifecycleEvent,
): LogEntry {
  const message = lifecycleMessage(event);
  const bad =
    (event.action === "die" && event.exitCode !== null && ![0, 143].includes(event.exitCode)) ||
    event.action === "oom" ||
    event.detail === "unhealthy";
  return {
    id,
    ts,
    service,
    containerId,
    stream: "event",
    type: "event",
    level: bad ? "error" : "info",
    message,
    raw: `[docker] ${message}`,
    event,
  };
}

// ───────────── Multi-line merging ─────────────

const PY_TRACEBACK = /^Traceback \(most recent call last\):\s*$/;
const PY_CHAIN =
  /^(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\s*$/;
const PY_EXC_LAST =
  /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Warning|Iteration|Fault|Failure)\b(?::.*)?$|^[A-Za-z_][\w.]*\.[A-Z]\w*:\s.*$/;
const FRAME =
  /^(?:\s+at\s+\S|\tat\s|\s*\.\.\.\s\d+\s(?:more|common frames omitted)|Caused by:\s|\s+File\s"|\s{4,}\S)/;

const NODE_CRASH = /^node:[\w/.-]+:\d+$/;
const PG_DETAIL = /^\S.*\[\d+\] (?:DETAIL|STATEMENT|HINT|CONTEXT|QUERY|LOCATION):/;
/** Lines this close to the entry's first line were written together (one multi-line message). */
const BURST_MS = 100;

/** A stack frame or traceback marker (used to decide that merged lines mean an error). */
export function isStackLine(l: string): boolean {
  return /^(?:\s+at\s+\S|\tat\s|Traceback \(most recent|\s+File\s")/.test(l);
}

/** How long after an entry a stack trace may still attach to it. */
const MERGE_WINDOW_MS = 5_000;

type Op = { kind: "entry"; entry: LogEntry } | { kind: "append"; id: number; lines: string[] };

export interface RawLine {
  /** Docker timestamp (RFC3339Nano) or null. */
  t: string | null;
  stream: "out" | "err";
  text: string;
}

/**
 * Incremental parser for one container. Feed lines in order; it holds the newest entry back so
 * continuation lines (Python tracebacks, JS/Java "at …" frames) can be merged into it as `stack`.
 * Call `flush()` when the stream goes idle. A continuation arriving after a flush is returned as
 * an "append" op for the already-emitted entry. State is per container, across stdout and stderr.
 */
export class ContainerLogParser {
  private pending: LogEntry | null = null;
  private last: LogEntry | null = null;
  private python = false;
  /** Just after a Python traceback's last line: blank lines and "During handling…" still belong to it. */
  private afterPython = false;

  constructor(
    private readonly service: string,
    private readonly containerId: string,
    private readonly nextId: () => number,
  ) {}

  push(line: RawLine): Op[] {
    const text = line.text.replace(/\r$/, "");
    const ops: Op[] = [];
    const target = this.pending ?? this.last;
    if (target && this.isContinuation(text, target, line.t)) {
      if (this.pending) this.addStack(this.pending, [text]);
      else {
        this.addStack(target, [text]);
        ops.push({ kind: "append", id: target.id, lines: [text] });
      }
      return ops;
    }
    this.python = false;
    this.afterPython = false;
    const done = this.flush();
    if (done) ops.push(done);
    const p = parseLine(text);
    const ts = line.t ? normalizeDockerTs(line.t) : p.lineTs;
    const entry: LogEntry = {
      id: this.nextId(),
      ts,
      service: this.service,
      containerId: this.containerId,
      stream: line.stream,
      type: p.type,
      level: p.level,
      message: p.message,
      raw: p.raw,
    };
    if (p.access) entry.access = p.access;
    if (p.fields) entry.fields = p.fields;
    if (p.stack) entry.stack = p.stack;
    if (PY_TRACEBACK.test(text)) {
      // A traceback with nothing before it to attach to: it becomes its own error entry.
      this.python = true;
      entry.type = "app";
      entry.level = "error";
    }
    this.pending = entry;
    return ops;
  }

  /** Emits the held-back entry, if any. */
  flush(): Op | null {
    if (!this.pending) return null;
    const e = this.pending;
    this.pending = null;
    this.last = e;
    return { kind: "entry", entry: e };
  }

  private addStack(e: LogEntry, lines: string[]) {
    (e.stack ??= []).push(...lines);
    if (e.stack.length > 1000) e.stack.splice(0, e.stack.length - 1000);
    if (e.type === "raw") e.type = "app";
    // A Node crash dump starts with "node:events:505"; the error line inside is the real message.
    if (NODE_CRASH.test(e.message)) {
      const err = lines.find((l) => /^(?:\w*Error\b|error:)/.test(l));
      if (err) e.message = err;
    }
    // Real stack frames mean something failed (except under an access line, whose status speaks for itself).
    if (
      e.type !== "access" &&
      lines.some(isStackLine) &&
      (!e.level || LEVEL_RANK[e.level] < LEVEL_RANK.error)
    )
      e.level = "error";
  }

  private isContinuation(text: string, prev: LogEntry, t: string | null): boolean {
    if (prev.type === "event") return false;
    let burst = false;
    if (t && prev.ts) {
      const dt = Date.parse(normalizeDockerTs(t) ?? "") - Date.parse(prev.ts);
      if (dt > MERGE_WINDOW_MS) return false;
      // Same write burst: a multi-line message printed at once (prev.ts is the entry's first line).
      burst = dt <= BURST_MS;
    }
    if (PY_TRACEBACK.test(text)) {
      this.python = true;
      this.afterPython = false;
      return true;
    }
    if (this.afterPython) {
      if (text === "") return true;
      this.afterPython = false;
      if (PY_CHAIN.test(text)) {
        this.python = true;
        return true;
      }
      return false;
    }
    if (this.python) {
      if (text === "" || /^\s/.test(text) || PY_CHAIN.test(text)) return true;
      if (PY_EXC_LAST.test(text)) {
        this.python = false; // the exception line closes the traceback (unless a chained one follows)
        this.afterPython = true;
        return true;
      }
      this.python = false;
      return false;
    }
    if (burst && prev.type !== "access") {
      if (NODE_CRASH.test(prev.raw)) return true;
      if (text === "" || /^\s/.test(text) || /^[}\])]/.test(text)) return true;
      if (prev.stack && /^(?:Emitted '|Node\.js v\d|Caused by:)/.test(text)) return true;
      if (PG_DETAIL.test(text)) return true;
    }
    if (!prev.stack && !looksLikeStackStart(prev)) {
      // "    at foo" right after a plain line still counts (JS errors print message then frames).
      return /^(?:\s+at\s+\S|\tat\s)/.test(text);
    }
    return FRAME.test(text) || (/^Caused by:/.test(text) && !!prev.stack);
  }
}

function looksLikeStackStart(e: LogEntry): boolean {
  return /(?:Error|Exception)\b/.test(e.message) || e.level === "error" || e.level === "fatal";
}

/** Docker RFC3339Nano → ISO with milliseconds. */
export function normalizeDockerTs(t: string): string | null {
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Sort/compare key for Docker RFC3339Nano timestamps (keeps nanoseconds; string-comparable). */
export function tsKey(t: string): string {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(t);
  if (!m) return t;
  return `${m[1]}.${(m[2] ?? "").padEnd(9, "0").slice(0, 9)}Z`;
}

/** One-line summary of what went wrong in an entry: the exception line of its stack, else its message. */
export function errorSummary(e: LogEntry): string {
  if (e.stack?.length) {
    for (let i = e.stack.length - 1; i >= 0; i--) {
      const l = e.stack[i]!.trim();
      if (l && (PY_EXC_LAST.test(l) || /^\w*(?:Error|Exception)\b/.test(l))) return l;
    }
  }
  return e.message;
}
