import { Link, useLocation } from "react-router";
import { useOverview } from "../api/hooks";
import { cn } from "../lib/cn";
import { isProvisioned, useActiveServer } from "../lib/current-server";
import { Icon } from "../ui/Icon";
import { activeNavItem, GLOBAL_NAV, serverNav } from "./nav";

/** Panel-wide menu on home and settings; the detailed server menu once a server is active. */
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
  const { id, server, resolving } = useActiveServer();
  const { data: overview } = useOverview();
  // Unknown yet (deep link still loading): an empty menu rather than the wrong one.
  const nav = server
    ? serverNav(server.id, (overview?.projects ?? []).filter((p) => p.serverId === id), isProvisioned(server))
    : resolving
      ? []
      : GLOBAL_NAV;
  const active = activeNavItem(
    nav.flatMap((s) => s.items),
    pathname,
  );

  return (
    <aside
      className={cn(
        "flex flex-col border-r border-line bg-subtle px-2 py-3 transition-[width]",
        collapsed ? "w-16" : "w-[280px]",
        className,
      )}
    >
      <nav aria-label="Main" className="flex flex-1 flex-col overflow-y-auto">
        {server && (
          <Link
            to="/"
            onClick={onNavigate}
            title={collapsed ? "All servers" : undefined}
            className={cn(
              "mb-2 flex h-9 shrink-0 items-center gap-2.5 px-3 text-[13px] text-muted no-underline hover:text-fg",
              collapsed && "justify-center px-0",
            )}
          >
            <Icon name="chevronLeft" size={14} className="shrink-0" />
            <span className={collapsed ? "sr-only" : undefined}>All servers</span>
          </Link>
        )}
        {nav.map((section, i) => (
          <div key={section.section ?? i} className="flex flex-col">
            {section.section &&
              (collapsed ? (
                <div className="mx-3 mt-4 mb-2 border-t border-line-soft" aria-hidden="true" />
              ) : (
                <div className="px-3 pt-5 pb-1.5 label-mono">{section.section}</div>
              ))}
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
                    "flex h-9 shrink-0 items-center gap-2.5 px-3 text-sm no-underline transition-colors",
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
