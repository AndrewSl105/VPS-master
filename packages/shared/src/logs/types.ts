/** Structured log entries produced by the log parser (server) and rendered by the log viewer (web). */

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export type LogEntryType = "access" | "app" | "event" | "raw";

/** One HTTP request from an nginx/combined-style access log line. */
export interface AccessInfo {
  /** Address that connected to the server (usually the reverse proxy). */
  upstreamIp: string;
  method: string | null;
  path: string | null;
  protocol: string | null;
  status: number;
  bytes: number | null;
  referer: string | null;
  userAgent: string | null;
  /** Real client: first address of the trailing X-Forwarded-For field, else upstreamIp. */
  clientIp: string;
  /** Only when the log format includes $request_time (or similar). */
  durationMs: number | null;
  /** The timestamp written inside the access line (ISO, UTC). */
  loggedAt: string | null;
}

export interface LifecycleEvent {
  action: "start" | "die" | "restart" | "oom" | "health";
  exitCode: number | null;
  /** For health events: healthy | unhealthy. */
  detail?: string | null;
}

export interface LogEntry {
  /** Monotonic per stream connection; stable key for the UI. */
  id: number;
  /** RFC3339 UTC timestamp (from Docker, else from the line itself). */
  ts: string | null;
  service: string;
  containerId: string;
  stream: "out" | "err" | "event";
  type: LogEntryType;
  level: LogLevel | null;
  /** Human message (level/timestamp prefixes stripped); for access entries: the request line. */
  message: string;
  /** The original text, secrets masked. For merged entries the first line only (stack holds the rest). */
  raw: string;
  access?: AccessInfo;
  /** Extra key/values from JSON lines, stringified. */
  fields?: Record<string, string>;
  /** Continuation lines merged into this entry (stack traces). */
  stack?: string[];
  event?: LifecycleEvent;
}

/** Fields the parser fills from the text alone. */
export type ParsedLine = Pick<
  LogEntry,
  "type" | "level" | "message" | "raw" | "access" | "fields" | "event"
> & {
  /** Timestamp found inside the text (ISO), if any. */
  lineTs: string | null;
};

/** Server → client messages on /ws/projects/:slug/logs. */
export type ProjectLogMessage =
  | { type: "hello"; viewerIp: string | null; tail: number }
  | { type: "entries"; entries: LogEntry[]; backlog?: boolean }
  /** Lines merged into an entry the client already has (a stack trace that arrived late). */
  | { type: "append"; id: number; stack: string[] }
  | { type: "error"; message: string };
