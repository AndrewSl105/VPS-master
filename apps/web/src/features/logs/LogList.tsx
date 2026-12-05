import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Link } from "react-router";
import {
  formatDurationMs,
  formatSize,
  shortenIds,
  shortUserAgent,
  splitPath,
  type DeploymentDto,
  type DisplayRow,
  type LogEntry,
} from "@panel/shared";
import { ChevronIcon, DeployIcon, EntryIcon, PlayIcon, StopIcon } from "./icons";
import { fmtTime, serviceColor } from "./util";

export type ListItem =
  | { kind: "row"; key: number; row: DisplayRow }
  | { kind: "deploy"; key: string; deployment: DeploymentDto; ts: string };

export const rowKey = (r: DisplayRow) => r.memberIds?.[0] ?? r.entry.id;

// Fixed heights so the virtualizer never has to measure: rows are single-line (ellipsis) by design.
const ROW_H = 44;
const NOTE_H = 18;
const STACK_LINE_H = 18;
const STACK_PAD = 24; // wrapper pt-1.5 + pb-2, box border + py-1
const STACK_TOGGLE_H = 28; // mt-1 + h-6
const STACK_PREVIEW = 3;
const DEPLOY_H = 48;
const HEADER_H = 37;
const OVERSCAN = 8;

function stackShown(e: LogEntry, expanded: boolean) {
  const n = e.stack?.length ?? 0;
  return expanded ? n : Math.min(STACK_PREVIEW, n);
}

function itemHeight(it: ListItem, expanded: ReadonlySet<number>): number {
  if (it.kind === "deploy") return DEPLOY_H;
  const { row } = it;
  let h = ROW_H + (row.note ? NOTE_H : 0);
  const n = row.entry.stack?.length ?? 0;
  if (n)
    h +=
      STACK_PAD +
      stackShown(row.entry, expanded.has(it.key)) * STACK_LINE_H +
      (n > STACK_PREVIEW ? STACK_TOGGLE_H : 0);
  return h;
}

// ───────────── Small pieces ─────────────

const BADGE: Record<string, [string, string]> = {
  "2": ["#052e16", "#4ade80"],
  "3": ["#172554", "#93c5fd"],
  "4": ["#451a03", "#fbbf24"],
  "5": ["#450a0a", "#fca5a5"],
  "1": ["#262626", "#d4d4d4"],
  info: ["#262626", "#d4d4d4"],
  debug: ["#1a1a1a", "#a3a3a3"],
  trace: ["#1a1a1a", "#a3a3a3"],
  warn: ["#451a03", "#fbbf24"],
  error: ["#450a0a", "#fca5a5"],
  fatal: ["#450a0a", "#fca5a5"],
  event: ["#1a1a1a", "#a3a3a3"],
};

export function Badge({ k, children }: { k: string; children: ReactNode }) {
  const [bg, fg] = BADGE[k] ?? BADGE.info!;
  return (
    <span
      className="inline-block w-14 shrink-0 rounded-[4px] py-[3px] text-center font-mono text-xs font-semibold"
      style={{ background: bg, color: fg }}
    >
      {children}
    </span>
  );
}

export function entryBadge(e: LogEntry): { k: string; text: string } | null {
  if (e.access) return { k: String(Math.floor(e.access.status / 100)), text: String(e.access.status) };
  if (e.type === "event") return { k: "event", text: "EVENT" };
  if (e.level)
    return {
      k: e.level,
      text: e.level === "warn" ? "WARN" : e.level === "fatal" ? "FATAL" : e.level.toUpperCase(),
    };
  return null;
}

export const METHOD_COLOR: Record<string, string> = {
  GET: "#60a5fa",
  POST: "#c084fc",
  PUT: "#fb923c",
  PATCH: "#fb923c",
  DELETE: "#f87171",
  HEAD: "#93c5fd",
  OPTIONS: "#a3a3a3",
};

const NOTE_COLOR = { error: "#f87171", size: "#a3a3a3", repeat: "#c4b5fd" } as const;

function rowBg(e: LogEntry): string {
  if ((e.access && e.access.status >= 500) || (!e.access && (e.level === "error" || e.level === "fatal")))
    return "#1f0a0a";
  if (!e.access && e.level === "warn") return "#1c1405";
  return "#0a0a0a";
}

export function Highlight({ text, terms }: { text: string; terms: readonly string[] }) {
  if (!terms.length || !text) return <>{text}</>;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "ig");
  const parts = text.split(re);
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p))}</>;
}

function PathCell({ path, terms }: { path: string; terms: readonly string[] }) {
  const { head, tail } = splitPath(path);
  return (
    <span className="block truncate" title={path}>
      <span className="text-[#a3a3a3]">
        <Highlight text={head} terms={terms} />
      </span>
      <b className="font-semibold text-[#fafafa]">
        <Highlight text={tail} terms={terms} />
      </b>
    </span>
  );
}

function Note({ row }: { row: DisplayRow }) {
  if (!row.note) return null;
  return (
    <span
      className="block truncate font-sans text-xs leading-[16px]"
      style={{ color: NOTE_COLOR[row.note.kind] }}
      title={row.note.text}
    >
      {row.note.text}
    </span>
  );
}

// ───────────── Rows ─────────────

const TABLE_COLS = "grid grid-cols-[76px_60px_60px_minmax(0,1fr)_72px_72px_150px] gap-3 px-4";
export const TABLE_MIN_W = "min-w-[820px]";

function TableRowContent({ row, terms }: { row: DisplayRow; terms: readonly string[] }) {
  const e = row.entry;
  const a = e.access;
  const badge = entryBadge(e);
  const slow = (a?.durationMs ?? 0) >= 1000;
  return (
    <>
      <span className="text-[#8a8a8a] tnum">{e.ts ? fmtTime(e.ts) : "—"}</span>
      <span>{badge && <Badge k={badge.k}>{badge.text}</Badge>}</span>
      {a ? (
        <>
          <span
            className="text-xs font-semibold"
            style={{ color: (a.method && METHOD_COLOR[a.method]) ?? "#e5e5e5" }}
          >
            {a.method ?? "—"}
          </span>
          <span className="min-w-0">
            {a.path ? (
              <PathCell path={a.path} terms={terms} />
            ) : (
              <span className="block truncate text-[#d4d4d4]">{e.raw}</span>
            )}
            <Note row={row} />
          </span>
          <span className="text-right text-[#a3a3a3] tnum">{formatSize(a.bytes)}</span>
          <span
            className={
              slow ? "text-right font-semibold text-[#f87171] tnum" : "text-right text-[#a3a3a3] tnum"
            }
          >
            {formatDurationMs(a.durationMs)}
          </span>
          <span
            className="truncate font-sans text-[13px] text-[#a3a3a3]"
            title={`${a.clientIp} · ${a.userAgent ?? ""}`}
          >
            {shortUserAgent(a.userAgent)}
          </span>
        </>
      ) : (
        <>
          <span className="flex items-center">
            {e.type === "event" &&
              (e.event?.action === "start" ? (
                <PlayIcon color="#4ade80" size={14} />
              ) : (
                <StopIcon color="#8a8a8a" size={14} />
              ))}
          </span>
          <span className="col-span-4 min-w-0">
            <span
              className={`block truncate font-sans text-sm ${e.type === "event" ? "text-[#a3a3a3]" : e.type === "raw" ? "font-mono text-[13px] text-[#d4d4d4]" : "text-[#e5e5e5]"}`}
              title={e.message}
            >
              <Highlight text={e.message} terms={terms} />
              {e.fields && <FieldPills fields={e.fields} />}
            </span>
            <Note row={row} />
          </span>
        </>
      )}
    </>
  );
}

function FieldPills({ fields }: { fields: Record<string, string> }) {
  return (
    <>
      {Object.entries(fields)
        .slice(0, 6)
        .map(([k, v]) => (
          <span
            key={k}
            className="ml-1.5 rounded-[4px] bg-[#1c1c1c] px-2 py-0.5 font-mono text-xs text-[#e5e5e5]"
          >
            <span className="text-[#8a8a8a]">{k}</span> {v.length > 40 ? `${v.slice(0, 39)}…` : v}
          </span>
        ))}
    </>
  );
}

const STREAM_COLS = "grid grid-cols-[76px_128px_18px_minmax(0,1fr)] gap-3 px-4";

function StreamRowContent({ row, terms }: { row: DisplayRow; terms: readonly string[] }) {
  const e = row.entry;
  const a = e.access;
  const c = serviceColor(e.service);
  const badge = entryBadge(e);
  return (
    <>
      <span className="text-[#8a8a8a] tnum">{e.ts ? fmtTime(e.ts) : "—"}</span>
      <span
        className="justify-self-start truncate rounded-[4px] px-2 py-0.5 text-[13px] font-semibold"
        style={{ background: c.bg, color: c.fg, maxWidth: "100%" }}
        title={e.service}
      >
        {e.service}
      </span>
      <EntryIcon e={e} />
      <span className="min-w-0">
        <span className="block truncate">
          {a ? (
            <>
              <b
                className="text-xs font-semibold"
                style={{ color: (a.method && METHOD_COLOR[a.method]) ?? "#e5e5e5" }}
              >
                {a.method ?? "?"}
              </b>{" "}
              <span className="text-[#e5e5e5]">
                <Highlight text={a.path ? shortenIds(a.path) : e.raw} terms={terms} />
              </span>{" "}
              {badge && (
                <span
                  className="rounded-[4px] px-1.5 py-px text-xs"
                  style={{ background: BADGE[badge.k]![0], color: BADGE[badge.k]![1] }}
                >
                  {badge.text}
                </span>
              )}{" "}
              <span className="text-[#8a8a8a]">
                {formatSize(a.bytes)}
                {a.durationMs !== null && ` · ${formatDurationMs(a.durationMs)}`}
              </span>
            </>
          ) : (
            <span
              className={
                e.type === "event"
                  ? "font-sans text-sm text-[#a3a3a3]"
                  : e.level === "error" || e.level === "fatal"
                    ? "font-sans text-sm font-semibold text-[#fecaca]"
                    : e.level === "warn"
                      ? "font-sans text-sm text-[#fcd34d]"
                      : e.type === "raw"
                        ? "text-[#d4d4d4]"
                        : "font-sans text-sm text-[#e5e5e5]"
              }
              title={e.message}
            >
              <Highlight text={e.message} terms={terms} />
            </span>
          )}
          {e.fields && <FieldPills fields={e.fields} />}
        </span>
        <Note row={row} />
      </span>
    </>
  );
}

const Row = memo(function Row({
  item,
  mode,
  selected,
  expanded,
  terms,
  onSelect,
  onToggle,
  style,
}: {
  item: Extract<ListItem, { kind: "row" }>;
  mode: "table" | "stream";
  selected: boolean;
  expanded: boolean;
  terms: readonly string[];
  onSelect: (key: number) => void;
  onToggle: (key: number) => void;
  style: CSSProperties;
}) {
  const { row } = item;
  const e = row.entry;
  const stack = e.stack ?? [];
  const shown = stackShown(e, expanded);
  return (
    <div style={style} className="absolute inset-x-0 overflow-hidden">
      <button
        type="button"
        data-row-key={item.key}
        aria-current={selected}
        onClick={() => onSelect(item.key)}
        className={`lv-row ${mode === "table" ? TABLE_COLS : STREAM_COLS} w-full cursor-pointer items-center border-b border-[#1c1c1c] text-left font-mono text-[13px]`}
        style={{ "--row-bg": rowBg(e), height: ROW_H + (row.note ? NOTE_H : 0) } as CSSProperties}
      >
        {mode === "table" ? (
          <TableRowContent row={row} terms={terms} />
        ) : (
          <StreamRowContent row={row} terms={terms} />
        )}
      </button>
      {stack.length > 0 && (
        <div className="border-b border-[#1c1c1c] px-4 pt-1.5 pb-2" style={{ background: rowBg(e) }}>
          <div
            className="rounded-[6px] border border-[#3b1212] bg-[#140606] px-3 py-1 font-mono text-xs text-[#d4d4d4]"
            style={{ marginLeft: mode === "table" ? 88 : 236 }}
          >
            {stack.slice(0, shown).map((l, i) => (
              <div
                key={i}
                className="truncate whitespace-pre"
                style={{ height: STACK_LINE_H, lineHeight: `${STACK_LINE_H}px` }}
                title={l}
              >
                {l || " "}
              </div>
            ))}
          </div>
          {stack.length > STACK_PREVIEW && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggle(item.key)}
              className="mt-1 inline-flex h-6 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-sans text-xs text-[#c4b5fd] hover:bg-[#1f1f1f]"
              style={{ marginLeft: mode === "table" ? 88 : 236 }}
            >
              <span style={{ transform: expanded ? "rotate(90deg)" : undefined }} className="inline-flex">
                <ChevronIcon color="currentColor" size={12} />
              </span>
              {expanded ? "Show less" : `${stack.length - STACK_PREVIEW} more lines`}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

function DeployRow({
  item,
  slug,
  style,
}: {
  item: Extract<ListItem, { kind: "deploy" }>;
  slug: string;
  style: CSSProperties;
}) {
  const d = item.deployment;
  const failed = d.status === "failed";
  return (
    <div
      style={{ ...style, height: DEPLOY_H }}
      className="absolute inset-x-0 flex items-center gap-3 border-b border-[#3b2a66] bg-[#1e1533] px-4 font-sans text-sm text-[#ddd6fe]"
    >
      <DeployIcon color="#c4b5fd" />
      <b className="shrink-0">
        {d.mode === "rollback" ? "Rollback" : "Deploy"} #{d.id.slice(0, 6)} {failed ? "failed" : "finished"} ·{" "}
        {fmtTime(item.ts)}
      </b>
      <span className="min-w-0 truncate font-mono text-[13px]">
        {d.commitSha?.slice(0, 7)} {d.commitMessage && `“${d.commitMessage}”`}
      </span>
      <Link
        to={`/projects/${slug}/deploys/${d.id}`}
        className="ml-auto shrink-0 text-[#c4b5fd] hover:text-[#ede9fe]"
      >
        What changed
      </Link>
    </div>
  );
}

// ───────────── Virtual list ─────────────

/**
 * Virtualized log list: only rows in view (plus a small overscan) are rendered. Heights are computed,
 * not measured, so 10k+ rows stay smooth. Follows the bottom while `follow` is on; scrolling up turns
 * it off (and scrolling back to the bottom turns it on again).
 */
export function LogList({
  items,
  mode,
  slug,
  selectedKey,
  onSelect,
  terms,
  follow,
  onFollowChange,
  newCount,
  empty,
}: {
  items: ListItem[];
  mode: "table" | "stream";
  slug: string;
  selectedKey: number | null;
  onSelect: (key: number) => void;
  terms: readonly string[];
  follow: boolean;
  onFollowChange: (f: boolean) => void;
  newCount: number;
  empty: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const programmatic = useRef(false);
  const focusKey = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const header = mode === "table" ? HEADER_H : 0;

  const offsets = useMemo(() => {
    const o = new Float64Array(items.length + 1);
    for (let i = 0; i < items.length; i++) o[i + 1] = o[i]! + itemHeight(items[i]!, expanded);
    return o;
  }, [items, expanded]);
  const total = offsets[items.length]!;

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (follow && el && el.scrollTop !== el.scrollHeight - el.clientHeight) {
      programmatic.current = true;
      el.scrollTop = el.scrollHeight;
      setScrollTop(el.scrollTop);
    }
  }, [follow, total]);

  useEffect(() => {
    if (focusKey.current === null) return;
    box.current
      ?.querySelector<HTMLButtonElement>(`[data-row-key="${focusKey.current}"]`)
      ?.focus({ preventScroll: true });
    focusKey.current = null;
  });

  const onScroll = () => {
    const el = box.current!;
    setScrollTop(el.scrollTop);
    if (programmatic.current) {
      programmatic.current = false;
      return;
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (follow && !atBottom) onFollowChange(false);
    else if (!follow && atBottom) onFollowChange(true);
  };

  // Binary search for the first item whose bottom is below the viewport top.
  const top = Math.max(0, scrollTop - header);
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1]! <= top) lo = mid + 1;
    else hi = mid;
  }
  const start = Math.max(0, lo - OVERSCAN);
  let end = lo;
  while (end < items.length && offsets[end]! < top + viewH) end++;
  end = Math.min(items.length, end + OVERSCAN);

  const toggle = (key: number) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp" && ev.key !== "Home" && ev.key !== "End") return;
    const rowIdx: number[] = [];
    items.forEach((it, i) => it.kind === "row" && rowIdx.push(i));
    if (!rowIdx.length) return;
    ev.preventDefault();
    const cur = rowIdx.findIndex((i) => items[i]!.key === selectedKey);
    const next =
      ev.key === "Home"
        ? 0
        : ev.key === "End"
          ? rowIdx.length - 1
          : cur < 0
            ? rowIdx.length - 1
            : Math.max(0, Math.min(rowIdx.length - 1, cur + (ev.key === "ArrowDown" ? 1 : -1)));
    const idx = rowIdx[next]!;
    const it = items[idx] as Extract<ListItem, { kind: "row" }>;
    const el = box.current!;
    const y = offsets[idx]! + header;
    const h = offsets[idx + 1]! - offsets[idx]!;
    if (y < el.scrollTop + header) el.scrollTop = y - header;
    else if (y + h > el.scrollTop + el.clientHeight) el.scrollTop = y + h - el.clientHeight;
    focusKey.current = it.key;
    onSelect(it.key);
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={box}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        role="log"
        aria-label="Log entries"
        aria-live="off"
        className="lv-scroll h-full overflow-auto"
      >
        <div className={mode === "table" ? TABLE_MIN_W : "min-w-[640px]"}>
          {mode === "table" && (
            <div
              className={`${TABLE_COLS} sticky top-0 z-10 items-center border-b border-[#262626] bg-[#111] text-xs tracking-[0.04em] text-[#a3a3a3] uppercase`}
              style={{ height: HEADER_H }}
              role="presentation"
            >
              <span>Time</span>
              <span>Status</span>
              <span>Method</span>
              <span>Path / event</span>
              <span className="text-right">Size</span>
              <span className="text-right">Duration</span>
              <span>Client</span>
            </div>
          )}
          {items.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-[#a3a3a3]">{empty}</div>
          ) : (
            <div className="relative" style={{ height: total }}>
              {items.slice(start, end).map((it, i) => {
                const idx = start + i;
                const style: CSSProperties = {
                  top: offsets[idx]!,
                  height: offsets[idx + 1]! - offsets[idx]!,
                };
                return it.kind === "deploy" ? (
                  <DeployRow key={it.key} item={it} slug={slug} style={style} />
                ) : (
                  <Row
                    key={it.key}
                    item={it}
                    mode={mode}
                    selected={it.key === selectedKey}
                    expanded={expanded.has(it.key)}
                    terms={terms}
                    onSelect={onSelect}
                    onToggle={toggle}
                    style={style}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
      {!follow && newCount > 0 && (
        <button
          type="button"
          onClick={() => onFollowChange(true)}
          className="absolute bottom-4 left-1/2 inline-flex h-9 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full bg-[#fafafa] px-4 text-[13px] font-medium text-[#0a0a0a] shadow-[0_4px_16px_rgb(0_0_0/0.5)] hover:bg-white"
        >
          {newCount} new {newCount === 1 ? "entry" : "entries"} ↓
        </button>
      )}
    </div>
  );
}
