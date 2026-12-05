import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { DeploymentDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useCancelDeployment, useDeployment, useDeployments, useRollback } from "../../api/hooks";
import { useDeployLog } from "../../api/ws";
import { formatRelative } from "../../lib/format";
import { Badge } from "../../ui/Badge";
import { Button, buttonClass } from "../../ui/Button";
import { Section } from "../../ui/Controls";
import { EmptyState, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { Modal } from "../../ui/Modal";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/Table";
import { useToast } from "../../ui/Toast";
import { DeployLogView, StepTimeline } from "./DeployLogView";
import { useProjectContext } from "./ProjectLayout";
import { ExposureWarnings } from "../docker/Exposure";
import { DeployStatusBadge, durationMs, formatDuration, TRIGGER_LABEL } from "./status";

const isActive = (d: DeploymentDto) => ["queued", "building", "deploying"].includes(d.status);

export function ProjectOverviewTab() {
  const { project } = useProjectContext();
  const d = project.latestDeployment;
  const base = `/projects/${project.slug}`;

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        <ExposureWarnings project={project.slug} className="mb-8" />
        <Section
          title="Latest deploy"
          aside={
            <Link to={`${base}/deploys`} className="text-[13px] text-accent">
              All deploys →
            </Link>
          }
        >
          {d ? (
            <Link to={`${base}/deploys/${d.id}`} className="block border-strong p-5 text-fg no-underline transition-shadow hover:shadow-hard">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <DeployStatusBadge deployment={d} />
                <span className="font-mono text-xs text-muted">
                  {TRIGGER_LABEL[d.trigger]} · {formatRelative(d.finishedAt ?? d.queuedAt)} · {formatDuration(durationMs(d))}
                </span>
              </div>
              <div className="mt-3 truncate">
                <span className="font-mono text-[13px]">{d.commitSha?.slice(0, 7) ?? "…"}</span>{" "}
                <span className="font-medium">{d.commitMessage ?? "Fetching commit…"}</span>
              </div>
              {d.commitAuthor && <div className="mt-1 text-[13px] text-muted">by {d.commitAuthor}</div>}
              {d.failedStep && <div className="mt-2 text-[13px] text-failed-fg">Failed at step “{d.failedStep}”. Open the log for details.</div>}
            </Link>
          ) : (
            <EmptyState title="This project has not been deployed yet." />
          )}
        </Section>

        <Section title="Services" description="Containers of this compose project">
          {project.services.length ? (
            <Table>
              <THead>
                <tr>
                  <TH>Service</TH>
                  <TH>Container</TH>
                  <TH>State</TH>
                  <TH>Image</TH>
                </tr>
              </THead>
              <TBody>
                {project.services.map((s) => (
                  <TR key={s.containerId}>
                    <TD className="font-medium">{s.service}</TD>
                    <TD className="font-mono">{s.name}</TD>
                    <TD>
                      <Badge tone={s.state === "running" ? (s.status.includes("unhealthy") ? "failed" : "live") : s.state === "restarting" ? "building" : "stopped"}>
                        {s.state === "running" ? (s.status.includes("(healthy)") ? "Healthy" : s.status.includes("unhealthy") ? "Unhealthy" : "Running") : s.state}
                      </Badge>{" "}
                      <span className="font-mono text-xs text-muted">{s.status.replace(/\s*\((un)?healthy\)/, "")}</span>
                    </TD>
                    <TD className="max-w-[280px] truncate font-mono text-muted">{s.image}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          ) : (
            <EmptyState title="No containers yet. Deploy to start the services." />
          )}
        </Section>
      </div>

      <aside className="space-y-4">
        <div className="border-strong">
          <div className="border-b border-line-soft px-4 py-3 label-mono">Configuration</div>
          <dl className="divide-y divide-line-soft text-[13px]">
            {[
              ["Branch", project.branch],
              ["Root dir", project.rootDir],
              ["Compose", project.composePath],
              ["Access", project.authType === "deploy_key" ? "Deploy key" : project.authType === "github_token" ? "GitHub token" : "Public"],
              ["Auto-deploy", project.autoDeploy ? "On push" : "Off"],
              ["Health timeout", `${project.healthTimeoutSec}s`],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 px-4 py-2.5">
                <dt className="text-muted">{k}</dt>
                <dd className="truncate font-mono">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
        <Link to={`${base}/settings`} className={buttonClass("secondary", "md", "w-full")}>
          Project settings
        </Link>
      </aside>
    </div>
  );
}

export function DeploysTab() {
  const { project } = useProjectContext();
  const { data, isPending } = useDeployments(project.id);
  const navigate = useNavigate();
  const [rollbackTo, setRollbackTo] = useState<DeploymentDto | null>(null);
  const cancel = useCancelDeployment();
  const { toast } = useToast();
  const base = `/projects/${project.slug}`;

  if (isPending) return <Skeleton className="h-64" />;
  if (!data?.length) return <EmptyState title="No deploys yet. Use Deploy to ship the latest commit." />;

  return (
    <>
      <Table>
        <THead>
          <tr>
            <TH>Status</TH>
            <TH>Commit</TH>
            <TH>Trigger</TH>
            <TH>Started</TH>
            <TH className="text-right">Duration</TH>
            <TH className="text-right">
              <span className="sr-only">Actions</span>
            </TH>
          </tr>
        </THead>
        <TBody>
          {data.map((d) => (
            <TR key={d.id} className="cursor-pointer" onClick={() => navigate(`${base}/deploys/${d.id}`)}>
              <TD>
                <DeployStatusBadge deployment={d} />
              </TD>
              <TD className="max-w-[420px]">
                <div className="truncate">
                  <span className="font-mono">{d.commitSha?.slice(0, 7) ?? "—"}</span>{" "}
                  <span>{d.commitMessage ?? (d.mode === "latest" ? "latest commit" : "")}</span>
                </div>
                {d.commitAuthor && <div className="truncate text-xs text-muted">{d.commitAuthor}</div>}
              </TD>
              <TD className="text-muted">{TRIGGER_LABEL[d.trigger]}</TD>
              <TD className="font-mono text-muted tnum">{formatRelative(d.startedAt ?? d.queuedAt)}</TD>
              <TD className="text-right font-mono tnum">{formatDuration(durationMs(d))}</TD>
              <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                <div className="inline-flex gap-1.5">
                  {isActive(d) && (
                    <Button size="sm" onClick={() => cancel.mutate(d.id, { onError: (e) => toast(e.message, "error") })}>
                      Cancel
                    </Button>
                  )}
                  {d.canRollback && (
                    <Button size="sm" icon="undo" onClick={() => setRollbackTo(d)}>
                      Rollback to this
                    </Button>
                  )}
                </div>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
      <RollbackDialog projectId={project.id} slug={project.slug} target={rollbackTo} onClose={() => setRollbackTo(null)} />
    </>
  );
}

function RollbackDialog({ projectId, slug, target, onClose }: { projectId: string; slug: string; target: DeploymentDto | null; onClose: () => void }) {
  const rollback = useRollback();
  const navigate = useNavigate();
  const { toast } = useToast();
  return (
    <Modal
      open={!!target}
      onOpenChange={(o) => !o && onClose()}
      title="Roll back to this deploy?"
      description={
        target && (
          <>
            Restarts services from the snapshot images of <span className="font-mono">{target.commitSha?.slice(0, 7)}</span> with the env that was
            live then. No rebuild.
          </>
        )
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon="undo"
            loading={rollback.isPending}
            onClick={() =>
              target &&
              rollback.mutate(
                { projectId, deploymentId: target.id },
                {
                  onSuccess: (d) => {
                    onClose();
                    navigate(`/projects/${slug}/deploys/${d.id}`);
                  },
                  onError: (e: ApiError) => toast(e.message, "error"),
                },
              )
            }
          >
            Roll back
          </Button>
        </>
      }
    />
  );
}

export function DeployDetailPage() {
  const { project } = useProjectContext();
  const { deployId } = useParams();
  const { data: d } = useDeployment(deployId);
  const { events } = useDeployLog(deployId);
  const cancel = useCancelDeployment();
  const [rollbackTo, setRollbackTo] = useState<DeploymentDto | null>(null);
  const { toast } = useToast();
  const final = !!d && !isActive(d);

  return (
    <>
      <Link to={`/projects/${project.slug}/deploys`} className="inline-flex items-center gap-1 text-[13px] text-muted no-underline hover:text-fg">
        <Icon name="chevronLeft" size={14} /> All deploys
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            {d ? <DeployStatusBadge deployment={d} /> : <Skeleton className="h-6 w-20" />}
            <h2 className="truncate text-[22px] font-semibold">
              {d?.commitMessage ?? (d?.mode === "rollback" ? "Rollback" : "Deploy")}
            </h2>
          </div>
          {d && (
            <div className="mt-1.5 font-mono text-xs text-muted">
              {d.commitSha?.slice(0, 7) ?? "resolving commit…"} · {TRIGGER_LABEL[d.trigger]}
              {d.commitAuthor && ` · ${d.commitAuthor}`} · {formatRelative(d.startedAt ?? d.queuedAt)} · {formatDuration(durationMs(d))}
            </div>
          )}
        </div>
        <div className="flex gap-2">
          {d && isActive(d) && (
            <Button icon="x" loading={cancel.isPending} onClick={() => cancel.mutate(d.id, { onError: (e) => toast(e.message, "error") })}>
              Cancel deploy
            </Button>
          )}
          {d?.canRollback && (
            <Button icon="undo" onClick={() => setRollbackTo(d)}>
              Rollback to this
            </Button>
          )}
        </div>
      </div>
      <div className="mt-6">
        <StepTimeline events={events} final={final} />
      </div>
      <div className="mt-6">
        <DeployLogView events={events} filename={`${project.slug}-${deployId}.log`} />
      </div>
      <RollbackDialog projectId={project.id} slug={project.slug} target={rollbackTo} onClose={() => setRollbackTo(null)} />
    </>
  );
}
