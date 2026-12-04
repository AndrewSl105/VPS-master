import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { Icon, type IconName } from "./Icon";

export type BadgeTone = "live" | "building" | "failed" | "stopped" | "partial" | "neutral" | "accent";

const TONES: Record<BadgeTone, { cls: string; icon: IconName | null }> = {
  live: { cls: "bg-live-bg text-live-fg", icon: "check" },
  building: { cls: "bg-building-bg text-building-fg", icon: "clock" },
  failed: { cls: "bg-failed-bg text-failed-fg", icon: "x" },
  stopped: { cls: "bg-stopped-bg text-stopped-fg", icon: "square" },
  partial: { cls: "bg-building-bg text-building-fg", icon: "half" },
  neutral: { cls: "bg-stopped-bg text-stopped-fg", icon: null },
  accent: { cls: "bg-accent-soft text-accent", icon: null },
};

/** Status is always conveyed by icon + text, never color alone. */
export function Badge({
  tone = "neutral",
  icon,
  children,
  className,
}: {
  tone?: BadgeTone;
  icon?: IconName | null;
  children: ReactNode;
  className?: string;
}) {
  const t = TONES[tone];
  const iconName = icon === undefined ? t.icon : icon;
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded-xs px-2 text-xs font-medium whitespace-nowrap",
        t.cls,
        className,
      )}
    >
      {iconName && <Icon name={iconName} size={12} />}
      {children}
    </span>
  );
}
