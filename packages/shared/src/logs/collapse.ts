import { formatSize, median } from "./display";
import type { LogEntry } from "./types";

export interface RowNote {
  kind: "error" | "size" | "repeat";
  text: string;
}

/** One row in the viewer: a single entry, or a run of identical requests collapsed into one. */
export interface DisplayRow {
  /** The newest entry of the run (or the only one). */
  entry: LogEntry;
  count: number;
  /** Ids of all entries in the run, oldest first (only when count > 1). */
  memberIds?: number[];
  firstTs: string | null;
  /** Median gap between the repeats, ms. */
  intervalMs: number | null;
  /** Repeats at a steady rhythm: a page or client polling the endpoint. */
  polling: boolean;
  note?: RowNote;
}

const repeatKey = (e: LogEntry) =>
  e.access ? `${e.access.method} ${e.access.path} ${e.access.status} ${e.access.clientIp}` : null;

/** Steady rhythm: at least 3 requests, gaps ≤ 2 min, and most gaps within ±50% of the median. */
export function isPolling(times: number[]): { polling: boolean; intervalMs: number | null } {
  if (times.length < 2) return { polling: false, intervalMs: null };
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i]! - times[i - 1]!);
  const m = median(gaps);
  if (m === null) return { polling: false, intervalMs: null };
  if (times.length < 3 || m <= 0 || m > 120_000) return { polling: false, intervalMs: m };
  const steady = gaps.filter((g) => Math.abs(g - m) <= Math.max(m * 0.5, 1000)).length / gaps.length;
  return { polling: steady >= 0.8, intervalMs: m };
}

function every(ms: number): string {
  if (ms < 1500) return `~${Math.max(0.1, Math.round(ms / 100) / 10)}s`;
  if (ms < 90_000) return `~${Math.round(ms / 1000)}s`;
  return `~${Math.round(ms / 60_000)} min`;
}

/** "×11 identical requests every ~2s (13:10:32 → 13:10:53) — looks like page polling". */
export function repeatSummary(
  row: Pick<DisplayRow, "count" | "intervalMs" | "polling" | "firstTs" | "entry">,
  fmtTime: (iso: string) => string,
): string {
  let s = `×${row.count} identical requests`;
  if (row.intervalMs !== null && row.polling) s += ` every ${every(row.intervalMs)}`;
  if (row.firstTs && row.entry.ts) s += ` (${fmtTime(row.firstTs)} → ${fmtTime(row.entry.ts)})`;
  if (row.polling) s += " — looks like page polling";
  return s;
}

export interface BuildRowsOptions {
  collapse: boolean;
  fmtTime: (iso: string) => string;
  /** For 5xx requests: the error a nearby log line reported (shown under the path). */
  errorFor?: (e: LogEntry) => string | null;
}

/**
 * Turns filtered entries (oldest first) into display rows: collapses consecutive identical requests
 * (same method + path + status + client) and adds the one-line notes (error, size change, repeats).
 */
export function buildRows(entries: readonly LogEntry[], opts: BuildRowsOptions): DisplayRow[] {
  const rows: DisplayRow[] = [];
  const lastSize = new Map<string, number>();
  let run: LogEntry[] = [];
  let runKey: string | null = null;

  const sizeNote = (e: LogEntry): RowNote | undefined => {
    const a = e.access;
    if (!a || a.status !== 200 || a.bytes === null || !a.path) return undefined;
    const k = `${a.method} ${a.path}`;
    const prev = lastSize.get(k);
    lastSize.set(k, a.bytes);
    if (prev === undefined || prev === a.bytes) return undefined;
    const from = formatSize(prev);
    const to = formatSize(a.bytes);
    if (from === to) return undefined;
    const unit = (s: string) => s.split(" ")[1];
    const shortFrom = unit(from) === unit(to) ? from.split(" ")[0] : from;
    return { kind: "size", text: `Response size changed: ${shortFrom} → ${to}` };
  };

  const noteFor = (e: LogEntry, size: RowNote | undefined): RowNote | undefined => {
    if (e.access && e.access.status >= 500 && opts.errorFor) {
      const err = opts.errorFor(e);
      if (err) return { kind: "error", text: err };
    }
    return size;
  };

  const closeRun = () => {
    if (!run.length) return;
    if (run.length === 1) {
      const e = run[0]!;
      rows.push({
        entry: e,
        count: 1,
        firstTs: e.ts,
        intervalMs: null,
        polling: false,
        note: noteFor(e, sizeNote(e)),
      });
    } else {
      let size: RowNote | undefined;
      for (const e of run) size = sizeNote(e) ?? size;
      const last = run[run.length - 1]!;
      const times = run.map((e) => (e.ts ? Date.parse(e.ts) : NaN)).filter((t) => !Number.isNaN(t));
      const { polling, intervalMs } = isPolling(times);
      const row: DisplayRow = {
        entry: last,
        count: run.length,
        memberIds: run.map((e) => e.id),
        firstTs: run[0]!.ts,
        intervalMs,
        polling,
      };
      const err = noteFor(last, undefined);
      row.note = err ?? { kind: "repeat", text: repeatSummary(row, opts.fmtTime) };
      rows.push(row);
    }
    run = [];
    runKey = null;
  };

  for (const e of entries) {
    const key = opts.collapse ? repeatKey(e) : null;
    if (key !== null && key === runKey) {
      run.push(e);
      continue;
    }
    closeRun();
    run = [e];
    runKey = key;
  }
  closeRun();
  return rows;
}
