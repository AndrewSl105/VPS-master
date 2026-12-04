import type { ReactNode } from "react";
import { cn } from "../lib/cn";

/** Thin-framed placeholder block; no centered spinners. */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse border border-line-soft bg-subtle", className)} aria-hidden="true" />;
}

export function EmptyState({
  illustration,
  title,
  action,
}: {
  illustration?: ReactNode;
  title: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-4 border-[1.5px] border-dashed border-line-soft px-6 py-14 text-center">
      {illustration ?? <BoxesIllustration />}
      <p className="max-w-md text-muted">{title}</p>
      {action}
    </div>
  );
}

export function BoxesIllustration() {
  return (
    <svg width="120" height="72" viewBox="0 0 120 72" fill="none" stroke="var(--line)" strokeWidth="1.5" aria-hidden="true">
      <rect x="8" y="28" width="32" height="32" />
      <rect x="44" y="12" width="32" height="48" />
      <rect x="80" y="36" width="32" height="24" strokeDasharray="4 3" />
      <path d="M2 60h116" />
    </svg>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-xs border border-line-soft px-1.5 py-px font-mono text-[11px] text-muted">{children}</kbd>
  );
}

export function Callout({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "warn" }) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 border px-4 py-3 text-[13px]",
        tone === "warn" ? "border-building-fg/30 bg-building-bg text-building-fg" : "border-line-soft bg-subtle text-muted",
      )}
    >
      {children}
    </div>
  );
}
