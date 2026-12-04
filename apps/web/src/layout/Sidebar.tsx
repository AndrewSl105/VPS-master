import { Link, useLocation } from "react-router";
import { cn } from "../lib/cn";
import { Icon } from "../ui/Icon";
import { isNavActive, NAV } from "./nav";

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

  return (
    <aside
      className={cn(
        "flex flex-col border-r-[1.5px] border-line bg-subtle px-2 py-3 transition-[width]",
        collapsed ? "w-16" : "w-[280px]",
        className,
      )}
    >
      <nav aria-label="Main" className="flex flex-1 flex-col overflow-y-auto">
        {NAV.map((section, i) => (
          <div key={section.section ?? i} className="flex flex-col">
            {section.section &&
              (collapsed ? (
                <div className="mx-3 mt-4 mb-2 border-t border-line-soft" aria-hidden="true" />
              ) : (
                <div className="px-3 pt-5 pb-1.5 label-mono">{section.section}</div>
              ))}
            {section.items.map((item) => {
              const active = isNavActive(item, pathname);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? item.label : undefined}
                  className={cn(
                    "flex h-9 items-center gap-2.5 px-3 text-sm no-underline transition-colors",
                    collapsed && "justify-center px-0",
                    active ? "bg-accent-soft font-medium text-accent" : "text-fg hover:bg-hover",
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
        {!collapsed && <span className="font-mono text-xs text-muted">panel v{version}</span>}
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
