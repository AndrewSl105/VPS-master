import { Suspense, useMemo, useState } from "react";
import { lazyNamed } from "../../lib/lazy";
import { Link } from "react-router";
import type { ContainerAction, ContainerDto } from "@panel/shared";
import { useContainerAction, useGeneralSettings } from "../../api/hooks";
import { useServerId } from "../../api/server-scope";
import { cn } from "../../lib/cn";
import { formatBytes } from "../../lib/format";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { KebabMenu, type MenuAction } from "../../ui/Controls";
import { Drawer } from "../../ui/Drawer";
import { Icon } from "../../ui/Icon";
import { ConfirmDialog } from "../../ui/Modal";
import { useToast } from "../../ui/Toast";
import { InspectPanel } from "./InspectPanel";
import { LogsPanel } from "./LogsPanel";

const TerminalPanel = lazyNamed(() => import("./TerminalPanel"), "TerminalPanel");

export function stateBadge(c: Pick<ContainerDto, "state" | "health" | "status">): { tone: BadgeTone; label: string } {
  if (c.state === "running") {
    if (c.health === "unhealthy") return { tone: "failed", label: "Unhealthy" };
    if (c.health === "starting") return { tone: "building", label: "Starting" };
    return { tone: "live", label: c.health === "healthy" ? "Healthy" : "Running" };
  }
  if (c.state === "restarting") return { tone: "building", label: "Restarting" };
  if (c.state === "paused") return { tone: "stopped", label: "Paused" };
  if (c.state === "exited") {
    const code = /Exited \((\d+)\)/.exec(c.status)?.[1];
    return { tone: code && code !== "0" ? "failed" : "stopped", label: code ? `Exited (${code})` : "Exited" };
  }
  return { tone: "stopped", label: c.state };
}

/** "Up 3 minutes (healthy)" → "3 minutes"; "Exited (0) 2 hours ago" → "2 hours ago". */
export function uptime(status: string): string {
  return status.replace(/^Up\s+/, "").replace(/\s*\((un)?healthy\)|\s*\(health: starting\)/, "").replace(/^Exited \(\d+\)\s*/, "");
}

const portText = (c: ContainerDto) =>
  c.ports.map((p) => (p.public ? `${p.exposure === "local" ? "127.0.0.1:" : ""}${p.public}→${p.private}` : `${p.private}`) + (p.type !== "tcp" ? `/${p.type}` : "")).join(", ");

/** Ports column: public bindings stand out (reachable from the internet), loopback ones are muted. */
function Ports({ c }: { c: ContainerDto }) {
  if (!c.ports.length) return <span className="text-muted">—</span>;
  return (
    <span className="inline-flex flex-wrap gap-x-2">
      {c.ports.map((p, i) => (
        <span
          key={i}
          title={p.exposure === "public" ? `Published on all interfaces (${p.ip || "0.0.0.0"}) — reachable from the internet` : p.exposure === "local" ? "Bound to localhost only" : "Not published (container network only)"}
          className={cn("inline-flex items-center gap-0.5", p.exposure === "public" ? "font-medium text-failed-fg" : "text-muted")}
        >
          {p.exposure === "public" && <Icon name="globe" size={11} />}
          {p.public ? `${p.exposure === "local" ? "127.0.0.1:" : ""}${p.public}→${p.private}` : p.private}
          {p.type !== "tcp" ? `/${p.type}` : ""}
        </span>
      ))}
    </span>
  );
}

type Panel = { kind: "logs" | "inspect" | "terminal"; c: ContainerDto } | null;
type Pending = { action: ContainerAction; ids: string[]; label: string } | null;

const DESTRUCTIVE: ContainerAction[] = ["stop", "kill", "remove"];

export function ContainerTable({ containers, showProject }: { containers: ContainerDto[]; showProject?: boolean }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [panel, setPanel] = useState<Panel>(null);
  const serverId = useServerId();
  const [pending, setPending] = useState<Pending>(null);
  const act = useContainerAction();
  const settings = useGeneralSettings();
  const { toast } = useToast();

  const selectable = containers.filter((c) => !c.protected);
  const allSelected = selectable.length > 0 && selectable.every((c) => selected.has(c.id));
  const selectedList = useMemo(() => containers.filter((c) => selected.has(c.id)), [containers, selected]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const run = (action: ContainerAction, ids: string[], label: string) => {
    if (DESTRUCTIVE.includes(action)) return setPending({ action, ids, label });
    execute(action, ids, label);
  };
  const execute = (action: ContainerAction, ids: string[], label: string) =>
    act.mutate(
      { ids, action },
      {
        onSuccess: () => {
          toast(`${label}: ${action} done`);
          setSelected(new Set());
          setPending(null);
        },
        onError: (e) => {
          toast(e.message, "error");
          setPending(null);
        },
      },
    );

  const rowActions = (c: ContainerDto): MenuAction[] => [
    { label: "Logs", icon: "file", onSelect: () => setPanel({ kind: "logs", c }) },
    { label: "Inspect", icon: "list", onSelect: () => setPanel({ kind: "inspect", c }) },
    {
      label: settings.data?.terminalEnabled ? "Terminal" : "Terminal (disabled)",
      icon: "terminal",
      onSelect: () => setPanel({ kind: "terminal", c }),
      disabled: c.state !== "running" || c.protected || !settings.data?.terminalEnabled,
    },
    {
      label: "Terminal in new window",
      icon: "external",
      onSelect: () => window.open(`/terminal/window?container=${encodeURIComponent(c.id)}&name=${encodeURIComponent(c.name)}`, `term-${c.id}`, "popup,width=1000,height=640"),
      disabled: c.state !== "running" || c.protected || !settings.data?.terminalEnabled,
    },
    { label: "Start", icon: "play", onSelect: () => run("start", [c.id], c.name), disabled: c.state === "running" || c.protected, separatorBefore: true },
    { label: "Restart", icon: "refresh", onSelect: () => run("restart", [c.id], c.name) },
    { label: "Stop", icon: "stop", onSelect: () => run("stop", [c.id], c.name), disabled: c.state !== "running" || c.protected },
    { label: "Kill", icon: "x", danger: true, onSelect: () => run("kill", [c.id], c.name), disabled: c.state !== "running" || c.protected },
    { label: "Remove", icon: "trash", danger: true, onSelect: () => run("remove", [c.id], c.name), disabled: c.protected },
  ];

  const quick = (c: ContainerDto) => (
    <div className="inline-flex gap-1">
      <button type="button" className="h-8 cursor-pointer border border-line-soft px-2.5 text-xs font-medium hover:border-line-strong" onClick={() => setPanel({ kind: "logs", c })}>
        Logs
      </button>
      {c.state === "running" ? (
        <button type="button" aria-label={`Restart ${c.name}`} title="Restart" className="inline-flex size-8 cursor-pointer items-center justify-center border border-line-soft hover:border-line-strong" onClick={() => run("restart", [c.id], c.name)}>
          <Icon name="refresh" size={14} />
        </button>
      ) : (
        <button type="button" aria-label={`Start ${c.name}`} title="Start" disabled={c.protected} className="inline-flex size-8 cursor-pointer items-center justify-center border border-line-soft hover:border-line-strong disabled:opacity-40" onClick={() => run("start", [c.id], c.name)}>
          <Icon name="play" size={14} />
        </button>
      )}
      <KebabMenu label={`More actions for ${c.name}`} actions={rowActions(c)} />
    </div>
  );

  return (
    <>
      {selectedList.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 bg-fg py-1 pr-1 pl-3 text-bg">
          <span className="font-mono text-xs">{selectedList.length} selected</span>
          <span className="flex-1" />
          {(["start", "restart", "stop", "remove"] as const).map((a) => (
            <button
              key={a}
              type="button"
              className={cn("h-7 cursor-pointer border border-[#525252] px-2.5 text-[13px] capitalize hover:border-bg", a === "remove" && "text-[#FCA5A5]")}
              onClick={() => run(a, selectedList.map((c) => c.id), `${selectedList.length} containers`)}
            >
              {a}
            </button>
          ))}
          <button type="button" aria-label="Clear selection" className="inline-flex size-7 cursor-pointer items-center justify-center hover:bg-[#262626]" onClick={() => setSelected(new Set())}>
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      {/* Desktop: dense table */}
      <div className="hidden overflow-x-auto border-strong nav:block">
        <table className="w-full min-w-[1040px] border-collapse text-[13px]">
          <thead>
            <tr className="bg-subtle">
              <th className="h-9 w-10 px-3 text-left">
                <input
                  type="checkbox"
                  aria-label="Select all"
                  className="accent-[var(--fg)]"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(selectable.map((c) => c.id)))}
                />
              </th>
              {[showProject ? "Project / service" : "Service", "Container", "Status", "Image", "Ports", "CPU", "RAM", "Restarts", ""].map((h, i) => (
                <th key={i} className={cn("h-9 px-3 font-medium whitespace-nowrap label-mono", i >= 5 && i <= 7 ? "text-right" : "text-left")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {containers.map((c) => {
              const b = stateBadge(c);
              return (
                <tr key={c.id} className={selected.has(c.id) ? "bg-accent-soft" : "hover:bg-subtle"}>
                  <td className="h-11 border-t border-line-soft px-3">
                    <input
                      type="checkbox"
                      aria-label={`Select ${c.name}`}
                      className="accent-[var(--fg)]"
                      disabled={c.protected}
                      checked={selected.has(c.id)}
                      onChange={() => toggle(c.id)}
                    />
                  </td>
                  <td className="h-11 border-t border-line-soft px-3 font-medium whitespace-nowrap">
                    {showProject && c.project ? (
                      <Link to={`/projects/${c.project.slug}/containers`} className="text-fg">
                        {c.project.name}
                      </Link>
                    ) : showProject && c.composeProject ? (
                      <span className="text-muted">{c.composeProject}</span>
                    ) : null}
                    {showProject && (c.project || c.composeProject) && c.service && <span className="text-muted"> / </span>}
                    {c.service ?? (showProject ? "" : "—")}
                    {c.protected && (
                      <Badge tone="neutral" className="ml-2" icon="shield">
                        system
                      </Badge>
                    )}
                  </td>
                  <td className="h-11 max-w-[220px] truncate border-t border-line-soft px-3 font-mono">{c.name}</td>
                  <td className="h-11 border-t border-line-soft px-3 whitespace-nowrap">
                    <Badge tone={b.tone}>{b.label}</Badge> <span className="font-mono text-xs text-muted">{uptime(c.status)}</span>
                  </td>
                  <td className="h-11 max-w-[240px] truncate border-t border-line-soft px-3 font-mono text-muted" title={c.image}>
                    {c.image}
                  </td>
                  <td className="h-11 max-w-[220px] border-t border-line-soft px-3 font-mono text-xs" title={portText(c)}>
                    <Ports c={c} />
                  </td>
                  <td className="h-11 border-t border-line-soft px-3 text-right font-mono tnum">{c.cpuPct !== null ? `${c.cpuPct.toFixed(1)}%` : "—"}</td>
                  <td className="h-11 border-t border-line-soft px-3 text-right font-mono whitespace-nowrap tnum">
                    {c.memUsage !== null ? formatBytes(c.memUsage) : "—"}
                  </td>
                  <td className={cn("h-11 border-t border-line-soft px-3 text-right font-mono tnum", (c.restartCount ?? 0) > 0 && "text-building-fg")}>
                    {c.restartCount ?? "—"}
                  </td>
                  <td className="h-11 border-t border-line-soft px-3 text-right">{quick(c)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Phones / narrow: cards */}
      <ul className="flex flex-col gap-3 nav:hidden">
        {containers.map((c) => {
          const b = stateBadge(c);
          return (
            <li key={c.id} className={cn("border-strong p-4", selected.has(c.id) && "bg-accent-soft")}>
              <div className="flex items-start justify-between gap-3">
                <label className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" className="accent-[var(--fg)]" disabled={c.protected} checked={selected.has(c.id)} onChange={() => toggle(c.id)} aria-label={`Select ${c.name}`} />
                  <span className="truncate font-medium">{c.service ?? c.name}</span>
                </label>
                <Badge tone={b.tone}>{b.label}</Badge>
              </div>
              <div className="mt-2 truncate font-mono text-xs text-muted">{c.name}</div>
              <div className="mt-1 truncate font-mono text-xs text-muted">{c.image}</div>
              <div className="mt-3 flex items-center justify-between gap-3 border-t border-line-soft pt-3">
                <span className="font-mono text-xs tnum">
                  {c.cpuPct !== null ? `${c.cpuPct.toFixed(1)}%` : "—"} · {c.memUsage !== null ? formatBytes(c.memUsage) : "—"} · ↻{c.restartCount ?? 0}
                </span>
                {quick(c)}
              </div>
            </li>
          );
        })}
      </ul>

      <Drawer
        open={!!panel}
        onOpenChange={(o) => !o && setPanel(null)}
        title={panel ? `${panel.kind === "logs" ? "Logs" : panel.kind === "inspect" ? "Inspect" : "Terminal"} · ${panel.c.service ?? panel.c.name}` : ""}
        subtitle={panel?.c.name}
      >
        {panel?.kind === "logs" && <LogsPanel containerId={panel.c.id} name={panel.c.name} />}
        {panel?.kind === "inspect" && <InspectPanel containerId={panel.c.id} />}
        {panel?.kind === "terminal" && (
          <Suspense fallback={<div className="p-5 font-mono text-xs text-muted">Loading terminal…</div>}>
            <TerminalPanel target={{ kind: "container", containerId: panel.c.id, serverId }} />
          </Suspense>
        )}
      </Drawer>

      <ConfirmDialog
        open={!!pending}
        onOpenChange={(o) => !o && setPending(null)}
        title={pending ? `${pending.action[0]!.toUpperCase()}${pending.action.slice(1)} ${pending.label}?` : ""}
        description={
          pending?.action === "remove"
            ? "The container is deleted. Named volumes are kept. A deploy recreates compose services."
            : pending?.action === "kill"
              ? "Sends SIGKILL immediately, without a graceful shutdown."
              : "Stopped containers stay until started again or redeployed."
        }
        confirmLabel={pending ? pending.action[0]!.toUpperCase() + pending.action.slice(1) : ""}
        loading={act.isPending}
        onConfirm={() => pending && execute(pending.action, pending.ids, pending.label)}
      />
    </>
  );
}
