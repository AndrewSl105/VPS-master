import { useEffect, useMemo, useRef, useState } from "react";
import { DEPLOY_STEPS, type DeployLogEvent, type DeployStep } from "@panel/shared";
import { cn } from "../../lib/cn";
import { Icon } from "../../ui/Icon";
import { formatDuration } from "./status";

const STEP_LABEL: Record<DeployStep, string> = {
  fetch: "Fetch & checkout",
  sync: "Copy to server",
  env: "Write .env",
  build: "Build images",
  tag: "Tag snapshot",
  up: "Start containers",
  healthcheck: "Health check",
};

type StepState = { state: "pending" | "running" | "ok" | "failed" | "skipped"; durationMs?: number; startedAt?: number };

export function stepStates(events: DeployLogEvent[], final: boolean): Record<DeployStep, StepState> {
  const out = Object.fromEntries(DEPLOY_STEPS.map((s) => [s, { state: "pending" }])) as Record<DeployStep, StepState>;
  for (const ev of events) {
    if (ev.type !== "step") continue;
    out[ev.step] = ev.phase === "start" ? { state: "running", startedAt: ev.t } : { state: ev.ok ? "ok" : "failed", durationMs: ev.durationMs };
  }
  if (final) for (const s of DEPLOY_STEPS) if (out[s].state === "pending" || out[s].state === "running") out[s] = { state: "skipped" };
  return out;
}

export function StepTimeline({ events, final }: { events: DeployLogEvent[]; final: boolean }) {
  const states = stepStates(events, final);
  // "sync" exists only for deploys to remote servers.
  const steps = DEPLOY_STEPS.filter((s) => s !== "sync" || events.some((e) => e.type === "step" && e.step === "sync"));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (final) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [final]);

  return (
    <ol className={cn("grid grid-cols-2 gap-px border-strong bg-line-soft sm:grid-cols-3", steps.length > 6 ? "lg:grid-cols-7" : "lg:grid-cols-6")}>
      {steps.map((s, i) => {
        const st = states[s];
        return (
          <li key={s} className="flex flex-col gap-1 bg-bg px-4 py-3">
            <span className="label-mono">
              {String(i + 1).padStart(2, "0")} · {s}
            </span>
            <span className="flex items-center gap-1.5 text-[13px] font-medium">
              <StepIcon state={st.state} />
              {STEP_LABEL[s]}
            </span>
            <span className="font-mono text-xs text-muted tnum">
              {st.state === "running" && st.startedAt
                ? formatDuration(now - st.startedAt)
                : st.durationMs !== undefined
                  ? formatDuration(st.durationMs)
                  : st.state === "skipped"
                    ? "skipped"
                    : "—"}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function StepIcon({ state }: { state: StepState["state"] }) {
  if (state === "ok") return <Icon name="check" size={14} className="text-live-fg" />;
  if (state === "failed") return <Icon name="x" size={14} className="text-failed-fg" />;
  if (state === "running") return <span className="inline-block size-3 animate-pulse bg-building-fg" aria-label="running" />;
  return <span className="inline-block size-3 border-[1.5px] border-line-soft" aria-hidden />;
}

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });

function eventsToText(events: DeployLogEvent[]): string {
  return events
    .map((ev) => {
      const ts = new Date(ev.t).toISOString();
      if (ev.type === "line") return `${ts} ${ev.stream === "err" ? "!" : ev.stream === "info" ? "»" : " "} ${ev.text}`;
      if (ev.type === "step") return `${ts} == ${ev.step} ${ev.phase === "start" ? "started" : `${ev.ok ? "ok" : "FAILED"} (${formatDuration(ev.durationMs)})`}`;
      return `${ts} == status: ${ev.status}`;
    })
    .join("\n");
}

export function downloadText(text: string, filename: string) {
  const blob = new Blob([text], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Dark log pane: step headers, per-line timestamps, follow mode, download. */
export function DeployLogView({ events, filename }: { events: DeployLogEvent[]; filename: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);

  useEffect(() => {
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [events, follow]);

  const rows = useMemo(() => events.filter((e) => e.type !== "status" || e.status !== "building"), [events]);

  return (
    <div className="border-strong">
      <div className="flex items-center justify-between gap-3 border-b-[1.5px] border-line bg-subtle px-4 py-2">
        <span className="label-mono">Log · {events.filter((e) => e.type === "line").length} lines</span>
        <div className="flex items-center gap-4 text-[13px]">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} className="accent-[var(--fg)]" />
            Follow
          </label>
          <button
            type="button"
            onClick={() => downloadText(eventsToText(events), filename)}
            className="flex cursor-pointer items-center gap-1 hover:text-accent"
          >
            <Icon name="download" size={14} /> Download
          </button>
        </div>
      </div>
      <div
        ref={ref}
        onWheel={(e) => e.deltaY < 0 && setFollow(false)}
        className="h-[min(560px,65vh)] overflow-auto bg-[#0A0A0A] py-3 font-mono text-[12.5px] leading-[1.6] text-[#E5E5E5]"
        role="log"
        aria-live="off"
        tabIndex={0}
      >
        {rows.length === 0 && <div className="px-4 text-[#A3A3A3]">Waiting for output…</div>}
        {rows.map((ev, i) => {
          if (ev.type === "step") {
            return ev.phase === "start" ? (
              <div key={i} className="mt-2 flex gap-3 border-t border-[#262626] px-4 pt-2 text-[#C4B5FD] first:mt-0 first:border-0 first:pt-0">
                <span className="w-[64px] shrink-0 text-[#8a8a8a]">{time(ev.t)}</span>
                <span>▸ {STEP_LABEL[ev.step]}</span>
              </div>
            ) : (
              <div key={i} className={cn("flex gap-3 px-4", ev.ok ? "text-[#86EFAC]" : "text-[#FCA5A5]")}>
                <span className="w-[64px] shrink-0 text-[#8a8a8a]">{time(ev.t)}</span>
                <span>
                  {ev.ok ? "✓" : "✗"} {STEP_LABEL[ev.step]} {ev.ok ? "done" : "failed"} in {formatDuration(ev.durationMs)}
                </span>
              </div>
            );
          }
          if (ev.type === "status") {
            return (
              <div key={i} className="flex gap-3 px-4 text-[#A3A3A3]">
                <span className="w-[64px] shrink-0 text-[#8a8a8a]">{time(ev.t)}</span>
                <span>status → {ev.status}</span>
              </div>
            );
          }
          return (
            <div
              key={i}
              className={cn("flex gap-3 px-4 hover:bg-[#171717]", ev.stream === "err" && "text-[#FCA5A5]", ev.stream === "info" && "text-[#A3A3A3]")}
            >
              <span className="w-[64px] shrink-0 text-[#8a8a8a] select-none">{time(ev.t)}</span>
              <span className="min-w-0 break-all whitespace-pre-wrap">{ev.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
