import { errorSummary, type LogEntry } from "@panel/shared";

const timeFmt = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const minuteFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const fullFmt = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
  hour12: false,
});

export const fmtTime = (iso: string) => timeFmt.format(new Date(iso));
export const fmtMinute = (ms: number) => minuteFmt.format(new Date(ms));
export const fmtFull = (iso: string) => fullFmt.format(new Date(iso));
export const fmtUtc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/** "Europe/Kyiv, UTC+2" */
export function timezoneLabel(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const off = -new Date().getTimezoneOffset();
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  return `${tz}, UTC${off >= 0 ? "+" : "−"}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

export const isError = (e: LogEntry) => e.level === "error" || e.level === "fatal";
/** Warnings from the services themselves; 4xx requests are the client's problem and don't count. */
export const isWarning = (e: LogEntry) => e.level === "warn" && e.type !== "access";

/** Status-class / level buckets used by the segmented filter. */
export type ClassFilter = "all" | "2xx" | "3xx" | "4xx" | "5xx" | "events";
export function classOf(e: LogEntry): Exclude<ClassFilter, "all"> {
  if (!e.access) return "events";
  const c = Math.floor(e.access.status / 100);
  return c >= 5 ? "5xx" : c === 4 ? "4xx" : c === 3 ? "3xx" : "2xx";
}

/**
 * Finds the error a service logged around a 5xx response (up to 10 s before, 2 s after), to show
 * under the request. Built once per entries change; lookups are binary searches.
 */
export function makeErrorLookup(entries: readonly LogEntry[]) {
  const byService = new Map<string, { t: number; text: string }[]>();
  for (const e of entries) {
    if (e.access || e.type === "event" || !isError(e) || !e.ts) continue;
    const list = byService.get(e.service) ?? [];
    list.push({ t: Date.parse(e.ts), text: errorSummary(e) });
    byService.set(e.service, list);
  }
  return (e: LogEntry): string | null => {
    if (!e.ts) return null;
    const list = byService.get(e.service);
    if (!list?.length) return null;
    const t = Date.parse(e.ts);
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.t <= t + 2000) lo = mid + 1;
      else hi = mid;
    }
    const hit = list[lo - 1];
    return hit && t - hit.t <= 10_000 ? hit.text : null;
  };
}

const TAG_COLORS: [string, string][] = [
  ["#2e1065", "#c4b5fd"],
  ["#500724", "#f9a8d4"],
  ["#082f49", "#7dd3fc"],
  ["#052e16", "#86efac"],
  ["#172554", "#93c5fd"],
  ["#422006", "#fcd34d"],
  ["#4a044e", "#f0abfc"],
  ["#042f2e", "#5eead4"],
  ["#431407", "#fdba74"],
  ["#1e1b4b", "#a5b4fc"],
];

/** Stable per-service tag colors (hash of the name). */
export function serviceColor(name: string): { bg: string; fg: string } {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const [bg, fg] = TAG_COLORS[h % TAG_COLORS.length]!;
  return { bg, fg };
}

/** Exited one-shot containers (minio-init, db-migrate…) are tucked away behind one chip. */
export const isInitName = (name: string) =>
  /(^|[-_])(init|migrate|migration|migrations|setup|seed|bootstrap)([-_]\d+)?$/i.test(name);

export function curlFor(e: LogEntry, origin: string | null): string | null {
  const a = e.access;
  if (!a?.path || !a.method) return null;
  const base = origin ?? (a.referer ? safeOrigin(a.referer) : null) ?? "http://localhost";
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const parts = [
    "curl",
    a.method === "GET" ? null : `-X ${a.method}`,
    q(base + a.path),
    a.userAgent ? `-H ${q(`User-Agent: ${a.userAgent}`)}` : null,
    a.referer ? `-H ${q(`Referer: ${a.referer}`)}` : null,
  ];
  return parts.filter(Boolean).join(" ");
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function entryToLogLine(e: LogEntry): string {
  const head = `${e.ts ?? ""} [${e.service}] ${e.raw}`;
  return e.stack?.length ? `${head}\n${e.stack.join("\n")}` : head;
}
