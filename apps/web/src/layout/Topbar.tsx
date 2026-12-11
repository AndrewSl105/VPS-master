import { Fragment } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useLogout, useMe, useOverview } from "../api/hooks";
import { Button } from "../ui/Button";
import { Kbd } from "../ui/Feedback";
import { Icon, Logo } from "../ui/Icon";
import { useServers } from "../api/servers";
import { ALL_NAV_ITEMS } from "./nav";

const SERVER_TAB_LABEL: Record<string, string> = {
  containers: "Containers",
  images: "Images",
  volumes: "Volumes",
  networks: "Networks",
  disk: "Disk usage",
  metrics: "Metrics",
  cleanup: "Cleanup",
  terminal: "Terminal",
  settings: "Settings",
};

function useBreadcrumbs(): { label: string; to?: string }[] {
  const { pathname } = useLocation();
  const servers = useServers();
  if (pathname === "/") return [{ label: "Overview" }];
  if (pathname === "/servers") return [{ label: "Servers" }];
  if (pathname === "/servers/new") return [{ label: "Servers", to: "/servers" }, { label: "Add server" }];
  const sv = /^\/servers\/([^/]+)(?:\/([^/]+))?/.exec(pathname);
  if (sv) {
    const id = decodeURIComponent(sv[1]!);
    const name = servers.data?.find((s) => s.id === id)?.name ?? id;
    const crumbs: { label: string; to?: string }[] = [{ label: "Servers", to: "/servers" }, { label: name, to: sv[2] ? `/servers/${sv[1]}` : undefined }];
    if (sv[2]) crumbs.push({ label: SERVER_TAB_LABEL[sv[2]] ?? sv[2] });
    return crumbs;
  }
  if (pathname === "/projects/new") return [{ label: "Projects", to: "/" }, { label: "New project" }];
  const project = /^\/projects\/([^/]+)/.exec(pathname);
  if (project) return [{ label: "Projects", to: "/" }, { label: decodeURIComponent(project[1]!) }];
  const item = ALL_NAV_ITEMS.find((i) => pathname === i.to || pathname.startsWith(`${i.to}/`));
  if (item?.to.startsWith("/settings/")) return [{ label: "Settings" }, { label: item.label }];
  return [{ label: item?.label ?? "Not found" }];
}

export function Topbar({ onOpenPalette, onOpenMenu }: { onOpenPalette: () => void; onOpenMenu: () => void }) {
  const crumbs = useBreadcrumbs();
  const { data: me } = useMe();
  const { data: overview } = useOverview();
  const logout = useLogout();
  const navigate = useNavigate();
  const alerts = overview?.alerts ?? [];
  const servers = useServers();
  // A changed host key isn't an alert row (the connection is refused), but it needs attention just the same.
  const keyChanged = (servers.data ?? []).filter((s) => s.status === "host_key_mismatch");
  const offline = alerts.find((a) => a.kind === "server_offline");
  const alertLink = offline?.serverId
    ? `/servers/${offline.serverId}`
    : alerts.some((a) => a.kind.startsWith("domain") || a.kind === "cert_expiring")
      ? "/settings/domains"
      : alerts.find((a) => a.serverId)
        ? `/servers/${alerts.find((a) => a.serverId)!.serverId}/metrics`
        : "/metrics";

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b-[1.5px] border-line bg-bg px-4 nav:gap-4 nav:px-5">
      <button
        type="button"
        onClick={onOpenMenu}
        className="cursor-pointer p-1.5 hover:bg-hover nav:hidden"
        aria-label="Open navigation"
      >
        <Icon name="menu" />
      </button>
      <Link to="/" className="flex items-center gap-2.5 text-base font-semibold text-fg no-underline">
        <Logo />
        <span className="hidden sm:inline">VPS master</span>
      </Link>

      <button
        type="button"
        className="hidden h-8 cursor-default items-center gap-2 border-[1.5px] border-line-soft px-2.5 font-mono text-xs md:flex"
        title="Multi-server support is planned"
        aria-label={`Current server: ${overview?.server.hostname ?? "this server"}`}
      >
        {overview?.server.hostname ?? "server"}
        <Icon name="chevronDown" size={12} />
      </button>

      <nav aria-label="Breadcrumb" className="hidden min-w-0 items-center gap-2 text-muted lg:flex">
        {crumbs.map((c, i) => (
          <Fragment key={`${c.label}-${i}`}>
            {i > 0 && <span aria-hidden="true">/</span>}
            {c.to ? (
              <Link to={c.to} className="text-muted no-underline hover:text-fg">
                {c.label}
              </Link>
            ) : (
              <span className={i === crumbs.length - 1 ? "truncate text-fg" : "truncate"}>{c.label}</span>
            )}
          </Fragment>
        ))}
      </nav>

      <div className="flex-1" />

      <button
        type="button"
        onClick={onOpenPalette}
        className="flex h-9 w-9 cursor-pointer items-center gap-2 border-[1.5px] border-line-soft px-2.5 text-left text-[13px] text-muted transition-colors hover:border-line sm:w-[300px]"
        aria-label="Search or run a command"
      >
        <Icon name="search" size={14} className="shrink-0" />
        <span className="hidden flex-1 truncate sm:inline">Search projects, containers, actions</span>
        <span className="hidden sm:inline">
          <Kbd>⌘K</Kbd>
        </span>
      </button>

      {keyChanged.length > 0 && (
        <Link
          to={`/servers/${keyChanged[0]!.id}/settings`}
          title="The SSH host key of this server changed; the panel stopped connecting to it."
          className="hidden h-7 items-center gap-1.5 rounded-xs bg-failed-bg px-2.5 text-xs font-medium text-failed-fg no-underline sm:inline-flex"
        >
          <Icon name="shield" size={12} />
          {keyChanged.length === 1 ? `${keyChanged[0]!.name}: host key changed` : `${keyChanged.length} servers: host key changed`}
        </Link>
      )}

      {alerts.length > 0 && (
        <Link
          to={alertLink}
          title={alerts.map((a) => a.message).join("\n")}
          className="hidden h-7 items-center gap-1.5 rounded-xs bg-building-bg px-2.5 text-xs font-medium text-building-fg no-underline sm:inline-flex"
        >
          <Icon name="alert" size={12} />
          {alerts.length === 1 ? alerts[0]!.message : `${alerts.length} alerts`}
        </Link>
      )}

      <Button
        variant="primary"
        icon="plus"
        className="hidden sm:inline-flex"
        onClick={() => navigate("/projects/new")}
      >
        New
      </Button>

      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          aria-label="Account menu"
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center border-strong bg-subtle font-semibold uppercase"
        >
          {me?.user?.email.charAt(0) ?? "?"}
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={6}
            className="z-50 min-w-[220px] border-strong bg-bg py-1 shadow-hard"
          >
            <div className="border-b border-line-soft px-3.5 py-2.5">
              <div className="label-mono">Signed in as</div>
              <div className="mt-0.5 truncate text-sm">{me?.user?.email}</div>
            </div>
            <DropdownMenu.Item
              className="flex cursor-pointer items-center gap-2 px-3.5 py-2 text-sm outline-none data-[highlighted]:bg-accent-soft"
              onSelect={() => navigate("/settings/security")}
            >
              <Icon name="shield" size={14} /> Security
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="flex cursor-pointer items-center gap-2 px-3.5 py-2 text-sm outline-none data-[highlighted]:bg-accent-soft"
              onSelect={() => logout.mutate(undefined, { onSettled: () => navigate("/login") })}
            >
              <Icon name="logout" size={14} /> Log out
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </header>
  );
}
