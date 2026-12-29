import { useServerId } from "../../api/server-scope";
import { useServers } from "../../api/servers";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useContainers, useGeneralSettings, useSudo } from "../../api/hooks";
import { cn } from "../../lib/cn";
import { Button, buttonClass } from "../../ui/Button";
import { menuContentClass, menuItemClass } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon, Logo } from "../../ui/Icon";
import { SudoDialog } from "../../ui/SudoDialog";
import { TerminalPanel, type TerminalTarget } from "../docker/TerminalPanel";

interface Session {
  id: number;
  label: string;
  target: TerminalTarget;
  status: "connecting" | "connected" | "closed";
}

let nextId = 1;

function windowUrl(t: TerminalTarget, label: string) {
  const q = t.kind === "host" ? "target=host" : `container=${encodeURIComponent(t.containerId)}`;
  const server = t.serverId && t.serverId !== "local" ? `&server=${encodeURIComponent(t.serverId)}` : "";
  return `/terminal/window?${q}${server}&name=${encodeURIComponent(label)}`;
}

export function openTerminalWindow(t: TerminalTarget, label: string) {
  window.open(windowUrl(t, label), `term-${Date.now()}`, "popup,width=1000,height=640");
}

/** Hook: open a host shell, asking for password confirmation (sudo) when needed. */
function useHostGate() {
  const sudo = useSudo();
  const [pending, setPending] = useState<(() => void) | null>(null);
  const request = (then: () => void) => {
    if (sudo.data?.active) then();
    else setPending(() => then);
  };
  const dialog = (
    <SudoDialog
      open={!!pending}
      onOpenChange={(o) => !o && setPending(null)}
      reason="Opening a root shell on the server."
      onConfirmed={() => {
        pending?.();
        setPending(null);
      }}
    />
  );
  return { request, dialog };
}

export function TerminalPage() {
  const settings = useGeneralSettings();
  const containers = useContainers();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const gate = useHostGate();
  const [params, setParams] = useSearchParams();

  const running = useMemo(
    () => (containers.data ?? []).filter((c) => c.state === "running" && !c.protected),
    [containers.data],
  );
  const hostEnabled = !!settings.data?.hostTerminalEnabled;
  const ctrEnabled = !!settings.data?.terminalEnabled;

  // New sessions open on the active server; open tabs keep theirs when another server is picked.
  const serverId = useServerId();
  const servers = useServers();
  const many = (servers.data?.length ?? 0) > 1;
  const nameOf = (id: string | undefined) => servers.data?.find((s) => s.id === (id ?? "local"))?.name ?? "server";
  // A tab of another server says which one, so a shell is never mistaken for the active server's.
  const tabLabel = (s: Session) => (s.target.kind === "container" && s.target.serverId !== serverId ? `${nameOf(s.target.serverId)}: ${s.label}` : s.label);
  const add = (target: TerminalTarget, label: string) => {
    const s: Session = { id: nextId++, label, target, status: "connecting" };
    setSessions((xs) => [...xs, s]);
    setActiveId(s.id);
  };
  const openHost = () => gate.request(() => add({ kind: "host", serverId }, many ? nameOf(serverId) : "server"));
  const close = (id: number) =>
    setSessions((xs) => {
      const rest = xs.filter((s) => s.id !== id);
      if (activeId === id) setActiveId(rest.at(-1)?.id ?? null);
      return rest;
    });

  // Deep link: …/terminal?container=<id> or ?target=host (from the palette / container menu).
  // The effect can run again before the URL is cleaned: one link opens one session.
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const cid = params.get("container");
    const target = params.get("target");
    if (!cid && target !== "host") {
      handled.current = null;
      return;
    }
    const link = `${serverId} ${params}`;
    if (handled.current === link) return;
    if (cid) {
      const c = (containers.data ?? []).find((x) => x.id === cid || x.name === cid);
      if (!c) return;
      handled.current = link;
      add({ kind: "container", containerId: c.id, serverId }, c.service ? `${c.composeProject}/${c.service}` : c.name);
    } else {
      handled.current = link;
      openHost();
    }
    setParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, containers.data]);

  if (settings.isPending) return <Skeleton className="h-96" />;

  const newMenu = (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className={buttonClass("primary")}>
        <Icon name="plus" /> New session <Icon name="chevronDown" size={12} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} className={cn(menuContentClass, "max-h-[60vh] w-[320px] overflow-y-auto")}>
          <DropdownMenu.Item className={menuItemClass} disabled={!hostEnabled} onSelect={openHost}>
            <Icon name="terminal" size={14} /> Server shell (root)
          </DropdownMenu.Item>
          {!hostEnabled && <div className="px-3.5 pb-2 text-xs text-muted">Enable it in Settings → Security.</div>}
          <DropdownMenu.Separator className="my-1 border-t border-line-soft" />
          <DropdownMenu.Label className="px-3.5 py-1.5 label-mono">Containers</DropdownMenu.Label>
          {!ctrEnabled ? (
            <div className="px-3.5 pb-2 text-xs text-muted">Container terminal is off. Enable it in Settings → Security.</div>
          ) : running.length === 0 ? (
            <div className="px-3.5 pb-2 text-xs text-muted">No running containers.</div>
          ) : (
            running.map((c) => (
              <DropdownMenu.Item
                key={c.id}
                className={menuItemClass}
                onSelect={() => add({ kind: "container", containerId: c.id, serverId }, c.service ? `${c.composeProject}/${c.service}` : c.name)}
              >
                <Icon name="box" size={14} />
                <span className="truncate font-mono text-[13px]">{c.name}</span>
              </DropdownMenu.Item>
            ))
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-[22px] font-semibold">Terminal</h2>
          <p className="mt-2 text-muted">Shells on this server and inside containers. Every session is recorded in the audit log.</p>
        </div>
        {newMenu}
      </div>

      {sessions.length === 0 ? (
        <div className="mt-8">
          <EmptyState
            illustration={<Icon name="terminal" size={48} strokeWidth={0.6} />}
            title={
              hostEnabled || ctrEnabled
                ? "No open sessions. Start a shell on the server or inside a running container."
                : "Terminals are off. Turn on the server shell or container terminal in Settings → Security."
            }
            action={
              hostEnabled ? (
                <Button variant="primary" icon="terminal" onClick={openHost}>
                  Open server shell
                </Button>
              ) : (
                <Link to="/settings/security" className={buttonClass("secondary")}>
                  Security settings
                </Link>
              )
            }
          />
        </div>
      ) : (
        <div className="mt-6 border-strong">
          <div className="flex items-stretch overflow-x-auto border-b border-line bg-subtle" role="tablist" aria-label="Sessions">
            {sessions.map((s) => (
              <div
                key={s.id}
                className={cn("flex shrink-0 items-center gap-1 border-r border-line-soft pl-3", s.id === activeId ? "bg-[#0A0A0A] text-[#E5E5E5]" : "hover:bg-hover")}
              >
                <button
                  role="tab"
                  aria-selected={s.id === activeId}
                  onClick={() => setActiveId(s.id)}
                  className="flex h-9 cursor-pointer items-center gap-2 font-mono text-xs"
                >
                  <span
                    className={cn("size-2 shrink-0", s.status === "connected" ? "bg-live-fg" : s.status === "connecting" ? "bg-building-fg" : "bg-faint")}
                    aria-label={s.status}
                  />
                  {s.target.kind === "host" && <Icon name="shield" size={12} />}
                  {tabLabel(s)}
                </button>
                <button
                  type="button"
                  title="Open in a new window"
                  aria-label={`Open ${s.label} in a new window`}
                  className="inline-flex size-7 cursor-pointer items-center justify-center opacity-70 hover:opacity-100"
                  onClick={() => {
                    openTerminalWindow(s.target, s.label);
                    close(s.id);
                  }}
                >
                  <Icon name="external" size={12} />
                </button>
                <button
                  type="button"
                  aria-label={`Close ${s.label}`}
                  className="mr-1 inline-flex size-7 cursor-pointer items-center justify-center opacity-70 hover:opacity-100"
                  onClick={() => close(s.id)}
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="relative h-[calc(100vh-300px)] min-h-[420px]">
            {sessions.map((s) => (
              <div key={s.id} className={cn("absolute inset-0", s.id !== activeId && "invisible")} role="tabpanel">
                <TerminalPanel
                  target={s.target}
                  active={s.id === activeId}
                  onStatus={(st) => setSessions((xs) => xs.map((x) => (x.id === s.id ? { ...x, status: st } : x)))}
                />
              </div>
            ))}
          </div>
        </div>
      )}
      {gate.dialog}
    </>
  );
}

/** Standalone window: /terminal/window?target=host | ?container=<id>&name=… */
export function TerminalWindow() {
  const [params] = useSearchParams();
  const container = params.get("container");
  const name = params.get("name") ?? (container ? "container" : "server");
  const serverId = params.get("server") ?? undefined;
  const target: TerminalTarget | null = container
    ? { kind: "container", containerId: container, serverId }
    : params.get("target") === "host"
      ? { kind: "host", serverId }
      : null;
  const sudo = useSudo();
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    document.title = `${name} — terminal`;
  }, [name]);

  if (!target) return <p className="p-6 text-muted">Unknown terminal target.</p>;
  const needsSudo = target.kind === "host" && !sudo.data?.active && !confirmed;

  return (
    <div className="flex h-screen flex-col bg-[#0A0A0A]">
      <header className="flex h-10 shrink-0 items-center gap-3 border-b border-[#262626] px-3 text-[#E5E5E5]">
        <span className="[&_rect:first-child]:fill-[#0A0A0A] [&_rect:first-child]:stroke-[#E5E5E5] [&_rect:last-child]:fill-[#E5E5E5]">
          <Logo size={18} />
        </span>
        <span className="font-mono text-xs">
          {target.kind === "host" ? "root@server" : name}
        </span>
        <span className="flex-1" />
        <button type="button" className="cursor-pointer font-mono text-xs text-[#A3A3A3] hover:text-[#E5E5E5]" onClick={() => window.close()}>
          close ✕
        </button>
      </header>
      <div className="min-h-0 flex-1">
        {sudo.isPending && target.kind === "host" ? null : needsSudo ? (
          <SudoDialog open onOpenChange={(o) => !o && window.close()} reason="Opening a root shell on the server." onConfirmed={() => setConfirmed(true)} />
        ) : (
          <TerminalPanel target={target} />
        )}
      </div>
    </div>
  );
}
