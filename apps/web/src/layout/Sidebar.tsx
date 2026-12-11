import { Link, useLocation, useNavigate } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { ServerDto } from "@panel/shared";
import { cn } from "../lib/cn";
import { serverIdFromPath, useCurrentServer } from "../lib/current-server";
import { Icon } from "../ui/Icon";
import { menuContentClass, menuItemClass } from "../ui/Controls";
import { activeNavItem, navFor } from "./nav";

const DOT: Record<ServerDto["status"], string> = {
  online: "bg-live-fg",
  onboarding: "bg-building-fg",
  offline: "bg-failed-fg",
  error: "bg-failed-fg",
  host_key_mismatch: "bg-failed-fg",
};

export function StatusDot({ status, className }: { status: ServerDto["status"] | undefined; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", status ? DOT[status] : "bg-line-soft", className)} />;
}

/** Picks the server the Docker / Server sections act on; on a server page it switches to the same tab of the other server. */
function ServerSwitcher({ collapsed }: { collapsed: boolean }) {
  const cur = useCurrentServer();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  if (cur.servers.length < 2) return null;
  const pick = (id: string) => {
    cur.select(id);
    const onServer = serverIdFromPath(pathname);
    if (onServer) navigate(pathname.replace(/^\/servers\/[^/]+/, `/servers/${encodeURIComponent(id)}`));
  };
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-label={`Server: ${cur.server?.name ?? cur.id}. Switch server`}
        title={collapsed ? cur.server?.name : undefined}
        className={cn(
          "mx-1 mt-2 flex h-9 cursor-pointer items-center gap-2 border-[1.5px] border-line-soft bg-bg px-2.5 text-left text-sm hover:border-line",
          collapsed && "justify-center px-0",
        )}
      >
        <StatusDot status={cur.server?.status} />
        {!collapsed && <span className="min-w-0 flex-1 truncate">{cur.server?.name ?? cur.id}</span>}
        {!collapsed && <Icon name="chevronDown" size={14} className="text-muted" />}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={4} className={menuContentClass}>
          {cur.servers.map((s) => (
            <DropdownMenu.Item key={s.id} className={menuItemClass} onSelect={() => pick(s.id)}>
              <StatusDot status={s.status} />
              <span className="flex-1 truncate">{s.name}</span>
              {s.id === cur.id && <Icon name="check" size={14} />}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  version,
  onNavigate,
  className,
}: {
  collapsed: boolean;
  onToggleCollapse?: () => void;
  version: string;
  onNavigate?: () => void;
  className?: string;
}) {
  const { pathname } = useLocation();
  const current = useCurrentServer();
  const nav = navFor(current.id);
  const active = activeNavItem(
    nav.flatMap((s) => s.items),
    pathname,
  );

  return (
    <aside
      className={cn(
        "flex flex-col border-r-[1.5px] border-line bg-subtle px-2 py-3 transition-[width]",
        collapsed ? "w-16" : "w-[280px]",
        className,
      )}
    >
      <nav aria-label="Main" className="flex flex-1 flex-col overflow-y-auto">
        {nav.map((section, i) => (
          <div key={section.section ?? i} className="flex flex-col">
            {section.section &&
              (collapsed ? (
                <div className="mx-3 mt-4 mb-2 border-t border-line-soft" aria-hidden="true" />
              ) : (
                <div className="px-3 pt-5 pb-1.5 label-mono">{section.section}</div>
              ))}
            {section.section === "Docker" && <ServerSwitcher collapsed={collapsed} />}
            {section.items.map((item) => {
              const isActive = item === active;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  onClick={onNavigate}
                  aria-current={isActive ? "page" : undefined}
                  title={collapsed ? item.label : undefined}
                  className={cn(
                    "flex h-9 items-center gap-2.5 px-3 text-sm no-underline transition-colors",
                    collapsed && "justify-center px-0",
                    isActive ? "bg-accent-soft font-medium text-accent" : "text-fg hover:bg-hover",
                  )}
                >
                  <Icon name={item.icon} className="shrink-0" />
                  {!collapsed && <span className="truncate">{item.label}</span>}
                  {collapsed && <span className="sr-only">{item.label}</span>}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <div
        className={cn(
          "mt-3 flex items-center border-t border-line-soft px-3 pt-3",
          collapsed ? "justify-center px-0" : "justify-between",
        )}
      >
        {!collapsed && <span className="font-mono text-xs text-muted">VPS master v{version}</span>}
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            className="flex cursor-pointer items-center gap-1 text-[13px] text-muted hover:text-fg"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <Icon name={collapsed ? "chevronRight" : "chevronLeft"} size={14} />
            {!collapsed && "Collapse"}
          </button>
        )}
      </div>
    </aside>
  );
}
