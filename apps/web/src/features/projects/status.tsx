import type { DeploymentDto, DeploymentStatus, ProjectHealth, ProjectSummary } from "@panel/shared";
import { Badge, type BadgeTone } from "../../ui/Badge";

export const HEALTH: Record<ProjectHealth, { tone: BadgeTone; label: (p: Pick<ProjectSummary, "servicesRunning" | "servicesTotal">) => string }> = {
  live: { tone: "live", label: () => "All services up" },
  building: { tone: "building", label: () => "Deploying" },
  failed: { tone: "failed", label: () => "Deploy failed" },
  partial: { tone: "partial", label: (p) => `${p.servicesRunning} of ${p.servicesTotal} running` },
  stopped: { tone: "stopped", label: () => "Stopped" },
  new: { tone: "neutral", label: () => "Not deployed" },
  unknown: { tone: "neutral", label: () => "Server unreachable" },
};

export function HealthBadge({ project }: { project: Pick<ProjectSummary, "health" | "servicesRunning" | "servicesTotal"> }) {
  const h = HEALTH[project.health];
  return <Badge tone={h.tone}>{h.label(project)}</Badge>;
}

const DEPLOY: Record<DeploymentStatus, { tone: BadgeTone; label: string }> = {
  queued: { tone: "neutral", label: "Queued" },
  building: { tone: "building", label: "Building" },
  deploying: { tone: "building", label: "Deploying" },
  live: { tone: "live", label: "Live" },
  failed: { tone: "failed", label: "Failed" },
  cancelled: { tone: "stopped", label: "Cancelled" },
};

export function DeployStatusBadge({ deployment }: { deployment: Pick<DeploymentDto, "status" | "current"> }) {
  const s = DEPLOY[deployment.status];
  // Older successful deploys are "Succeeded"; only the running one is "Live".
  if (deployment.status === "live" && !deployment.current) {
    return (
      <Badge tone="neutral" icon="check">
        Succeeded
      </Badge>
    );
  }
  return (
    <Badge tone={s.tone} icon={deployment.status === "queued" ? "clock" : undefined}>
      {s.label}
    </Badge>
  );
}

export function durationMs(d: Pick<DeploymentDto, "startedAt" | "finishedAt">, now = Date.now()): number | null {
  if (!d.startedAt) return null;
  return (d.finishedAt ? Date.parse(d.finishedAt) : now) - Date.parse(d.startedAt);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export const TRIGGER_LABEL: Record<DeploymentDto["trigger"], string> = {
  manual: "Manual",
  webhook: "Push",
  rollback: "Rollback",
  env_change: "Env change",
  restore: "Server rebuild",
};
