import { LEVEL_RANK, normalizeLevel } from "./parse";
import type { LogEntry, LogLevel } from "./types";

/**
 * Search syntax for the log viewer. Space-separated terms, all must match:
 *   free text            substring of the line (case-insensitive), "quoted phrases" allowed
 *   status:500 status:5xx status:>=400 status:<300
 *   path:/videos         path starts with (path:*thumb* glob, path:=/videos exact, query string ignored)
 *   ip:91.123.*          client IP glob
 *   method:POST          request method
 *   level:warn           exact level; level:>=warn for warn and above
 *   service:admin        service name glob
 *   -term / -status:2xx  negates a term
 */
export type LogPredicate = (e: LogEntry) => boolean;

export interface ParsedQuery {
  test: LogPredicate;
  /** Free-text parts, for highlighting. */
  text: string[];
  /** Terms that could not be understood (shown as a hint). */
  invalid: string[];
  empty: boolean;
}

function tokenize(q: string): string[] {
  const out: string[] = [];
  const re = /(-?)(?:([\w]+):)?("([^"]*)"|\S+)/g;
  for (let m = re.exec(q); m; m = re.exec(q)) out.push(m[0]);
  return out;
}

function glob(pattern: string): RegExp {
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`, "i");
}

function statusTest(v: string): LogPredicate | null {
  const cls = /^([1-5])xx$/i.exec(v);
  if (cls) {
    const c = Number(cls[1]);
    return (e) => !!e.access && Math.floor(e.access.status / 100) === c;
  }
  const cmp = /^(>=|<=|>|<|=)?(\d{3})$/.exec(v);
  if (!cmp) return null;
  const n = Number(cmp[2]);
  const op = cmp[1] ?? "=";
  return (e) => {
    const s = e.access?.status;
    if (s === undefined) return false;
    return op === ">=" ? s >= n : op === "<=" ? s <= n : op === ">" ? s > n : op === "<" ? s < n : s === n;
  };
}

function levelTest(v: string): LogPredicate | null {
  const m = /^(>=|<=|>|<)?(\w+)$/.exec(v);
  const lvl: LogLevel | null = m ? normalizeLevel(m[2]) : null;
  if (!m || !lvl) return null;
  const r = LEVEL_RANK[lvl];
  const op = m[1];
  return (e) => {
    if (!e.level) return false;
    const x = LEVEL_RANK[e.level];
    return op === ">=" ? x >= r : op === "<=" ? x <= r : op === ">" ? x > r : op === "<" ? x < r : x === r;
  };
}

/** Text a free-text term is matched against. */
export function searchableText(e: LogEntry): string {
  let s = e.raw;
  if (e.stack) s += `\n${e.stack.join("\n")}`;
  if (e.message !== e.raw) s += `\n${e.message}`;
  return s;
}

export function parseQuery(q: string): ParsedQuery {
  const preds: LogPredicate[] = [];
  const text: string[] = [];
  const invalid: string[] = [];
  for (const tok of tokenize(q.trim())) {
    const neg = tok.startsWith("-") && tok.length > 1;
    const body = neg ? tok.slice(1) : tok;
    const kv = /^(\w+):(.+)$/.exec(body);
    let p: LogPredicate | null = null;
    const key = kv?.[1]?.toLowerCase();
    const val = kv?.[2]?.replace(/^"|"$/g, "") ?? "";
    switch (key) {
      case "status":
        p = statusTest(val);
        break;
      case "level":
        p = levelTest(val.toLowerCase());
        break;
      case "method": {
        const m = val.toUpperCase();
        p = (e) => e.access?.method === m;
        break;
      }
      case "path": {
        const exact = val.startsWith("=") ? val.slice(1) : null;
        const re = !exact && val.includes("*") ? glob(val) : null;
        p = (e) => {
          const path = e.access?.path;
          if (!path) return false;
          if (exact !== null) return path.split("?")[0] === exact;
          return re ? re.test(path) : path.startsWith(val) || path.split("?")[0] === val;
        };
        break;
      }
      case "ip": {
        const re = glob(val);
        p = (e) => !!e.access && (re.test(e.access.clientIp) || re.test(e.access.upstreamIp));
        break;
      }
      case "service": {
        const re = glob(val);
        p = (e) => re.test(e.service);
        break;
      }
      case "type":
        p = (e) => e.type === val.toLowerCase();
        break;
      default: {
        // Not a known key (e.g. "http://x" or "Error:"): treat the whole thing as text.
        const needle = body.replace(/^"|"$/g, "").toLowerCase();
        if (!needle) continue;
        if (!neg) text.push(needle);
        p = (e) => searchableText(e).toLowerCase().includes(needle);
      }
    }
    if (!p) {
      invalid.push(tok);
      continue;
    }
    const f = p;
    preds.push(neg ? (e) => !f(e) : f);
  }
  return {
    test: (e) => preds.every((p) => p(e)),
    text,
    invalid,
    empty: preds.length === 0,
  };
}
