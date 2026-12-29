import type { ReactNode } from "react";
import { cn } from "../lib/cn";

export function KpiGrid({ children, label }: { children: ReactNode; label: string }) {
  // 1px gaps over a soft-line background draw the inner dividers; the outer frame is strong.
  return (
    <section
      aria-label={label}
      className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-px border-strong bg-line-soft bg-clip-padding"
    >
      {children}
    </section>
  );
}

export function KpiTile({
  label,
  aside,
  value,
  unit,
  caption,
  warn,
  chart,
}: {
  label: string;
  aside?: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  caption?: ReactNode;
  warn?: boolean;
  chart?: ReactNode;
}) {
  return (
    <div className="bg-bg p-5">
      <div className="flex justify-between gap-2">
        <span className="label-mono">{label}</span>
        {aside && <span className={cn("font-mono text-[11px]", warn ? "text-building-fg" : "text-muted")}>{aside}</span>}
      </div>
      <div className={cn("mt-2.5 font-mono text-[32px] leading-tight font-medium tnum", warn && "text-building-fg")}>
        {value}
        {unit && <span className={cn("text-base", !warn && "text-muted")}>{unit}</span>}
      </div>
      {caption && <div className="mt-0.5 font-mono text-xs text-muted tnum">{caption}</div>}
      {chart && <div className="mt-3.5">{chart}</div>}
    </div>
  );
}
