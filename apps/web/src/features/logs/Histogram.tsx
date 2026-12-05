import { useMemo } from "react";
import { formatDurationMs, median, type LogEntry } from "@panel/shared";
import { cn } from "../../lib/cn";
import { fmtMinute } from "./util";

export const WINDOW_MIN = 30;
const CLASSES = [
  { key: 2, label: "2xx success", color: "#22c55e" },
  { key: 3, label: "3xx cache / redirect", color: "#60a5fa" },
  { key: 4, label: "4xx client error", color: "#f59e0b" },
  { key: 5, label: "5xx server error", color: "#ef4444" },
] as const;

interface Bucket {
  start: number;
  counts: Record<2 | 3 | 4 | 5, number>;
  total: number;
}

/** Requests per minute for the last 30 minutes, stacked by status class. Click a bar to filter by that minute. */
export function Histogram({
  entries,
  now,
  minute,
  onMinute,
  oldestLoaded,
}: {
  entries: readonly LogEntry[];
  now: number;
  minute: number | null;
  onMinute: (start: number | null) => void;
  /** Oldest loaded timestamp in scope (ms), to say when the buffer doesn't reach back 30 minutes. */
  oldestLoaded: number | null;
}) {
  const { buckets, total, med, max } = useMemo(() => {
    const end = Math.floor(now / 60_000) * 60_000 + 60_000;
    const start = end - WINDOW_MIN * 60_000;
    const buckets: Bucket[] = Array.from({ length: WINDOW_MIN }, (_, i) => ({
      start: start + i * 60_000,
      counts: { 2: 0, 3: 0, 4: 0, 5: 0 },
      total: 0,
    }));
    const durations: number[] = [];
    let total = 0;
    for (const e of entries) {
      if (!e.access || !e.ts) continue;
      const t = Date.parse(e.ts);
      if (t < start || t >= end) continue;
      const b = buckets[Math.floor((t - start) / 60_000)]!;
      const c = Math.min(5, Math.max(2, Math.floor(e.access.status / 100))) as 2 | 3 | 4 | 5;
      b.counts[c]++;
      b.total++;
      total++;
      if (e.access.durationMs !== null) durations.push(e.access.durationMs);
    }
    return { buckets, total, med: median(durations), max: Math.max(1, ...buckets.map((b) => b.total)) };
  }, [entries, now]);

  const windowStart = buckets[0]!.start;
  const partial = oldestLoaded !== null && oldestLoaded > windowStart + 60_000;

  return (
    <section
      aria-label="Requests over the last 30 minutes"
      className="rounded-[10px] border border-[#262626] bg-[#111] px-5 py-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h3 className="text-sm font-semibold text-[#fafafa]">
          Requests · last 30 min{" "}
          <span className="font-normal text-[#a3a3a3]">
            · {total.toLocaleString()} {total === 1 ? "request" : "requests"} · median{" "}
            {med === null ? "n/a" : formatDurationMs(med)}
          </span>
        </h3>
        <ul className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-[#a3a3a3]">
          {CLASSES.map((c) => (
            <li key={c.key} className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-[2px]" style={{ background: c.color }} />
              {c.label}
            </li>
          ))}
        </ul>
      </div>
      {total === 0 ? (
        <p className="mt-3 text-[13px] text-[#a3a3a3]">
          No HTTP requests in this window. Access-log lines (nginx/combined format) are counted here.
        </p>
      ) : (
        <>
          <div className="mt-3 flex h-[72px] items-end gap-[3px]">
            {buckets.map((b) => {
              const active = minute === b.start;
              const label = `${fmtMinute(b.start)}: ${b.total} requests${b.total ? ` (${CLASSES.map((c) => `${b.counts[c.key]} ${c.key}xx`).join(", ")})` : ""}`;
              return (
                <button
                  key={b.start}
                  type="button"
                  title={label}
                  aria-label={`${label}${active ? ", selected" : ""}. Click to show only this minute.`}
                  aria-pressed={active}
                  onClick={() => onMinute(active ? null : b.start)}
                  className={cn(
                    "flex h-full min-w-0 flex-1 cursor-pointer flex-col-reverse gap-px rounded-[2px] hover:bg-[#1f1f1f]",
                    minute !== null && !active && "opacity-35",
                    active && "bg-[#262626] outline outline-1 outline-[#a78bfa]",
                  )}
                >
                  {CLASSES.map((c) =>
                    b.counts[c.key] ? (
                      <span
                        key={c.key}
                        className="block w-full shrink-0 rounded-[2px]"
                        style={{ height: Math.max(2, (b.counts[c.key] / max) * 70), background: c.color }}
                      />
                    ) : null,
                  )}
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 flex justify-between font-mono text-[11px] text-[#8a8a8a]">
            {[0, 10, 20, 29].map((i) => (
              <span key={i}>{fmtMinute(buckets[i]!.start)}</span>
            ))}
          </div>
        </>
      )}
      {partial && (
        <p className="mt-2 text-xs text-[#a3a3a3]">
          Loaded lines start at {fmtMinute(oldestLoaded!)}, so earlier minutes look empty. Raise Tail or use
          “Older entries” to fill them in.
        </p>
      )}
    </section>
  );
}
