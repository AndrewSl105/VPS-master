import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { buildRows, parseQuery, type ContainerDto, type DisplayRow, type LogEntry } from "@panel/shared";
import { useContainers, useDeployments, useProjectDomains } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { KpiGrid, KpiTile } from "../../ui/KpiTile";
import { downloadText } from "../projects/DeployLogView";
import { useProjectContext } from "../projects/ProjectLayout";
import { DetailsPanel } from "./DetailsPanel";
import { Histogram, WINDOW_MIN } from "./Histogram";
import { LogList, rowKey, type ListItem } from "./LogList";
import { PreviousLogs } from "./PreviousLogs";
import { useProjectLogs, type StreamState } from "./useProjectLogs";
import {
  classOf,
  entryToLogLine,
  fmtTime,
  isError,
  isInitName,
  isWarning,
  makeErrorLookup,
  timezoneLabel,
  type ClassFilter,
} from "./util";
import "./logs.css";

const TAILS = [100, 500, 2000, 5000];
type QuickFilter = "all" | "problems" | "no-ok-http";

interface ServiceInfo {
  name: string;
  containers: ContainerDto[];
  running: boolean;
  init: boolean;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function useNow(everyMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function ProjectLogsTab() {
  const { project } = useProjectContext();
  const { data: containers, isPending } = useContainers(project.slug);
  const [params, setParams] = useSearchParams();
  const [tail, setTail] = useState(500);
  const logs = useProjectLogs(project.slug, tail);
  const now = useNow(15_000);

  const services = useMemo(() => {
    const m = new Map<string, ServiceInfo>();
    for (const c of containers ?? []) {
      const name = c.service ?? c.name;
      const s = m.get(name) ?? { name, containers: [], running: false, init: false };
      s.containers.push(c);
      s.running ||= c.state === "running";
      m.set(name, s);
    }
    for (const s of m.values())
      s.init =
        !s.running &&
        (isInitName(s.name) ||
          s.containers.every((c) => /^Exited \(0\)/.test(c.status) && isInitName(c.name)));
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [containers]);

  const param = params.get("service");
  const fallback = services.find((s) => s.running && !s.init)?.name ?? services[0]?.name ?? null;
  const service: string | null =
    param === "all" ? null : param && services.some((s) => s.name === param) ? param : fallback;
  const pick = (name: string | null) =>
    setParams(
      (p) => {
        p.set("service", name ?? "all");
        return p;
      },
      { replace: true },
    );

  // Error / warning counts per service over the histogram window, for chips and summary cards.
  const windowStart = now - WINDOW_MIN * 60_000;
  const health = useMemo(() => {
    const m = new Map<string, { errors: number; warnings: number }>();
    for (const e of logs.entries) {
      if (!e.ts || Date.parse(e.ts) < windowStart) continue;
      const err = isError(e);
      const warn = isWarning(e);
      if (!err && !warn) continue;
      const h = m.get(e.service) ?? { errors: 0, warnings: 0 };
      if (err) h.errors++;
      else h.warnings++;
      m.set(e.service, h);
    }
    return m;
  }, [logs.entries, windowStart]);

  if (isPending) return <Skeleton className="h-96" />;
  if (!containers?.length)
    return <EmptyState title="No containers yet. Logs appear once the project is deployed." />;

  return (
    <div className="space-y-5">
      <ServiceChips services={services} selected={service} onPick={pick} health={health} />
      {service === null && (
        <SummaryCards entries={logs.entries} health={health} services={services} windowStart={windowStart} />
      )}
      <LogViewer
        key={service ?? "__all"}
        logs={logs}
        service={service}
        tail={tail}
        setTail={setTail}
        now={now}
      />
      <PreviousLogs projectId={project.id} service={service} />
    </div>
  );
}

// ───────────── Service chips (light) ─────────────

function ServiceChips({
  services,
  selected,
  onPick,
  health,
}: {
  services: ServiceInfo[];
  selected: string | null;
  onPick: (s: string | null) => void;
  health: Map<string, { errors: number; warnings: number }>;
}) {
  const [showInit, setShowInit] = useState(false);
  const init = services.filter((s) => s.init);
  const visible = services.filter((s) => !s.init || showInit || s.name === selected);
  const chip = (active: boolean) =>
    cn(
      "inline-flex h-9 cursor-pointer items-center gap-2 border-[1.5px] px-3 text-[13px] font-medium",
      active ? "border-line bg-fg text-bg" : "border-line-soft hover:border-line",
    );

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Service">
      <button
        type="button"
        aria-pressed={selected === null}
        onClick={() => onPick(null)}
        className={chip(selected === null)}
      >
        <Icon name="layers" size={14} /> All services
      </button>
      {visible.map((s) => {
        const h = health.get(s.name);
        const active = s.name === selected;
        const tone = !s.running ? "exited" : h?.errors ? "error" : h?.warnings ? "warn" : "ok";
        const dot = { exited: "#a3a3a3", error: "#dc2626", warn: "#d97706", ok: "#16a34a" }[tone];
        const label = !s.running
          ? "exited"
          : h?.errors
            ? plural(h.errors, "error")
            : h?.warnings
              ? plural(h.warnings, "warning")
              : "running";
        return (
          <button
            key={s.name}
            type="button"
            aria-pressed={active}
            aria-label={`${s.name}, ${label}`}
            onClick={() => onPick(s.name)}
            className={cn(
              chip(active),
              !active && tone === "error" && "border-[#fecaca] bg-failed-bg",
              !active && tone === "warn" && "border-[#fde68a] bg-building-bg",
              s.init && "border-dashed",
            )}
          >
            <span aria-hidden="true" className="size-2 rounded-full" style={{ background: dot }} />
            {s.name}
            {(h?.errors || h?.warnings) && s.running ? (
              <span
                className={cn(
                  "font-mono text-[11px]",
                  active ? "opacity-80" : tone === "error" ? "text-failed-fg" : "text-building-fg",
                )}
              >
                {h.errors ? plural(h.errors, "error") : plural(h.warnings, "warning")}
              </span>
            ) : null}
          </button>
        );
      })}
      {init.length > 0 && (
        <button
          type="button"
          aria-expanded={showInit}
          onClick={() => setShowInit((v) => !v)}
          className="inline-flex h-9 cursor-pointer items-center gap-1.5 border-[1.5px] border-dashed border-[#d4d4d4] px-3 text-[13px] text-muted hover:border-line hover:text-fg"
        >
          {showInit ? "Hide exited (init)" : `+${init.length} exited (init)`}
        </button>
      )}
    </div>
  );
}

// ───────────── Summary cards (all services, light) ─────────────

function SummaryCards({
  entries,
  health,
  services,
  windowStart,
}: {
  entries: LogEntry[];
  health: Map<string, { errors: number; warnings: number }>;
  services: ServiceInfo[];
  windowStart: number;
}) {
  const { project } = useProjectContext();
  const { data: deployments } = useDeployments(project.id);
  const sorted = [...health.entries()];
  const errors = sorted.reduce((n, [, h]) => n + h.errors, 0);
  const warnings = sorted.reduce((n, [, h]) => n + h.warnings, 0);
  const breakdown = (k: "errors" | "warnings") =>
    sorted
      .filter(([, h]) => h[k])
      .sort((a, b) => b[1][k] - a[1][k])
      .slice(0, 3)
      .map(([s, h]) => `${h[k]} in ${s}`)
      .join(", ");
  const last = deployments?.find((d) => d.finishedAt) ?? project.latestDeployment;
  const since = last?.finishedAt
    ? entries.filter((e) => e.ts && e.ts > last.finishedAt! && isError(e)).length
    : null;
  const all = services.flatMap((s) => s.containers);
  const running = all.filter((c) => c.state === "running").length;
  const initDone = services.filter((s) => s.init).length;

  return (
    <KpiGrid label="Log summary">
      <KpiTile
        label="Errors · 30 min"
        value={<span className={errors ? "text-failed-fg" : undefined}>{errors}</span>}
        caption={errors ? breakdown("errors") : "No errors"}
      />
      <KpiTile
        label="Warnings · 30 min"
        value={warnings}
        warn={warnings > 0}
        caption={warnings ? breakdown("warnings") : "No warnings"}
      />
      <KpiTile
        label="Last deploy"
        value={last ? `#${last.id.slice(0, 6)}` : "—"}
        caption={
          last?.finishedAt ? (
            <>
              {fmtTime(last.finishedAt)} · {last.status}
              {since !== null && (
                <span className={since ? "text-failed-fg" : undefined}>
                  {" "}
                  · +{plural(since, "error")} since
                </span>
              )}
            </>
          ) : (
            "No finished deploys"
          )
        }
      />
      <KpiTile
        label="Containers"
        value={running}
        unit={<span className="text-muted"> / {all.length} running</span>}
        caption={
          initDone
            ? `${plural(initDone, "init container")} exited`
            : `${new Date(windowStart).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} – now`
        }
      />
    </KpiGrid>
  );
}

// ───────────── Dark viewer ─────────────

function LiveButton({
  state,
  follow,
  onClick,
}: {
  state: StreamState;
  follow: boolean;
  onClick: () => void;
}) {
  const live = state === "live";
  const text =
    state === "connecting"
      ? "Connecting…"
      : state === "reconnecting"
        ? "Reconnecting…"
        : state === "error"
          ? "Disconnected"
          : follow
            ? "Live"
            : "Paused";
  const cls =
    state === "error"
      ? "bg-[#450a0a] text-[#fca5a5]"
      : !live
        ? "bg-[#1f1f1f] text-[#d4d4d4]"
        : follow
          ? "bg-[#052e16] text-[#4ade80]"
          : "bg-[#1f1f1f] text-[#e5e5e5] hover:bg-[#262626]";
  return (
    <button
      type="button"
      aria-pressed={follow}
      title={
        follow
          ? "Following new entries. Scroll up or click to pause."
          : "Paused. Click to follow new entries."
      }
      onClick={onClick}
      className={cn(
        "inline-flex h-11 cursor-pointer items-center gap-2 rounded-[8px] px-3.5 text-sm font-medium",
        cls,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("size-2 rounded-full", live && follow && "lv-pulse")}
        style={{
          background:
            state === "error"
              ? "#f87171"
              : live && follow
                ? "#4ade80"
                : state === "reconnecting"
                  ? "#fbbf24"
                  : "#8a8a8a",
        }}
      />
      {text}
    </button>
  );
}

function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { id: T; label: string; count: number }[];
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex max-w-full overflow-x-auto rounded-[8px] border border-[#333]"
    >
      {options.map((o, i) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn(
            "h-11 cursor-pointer px-3 text-[13px] whitespace-nowrap",
            i > 0 && "border-l border-[#333]",
            value === o.id
              ? "bg-[#fafafa] font-medium text-[#0a0a0a]"
              : "bg-[#111] text-[#e5e5e5] hover:bg-[#1c1c1c]",
          )}
        >
          {o.label} <span className="font-mono text-xs opacity-75 tnum">{o.count.toLocaleString()}</span>
        </button>
      ))}
    </div>
  );
}

const toolBtn =
  "inline-flex h-11 cursor-pointer items-center gap-2 rounded-[8px] border border-[#333] bg-[#111] px-3.5 text-sm text-[#e5e5e5] hover:border-[#525252]";

function LogViewer({
  logs,
  service,
  tail,
  setTail,
  now,
}: {
  logs: ReturnType<typeof useProjectLogs>;
  service: string | null;
  tail: number;
  setTail: (n: number) => void;
  now: number;
}) {
  const { project } = useProjectContext();
  const { data: deployments } = useDeployments(project.id);
  const { data: domains } = useProjectDomains(project.id);
  const allMode = service === null;
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 150);
  const [cls, setCls] = useState<ClassFilter>("all");
  const [quick, setQuick] = useState<QuickFilter>("all");
  const [collapse, setCollapse] = useState(true);
  const [follow, setFollowState] = useState(true);
  const [pausedAt, setPausedAt] = useState(0);
  const [minute, setMinute] = useState<number | null>(null);
  const [selectedKey, setSelectedKey] = useState<number | null>(null);

  const { entries } = logs;
  // A new connection (reconnect, Tail change) replays the backlog: start following again.
  const [gen, setGen] = useState(logs.generation);
  if (gen !== logs.generation) {
    setGen(logs.generation);
    setFollowState(true);
  }
  const setFollow = (f: boolean) => {
    if (!f) setPausedAt(entries.reduce((m, e) => Math.max(m, e.id), 0));
    setFollowState(f);
  };

  const scoped = useMemo(
    () => (service ? entries.filter((e) => e.service === service) : entries),
    [entries, service],
  );
  const q = useMemo(() => parseQuery(debounced), [debounced]);
  const base = useMemo(
    () =>
      scoped.filter((e) => {
        if (minute !== null) {
          if (!e.ts) return false;
          const t = Date.parse(e.ts);
          if (t < minute || t >= minute + 60_000) return false;
        }
        return q.empty || q.test(e);
      }),
    [scoped, q, minute],
  );
  const counts = useMemo(() => {
    const c = { all: base.length, "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, events: 0, problems: 0, noOk: 0 };
    for (const e of base) {
      const k = classOf(e);
      c[k]++;
      if (isError(e) || isWarning(e) || (e.access && e.access.status >= 400)) c.problems++;
      if (!(e.access && e.access.status < 400)) c.noOk++;
    }
    return c;
  }, [base]);
  const filtered = useMemo(
    () =>
      base.filter((e) => {
        if (allMode) {
          if (quick === "problems")
            return isError(e) || isWarning(e) || (!!e.access && e.access.status >= 400);
          if (quick === "no-ok-http") return !(e.access && e.access.status < 400);
          return true;
        }
        return cls === "all" || classOf(e) === cls;
      }),
    [base, allMode, quick, cls],
  );
  const errorFor = useMemo(() => makeErrorLookup(scoped), [scoped]);
  const rows = useMemo(
    () => buildRows(filtered, { collapse, fmtTime, errorFor }),
    [filtered, collapse, errorFor],
  );

  const items = useMemo<ListItem[]>(() => {
    const out: ListItem[] = rows.map((row) => ({ kind: "row", key: rowKey(row), row }));
    if (!allMode || !deployments?.length || !rows.length || minute !== null) return out;
    const first = rows[0]!.firstTs ?? rows[0]!.entry.ts;
    const marks = deployments
      .filter((d) => d.finishedAt && (!first || d.finishedAt >= first))
      .map((d) => ({ kind: "deploy" as const, key: `d-${d.id}`, deployment: d, ts: d.finishedAt! }))
      .sort((a, b) => a.ts.localeCompare(b.ts));
    if (!marks.length) return out;
    const merged: ListItem[] = [];
    let j = 0;
    for (const it of out) {
      const ts = it.kind === "row" ? (it.row.firstTs ?? it.row.entry.ts ?? "") : "";
      while (j < marks.length && marks[j]!.ts <= ts) merged.push(marks[j++]!);
      merged.push(it);
    }
    while (j < marks.length) merged.push(marks[j++]!);
    return merged;
  }, [rows, allMode, deployments, minute]);

  const selectedRow: DisplayRow | null = useMemo(() => {
    if (selectedKey === null) return null;
    const r = rows.find((x) => rowKey(x) === selectedKey);
    if (r) return r;
    const e = entries.find((x) => x.id === selectedKey);
    return e ? { entry: e, count: 1, firstTs: e.ts, intervalMs: null, polling: false } : null;
  }, [selectedKey, rows, entries]);

  const newCount = follow ? 0 : filtered.reduce((n, e) => n + (e.id > pausedAt ? 1 : 0), 0);
  const oldest = scoped.find((e) => e.ts)?.ts;
  const reachedCap = useMemo(() => {
    const n = new Map<string, number>();
    for (const e of scoped) if (e.type !== "event") n.set(e.service, (n.get(e.service) ?? 0) + 1);
    return [...n.values()].some((c) => c >= tail * 0.95);
  }, [scoped, tail]);
  const origin = useMemo(() => {
    const svc = selectedRow?.entry.service;
    const d = domains?.domains.find((x) => x.serviceName === svc) ?? domains?.domains[0];
    return d ? `https://${d.hostname}` : null;
  }, [domains, selectedRow]);

  const nextTail = TAILS.find((t) => t > tail);
  const download = () =>
    downloadText(scoped.map(entryToLogLine).join("\n"), `${project.slug}-${service ?? "all"}.log`);
  const terms = q.text;

  return (
    <section
      aria-label={allMode ? "All services log stream" : `Logs of ${service}`}
      className="lv flex flex-col gap-4 rounded-[12px] border border-black bg-[#0a0a0a] p-5 text-[#e5e5e5]"
    >
      <Histogram
        entries={scoped}
        now={now}
        minute={minute}
        onMinute={setMinute}
        oldestLoaded={oldest && reachedCap ? Date.parse(oldest) : null}
      />

      <div className="flex flex-wrap items-center gap-2.5">
        <label className="flex h-11 min-w-0 flex-[1_1_320px] items-center gap-2 rounded-[8px] border border-[#333] bg-[#111] px-3 focus-within:border-[#a78bfa]">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#a3a3a3"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-4-4" />
          </svg>
          <span className="sr-only">Search logs</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search or filter: status:>=400  path:/videos  ip:91.123.*  level:warn"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent font-mono text-sm text-[#fafafa] outline-none"
            style={{ outline: "none" }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="cursor-pointer rounded-[4px] p-1 text-[#a3a3a3] hover:bg-[#262626] hover:text-[#fafafa]"
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </label>
        {allMode ? (
          <Segmented
            label="Show"
            value={quick}
            onChange={setQuick}
            options={[
              { id: "all", label: "All", count: counts.all },
              { id: "problems", label: "Errors & warnings only", count: counts.problems },
              { id: "no-ok-http", label: "Hide HTTP 2xx–3xx", count: counts.noOk },
            ]}
          />
        ) : (
          <Segmented
            label="Status"
            value={cls}
            onChange={setCls}
            options={[
              { id: "all", label: "All", count: counts.all },
              { id: "2xx", label: "2xx", count: counts["2xx"] },
              { id: "3xx", label: "3xx", count: counts["3xx"] },
              { id: "4xx", label: "4xx", count: counts["4xx"] },
              { id: "5xx", label: "5xx", count: counts["5xx"] },
              { id: "events", label: "Events", count: counts.events },
            ]}
          />
        )}
        <button
          type="button"
          role="switch"
          aria-checked={collapse}
          onClick={() => setCollapse((v) => !v)}
          className={toolBtn}
        >
          <span
            aria-hidden="true"
            className={cn(
              "relative h-4 w-7 rounded-full transition-colors",
              collapse ? "bg-[#a78bfa]" : "bg-[#404040]",
            )}
          >
            <span
              className={cn(
                "absolute top-0.5 size-3 rounded-full bg-white transition-[left]",
                collapse ? "left-3.5" : "left-0.5",
              )}
            />
          </span>
          Collapse repeats
        </button>
        <LiveButton state={logs.state} follow={follow} onClick={() => setFollow(!follow)} />
        <label className={cn(toolBtn, "cursor-default")}>
          Tail
          <select
            value={tail}
            onChange={(e) => setTail(Number(e.target.value))}
            className="cursor-pointer bg-transparent font-mono text-[13px] text-[#fafafa] outline-none"
            aria-label="Lines to load per container"
          >
            {TAILS.map((n) => (
              <option key={n} value={n} className="bg-[#111]">
                {n}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={download} className={toolBtn}>
          <Icon name="download" size={14} /> Download
        </button>
      </div>

      {(minute !== null || q.invalid.length > 0) && (
        <div className="-mt-1 flex flex-wrap items-center gap-2 text-[13px]">
          {minute !== null && (
            <button
              type="button"
              onClick={() => setMinute(null)}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[#1e1533] px-3 text-[#ddd6fe] hover:bg-[#2a1f47]"
            >
              Only {fmtTime(new Date(minute).toISOString()).slice(0, 5)}–
              {fmtTime(new Date(minute + 60_000).toISOString()).slice(0, 5)}
              <Icon name="x" size={12} />
              <span className="sr-only">Clear minute filter</span>
            </button>
          )}
          {q.invalid.length > 0 && (
            <span className="text-[#fbbf24]">
              Not understood: {q.invalid.join(" ")} — try status:5xx, status:&gt;=400, path:/x, ip:1.2.*,
              method:POST, level:warn
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-start gap-4">
        <div className="flex h-[min(720px,75vh)] min-w-0 flex-[999_1_640px] flex-col overflow-hidden rounded-[10px] border border-[#262626]">
          <LogList
            items={items}
            mode={allMode ? "stream" : "table"}
            slug={project.slug}
            selectedKey={selectedKey}
            onSelect={setSelectedKey}
            terms={terms}
            follow={follow}
            onFollowChange={setFollow}
            newCount={newCount}
            empty={
              logs.state === "connecting" || !logs.loaded
                ? "Loading logs…"
                : scoped.length === 0
                  ? allMode
                    ? "No output from any container yet."
                    : `${service} hasn't written anything yet.`
                  : "Nothing matches these filters."
            }
          />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262626] bg-[#111] px-4 py-3 text-[13px] text-[#a3a3a3]">
            <span>
              Showing {filtered.length.toLocaleString()} of {scoped.length.toLocaleString()} entries
              {rows.length !== filtered.length && ` in ${rows.length.toLocaleString()} rows`} · times in your
              timezone ({timezoneLabel()})
            </span>
            <span className="inline-flex gap-4">
              <button
                type="button"
                onClick={download}
                className="cursor-pointer text-[#c4b5fd] underline-offset-2 hover:text-[#ede9fe] hover:underline"
              >
                Download .log
              </button>
              <button
                type="button"
                disabled={!nextTail}
                onClick={() => nextTail && setTail(nextTail)}
                title={
                  nextTail ? `Load the last ${nextTail} lines per container` : "Already loading the maximum"
                }
                className="cursor-pointer text-[#c4b5fd] underline-offset-2 hover:text-[#ede9fe] hover:underline disabled:cursor-not-allowed disabled:text-[#8a8a8a] disabled:no-underline"
              >
                Older entries
              </button>
            </span>
          </div>
        </div>
        <DetailsPanel
          row={selectedRow}
          viewerIp={logs.viewerIp}
          origin={origin}
          onOnlyPath={(p) => {
            setQuery(`path:=${p}`);
            setCls("all");
            setQuick("all");
          }}
        />
      </div>
    </section>
  );
}
