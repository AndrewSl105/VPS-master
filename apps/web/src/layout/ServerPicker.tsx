import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import * as Dialog from "@radix-ui/react-dialog";
import type { ServerDto } from "@panel/shared";
import { cn } from "../lib/cn";
import { switchServerPath, useActiveServer } from "../lib/current-server";
import { serverAddress } from "../lib/server-address";
import { Icon } from "../ui/Icon";
import { StatusDot } from "../ui/StatusDot";

const STATUS_LABEL: Record<ServerDto["status"], string> = {
  online: "online",
  onboarding: "setting up",
  offline: "offline",
  error: "error",
  host_key_mismatch: "host key changed",
};

const pct = (used: number, total: number) => Math.round((used / (total || 1)) * 100);

/** Header control: shows the active server and opens a panel of server cards under the header. */
export function ServerPicker() {
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  const { id, server, servers, resolving } = useActiveServer();
  const close = () => setOpen(false);
  const label = server?.name ?? (resolving ? "Loading…" : "All servers");

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        aria-label={`Active server: ${label}. Choose a server`}
        className={cn(
          "flex h-9 max-w-[240px] min-w-0 cursor-pointer items-center gap-2 border px-2.5 text-sm transition-colors",
          server ? "border-accent/30 bg-accent-soft font-medium" : "border-line-soft hover:border-line-strong",
        )}
      >
        {server ? <StatusDot status={server.status} /> : <Icon name="layers" size={14} className="shrink-0 text-muted" />}
        <span className="truncate">{label}</span>
        <Icon name="chevronDown" size={12} className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-x-0 top-16 bottom-0 z-20 bg-fg/15" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-x-0 top-16 z-20 max-h-[calc(100vh-64px)] overflow-y-auto border-b border-line bg-bg px-4 py-6 shadow-pop focus:outline-none sm:px-8"
        >
          <div className="mx-auto max-w-[1280px]">
            <div className="flex items-baseline justify-between gap-4">
              <Dialog.Title className="text-base font-semibold">Choose a server</Dialog.Title>
              <Link to="/servers" onClick={close} className="text-[13px] text-muted no-underline hover:text-fg">
                Manage servers
              </Link>
            </div>
            <div className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
              <PickerCard to="/" active={!id && !resolving} onPick={close}>
                <span className="flex items-center gap-2 font-medium">
                  <Icon name="layers" size={14} /> All servers
                </span>
                <span className="font-mono text-xs text-muted">home</span>
                <span className="mt-auto pt-2 font-mono text-xs text-muted tnum">
                  {servers.length} {servers.length === 1 ? "server" : "servers"} · {servers.reduce((n, s) => n + s.projectCount, 0)} projects
                </span>
              </PickerCard>
              {servers.map((s) => (
                <PickerCard key={s.id} to={switchServerPath(pathname, s.id)} active={s.id === id} onPick={close}>
                  <span className="flex min-w-0 items-center gap-2 font-medium">
                    <StatusDot status={s.status} />
                    <span className="truncate">{s.name}</span>
                    {s.status !== "online" && <span className="shrink-0 text-xs font-normal text-muted">{STATUS_LABEL[s.status]}</span>}
                  </span>
                  <span className="truncate font-mono text-xs text-muted">{serverAddress(s)}</span>
                  <span className="mt-auto truncate pt-2 font-mono text-xs text-muted tnum">
                    {s.kpi && `CPU ${Math.round(s.kpi.cpu.pct)}% · RAM ${pct(s.kpi.mem.used, s.kpi.mem.total)}% · `}
                    {s.projectCount} {s.projectCount === 1 ? "project" : "projects"}
                  </span>
                </PickerCard>
              ))}
              <Link
                to="/servers/new"
                onClick={close}
                className="flex min-h-[104px] items-center justify-center gap-2 border border-dashed border-line text-sm text-muted no-underline transition-colors hover:border-line-strong hover:text-fg"
              >
                <Icon name="plus" size={14} /> Add server
              </Link>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PickerCard({ to, active, onPick, children }: { to: string; active: boolean; onPick: () => void; children: ReactNode }) {
  return (
    <Link
      to={to}
      onClick={onPick}
      aria-current={active ? "true" : undefined}
      className={cn(
        "relative flex min-h-[104px] min-w-0 flex-col gap-1 border p-4 text-sm text-fg no-underline",
        active ? "border-accent bg-accent-soft pr-9" : "border-line bg-bg card-hover",
      )}
    >
      {children}
      {active && <Icon name="check" size={14} className="absolute top-4 right-4 text-accent" />}
    </Link>
  );
}
