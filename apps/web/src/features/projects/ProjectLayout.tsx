import { useState } from "react";
import { Link, Outlet, useNavigate, useOutletContext, useParams } from "react-router";
import type { ProjectDto } from "@panel/shared";
import type { ApiError } from "../../api/client";
import { useDeploy, useProject, useProjectAction } from "../../api/hooks";
import { ServerScope } from "../../api/server-scope";
import { useServers } from "../../api/servers";
import { StatusDot } from "../../layout/Sidebar";
import { formatRelative } from "../../lib/format";
import { SplitButton } from "../../ui/Controls";
import { Callout, Skeleton } from "../../ui/Feedback";
import { Icon } from "../../ui/Icon";
import { ConfirmDialog } from "../../ui/Modal";
import { Tabs } from "../../ui/Tabs";
import { useToast } from "../../ui/Toast";
import { NotFoundPage } from "../placeholder/PlaceholderPage";
import { HealthBadge } from "./status";

export const PROJECT_TABS = [
  { path: "", label: "Overview" },
  { path: "deploys", label: "Deploys" },
  { path: "containers", label: "Containers" },
  { path: "environment", label: "Environment" },
  { path: "logs", label: "Logs" },
  { path: "metrics", label: "Metrics" },
  { path: "domains", label: "Domains" },
  { path: "backups", label: "Backups" },
  { path: "settings", label: "Settings" },
];

export function useProjectContext() {
  return useOutletContext<{ project: ProjectDto }>();
}

/** Deploy / redeploy / restart / stop with toasts; shared by the header and the command palette. */
export function useProjectCommands(project: Pick<ProjectDto, "id" | "slug" | "name"> | undefined) {
  const deploy = useDeploy();
  const action = useProjectAction();
  const { toast } = useToast();
  const navigate = useNavigate();
  const fail = (err: ApiError) => toast(err.message, "error");

  return {
    deploying: deploy.isPending,
    busy: action.isPending,
    deploy: (mode: "latest" | "redeploy") =>
      project &&
      deploy.mutate(
        { projectId: project.id, mode },
        {
          onSuccess: (d) => {
            toast(`${mode === "latest" ? "Deploy" : "Redeploy"} of ${project.name} queued`);
            navigate(`/projects/${project.slug}/deploys/${d.id}`);
          },
          onError: fail,
        },
      ),
    action: (a: "restart" | "stop" | "start") =>
      project &&
      action.mutate(
        { projectId: project.id, action: a },
        { onSuccess: () => toast(`${project.name}: ${a} done`), onError: fail },
      ),
  };
}

export function ProjectLayout() {
  const { slug } = useParams();
  const { data: project, isPending, error } = useProject(slug);
  const cmd = useProjectCommands(project);
  const [confirmStop, setConfirmStop] = useState(false);
  const servers = useServers();
  const server = servers.data?.find((s) => s.id === project?.serverId);
  const showServer = (servers.data?.length ?? 0) > 1;

  if (isPending) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-12 w-72" />
        <Skeleton className="h-10" />
        <Skeleton className="h-64" />
      </div>
    );
  }
  if (error && (error as ApiError).status === 404) return <NotFoundPage />;
  if (!project) {
    return (
      <Callout tone="warn">
        <Icon name="alert" className="mt-0.5 shrink-0" /> Could not load project.
      </Callout>
    );
  }

  const live = project.latestDeployment;
  const base = `/projects/${project.slug}`;

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3.5">
            <h1 className="truncate text-[40px] leading-tight font-semibold tracking-[-0.02em]">{project.name}</h1>
            <HealthBadge project={project} />
            {server && showServer && (
              <Link
                to={`/servers/${server.id}`}
                className="inline-flex h-6 items-center gap-1.5 rounded-xs border-[1.5px] border-line-soft px-2 text-xs text-fg no-underline hover:border-line"
                title={`Runs on ${server.name}`}
              >
                <StatusDot status={server.status} />
                <Icon name="server" size={12} /> {server.name}
              </Link>
            )}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-muted">
            {project.repoWebUrl ? (
              <a href={project.repoWebUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent">
                {project.repoWebUrl.replace(/^https:\/\//, "")} <Icon name="external" size={11} />
              </a>
            ) : (
              <span>{project.repoUrl}</span>
            )}
            <span className="inline-flex items-center gap-1">
              <Icon name="branch" size={12} /> {project.branch}
            </span>
            {live?.commitSha && (
              <span className="max-w-[360px] truncate">
                {live.commitSha.slice(0, 7)} {live.commitMessage && `“${live.commitMessage}”`}
              </span>
            )}
            {project.lastDeployAt && <span>deployed {formatRelative(project.lastDeployAt)}</span>}
          </div>
        </div>
        <SplitButton
          label="Deploy"
          icon="rocket"
          menuLabel="More deploy actions"
          loading={cmd.deploying}
          onClick={() => cmd.deploy("latest")}
          actions={[
            { label: "Deploy latest commit", icon: "rocket", onSelect: () => cmd.deploy("latest") },
            { label: "Redeploy (no pull)", icon: "refresh", onSelect: () => cmd.deploy("redeploy"), disabled: !live },
            { label: "Restart all", icon: "refresh", onSelect: () => cmd.action("restart"), separatorBefore: true, disabled: !project.servicesTotal },
            { label: "Start all", icon: "play", onSelect: () => cmd.action("start"), disabled: !project.servicesTotal },
            { label: "Stop all", icon: "stop", danger: true, onSelect: () => setConfirmStop(true), disabled: !project.servicesRunning },
          ]}
        />
      </div>

      {server && server.transport !== "local" && server.status !== "online" && (
        <div className="mt-6">
          <Callout tone="warn">
            <Icon name="alert" className="mt-0.5 shrink-0" />
            <span>
              Server <Link to={`/servers/${server.id}`}>{server.name}</Link> is unreachable
              {server.lastSeenAt ? ` since ${formatRelative(server.lastSeenAt)}` : ""}
              {server.statusMessage ? `: ${server.statusMessage}` : "."} The project keeps running there; deploys and live data resume when it's back.
            </span>
          </Callout>
        </div>
      )}

      <div className="mt-7">
        <Tabs label="Project" items={PROJECT_TABS.map((t) => ({ label: t.label, to: t.path ? `${base}/${t.path}` : base, end: !t.path }))} />
      </div>

      <div className="mt-8">
        <ServerScope serverId={project.serverId}>
          <Outlet context={{ project }} />
        </ServerScope>
      </div>

      <ConfirmDialog
        open={confirmStop}
        onOpenChange={setConfirmStop}
        title={`Stop all services of ${project.name}?`}
        description="Containers are stopped, not removed. Start them again from this menu or by deploying."
        confirmLabel="Stop all"
        loading={cmd.busy}
        onConfirm={() => {
          cmd.action("stop");
          setConfirmStop(false);
        }}
      />
    </>
  );
}
