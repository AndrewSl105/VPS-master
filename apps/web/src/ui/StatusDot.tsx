import type { ServerDto } from "@panel/shared";
import { cn } from "../lib/cn";

const DOT: Record<ServerDto["status"], string> = {
  online: "bg-live-fg",
  onboarding: "bg-building-fg",
  offline: "bg-failed-fg",
  error: "bg-failed-fg",
  host_key_mismatch: "bg-failed-fg",
};

export function StatusDot({ status, className }: { status: ServerDto["status"] | undefined; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", status ? DOT[status] : "bg-faint", className)} />;
}
