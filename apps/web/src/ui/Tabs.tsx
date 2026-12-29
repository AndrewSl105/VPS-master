import { NavLink } from "react-router";
import { cn } from "../lib/cn";

export interface TabItem {
  to: string;
  label: string;
  end?: boolean;
}

/** Route-driven tabs with a thin underline on the active one. */
export function Tabs({ items, label }: { items: TabItem[]; label: string }) {
  return (
    <nav aria-label={label} className="flex gap-7 overflow-x-auto border-b border-line-soft">
      {items.map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          end={t.end}
          className={({ isActive }) =>
            cn(
              "border-b py-3 whitespace-nowrap no-underline transition-colors",
              isActive ? "border-fg font-medium text-fg" : "border-transparent text-muted hover:text-fg",
            )
          }
        >
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}
