import { useState, type ReactNode } from "react";
import {
  explainEntry,
  formatDurationMs,
  formatSize,
  shortenIds,
  shortUserAgent,
  type DisplayRow,
  type ExplainTone,
} from "@panel/shared";
import { useToast } from "../../ui/Toast";
import { Badge, entryBadge, METHOD_COLOR } from "./LogList";
import { curlFor, fmtFull, fmtTime, fmtUtc } from "./util";

const TONE: Record<ExplainTone, [string, string]> = {
  ok: ["#052e16", "#86efac"],
  info: ["#172554", "#bfdbfe"],
  warn: ["#2a1a04", "#fcd34d"],
  bad: ["#2a0a0a", "#fca5a5"],
  neutral: ["#1f1f1f", "#d4d4d4"],
};

const actionClass =
  "inline-flex h-10 cursor-pointer items-center rounded-[8px] border border-[#333] bg-[#0a0a0a] px-3 text-[13px] text-[#e5e5e5] hover:border-[#525252] hover:bg-[#171717] disabled:cursor-not-allowed disabled:opacity-50";

/** Explains the selected row in plain language, with its fields and a few actions. */
export function DetailsPanel({
  row,
  viewerIp,
  origin,
  onOnlyPath,
}: {
  row: DisplayRow | null;
  viewerIp: string | null;
  /** Public origin of the service (from Domains), for "Copy as curl". */
  origin: string | null;
  onOnlyPath: (path: string) => void;
}) {
  const [rawFor, setRawFor] = useState<number | null>(null);
  const { toast } = useToast();

  if (!row) {
    return (
      <aside aria-label="Entry details" className={PANEL}>
        <p className="text-sm text-[#a3a3a3]">
          Select a row to see what it means, the full request and actions.
        </p>
      </aside>
    );
  }

  const e = row.entry;
  const a = e.access;
  const badge = entryBadge(e);
  const ex = explainEntry(e);
  const [bg, fg] = TONE[ex.tone];
  const showRaw = rawFor === e.id;
  const curl = curlFor(e, origin);

  const fields: [string, ReactNode][] = [];
  if (e.ts)
    fields.push([
      "Time",
      <>
        {fmtFull(e.ts)}
        <span className="block text-[#8a8a8a]">{fmtUtc(e.ts)}</span>
      </>,
    ]);
  if (row.count > 1 && row.firstTs) fields.push(["Repeats", `×${row.count} since ${fmtTime(row.firstTs)}`]);
  fields.push(["Service", e.service]);
  if (a) {
    if (a.path) fields.push(["Path", a.path]);
    fields.push(["Size", a.bytes === null ? "—" : `${formatSize(a.bytes)} (${a.bytes.toLocaleString()} B)`]);
    fields.push(["Duration", a.durationMs === null ? "not in log format" : formatDurationMs(a.durationMs)]);
    if (a.referer) fields.push(["Referer", a.referer]);
    fields.push([
      "Client IP",
      <>
        {a.clientIp}
        {viewerIp && a.clientIp === viewerIp && <span className="font-sans text-[#c4b5fd]"> · you</span>}
      </>,
    ]);
    if (a.userAgent)
      fields.push([
        "Browser",
        <span title={a.userAgent}>
          {shortUserAgent(a.userAgent)}
          <span className="block truncate text-[#8a8a8a]">{a.userAgent}</span>
        </span>,
      ]);
    fields.push(["Via", `${a.upstreamIp} → ${e.service} (${e.containerId})`]);
  } else {
    if (e.level) fields.push(["Level", e.level.toUpperCase()]);
    if (e.event?.exitCode !== undefined && e.event.exitCode !== null)
      fields.push(["Exit code", String(e.event.exitCode)]);
    fields.push(["Container", e.containerId]);
    fields.push(["Stream", e.stream === "err" ? "stderr" : e.stream === "out" ? "stdout" : "docker event"]);
    for (const [k, v] of Object.entries(e.fields ?? {})) fields.push([k, v]);
  }

  const title = a ? (
    <>
      <span style={{ color: (a.method && METHOD_COLOR[a.method]) ?? undefined }}>{a.method}</span>{" "}
      {a.path ? shortenIds(a.path.split("?")[0]!.split("/").filter(Boolean).pop() ?? "/") : "request"}
    </>
  ) : e.type === "event" ? (
    "Container event"
  ) : (
    "App event"
  );

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${what} copied`);
    } catch {
      toast("Could not copy to the clipboard", "error");
    }
  };

  return (
    <aside aria-label="Entry details" className={PANEL}>
      <div className="flex min-w-0 items-center gap-2.5">
        {badge && <Badge k={badge.k}>{badge.text}</Badge>}
        <h3 className="min-w-0 truncate text-base font-semibold text-[#fafafa]">{title}</h3>
      </div>
      <p className="rounded-[8px] px-3.5 py-3 text-sm leading-[1.45]" style={{ background: bg, color: fg }}>
        {ex.text}
      </p>
      {!a && e.message && <p className="text-sm break-words text-[#e5e5e5]">{e.message}</p>}
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
        {fields.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-[#a3a3a3]">{k}</dt>
            <dd className="font-mono break-all text-[#e5e5e5]">{v}</dd>
          </div>
        ))}
      </dl>
      {e.stack && e.stack.length > 0 && (
        <div>
          <div className="mb-1.5 text-xs text-[#a3a3a3]">Stack trace · {e.stack.length} lines</div>
          <pre className="max-h-64 overflow-auto rounded-[6px] border border-[#3b1212] bg-[#140606] p-3 font-mono text-xs leading-[1.6] whitespace-pre text-[#d4d4d4]">
            {e.stack.join("\n")}
          </pre>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {a?.path && (
          <button type="button" className={actionClass} onClick={() => onOnlyPath(a.path!.split("?")[0]!)}>
            Only this path
          </button>
        )}
        {curl && (
          <button type="button" className={actionClass} onClick={() => copy(curl, "curl command")}>
            Copy as curl
          </button>
        )}
        <button
          type="button"
          className={actionClass}
          aria-expanded={showRaw}
          onClick={() => setRawFor(showRaw ? null : e.id)}
        >
          {showRaw ? "Hide raw line" : "Raw line"}
        </button>
      </div>
      {showRaw && (
        <div className="relative">
          <pre className="max-h-72 overflow-auto rounded-[6px] border border-[#262626] bg-[#0a0a0a] p-3 font-mono text-xs leading-[1.6] break-all whitespace-pre-wrap text-[#d4d4d4]">
            {[e.raw, ...(e.stack ?? [])].join("\n")}
          </pre>
          <button
            type="button"
            className="absolute top-2 right-2 cursor-pointer rounded-[4px] bg-[#262626] px-2 py-1 text-xs text-[#e5e5e5] hover:bg-[#333]"
            onClick={() => copy([e.raw, ...(e.stack ?? [])].join("\n"), "Raw line")}
          >
            Copy
          </button>
        </div>
      )}
    </aside>
  );
}

const PANEL =
  "flex min-w-0 flex-[1_1_340px] flex-col gap-4 self-start rounded-[10px] border border-[#262626] bg-[#111] p-5 lg:sticky lg:top-4 lg:max-w-[420px]";
