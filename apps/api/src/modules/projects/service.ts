import { and, desc, eq, or } from "drizzle-orm";
import type Docker from "dockerode";
import { repoWebUrl, type DeploymentDto, type ProjectDto, type ProjectHealth, type ServiceState } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, projects } from "../../db/schema";
import { COMPOSE_SERVICE_LABEL, containersOfProject, dockerOf, listAllContainers } from "../../lib/docker";
import { HttpError } from "../../lib/errors";
import { LOCAL_SERVER_ID } from "../../nodes/registry";
import { containerStats } from "../docker/stats";

export type ProjectRow = typeof projects.$inferSelect;
export type DeploymentRow = typeof deployments.$inferSelect;

export function getProject(idOrSlug: string): ProjectRow {
  const row = db
    .select()
    .from(projects)
    .where(or(eq(projects.id, idOrSlug), eq(projects.slug, idOrSlug)))
    .get();
  if (!row) throw new HttpError(404, "not_found", "Project not found");
  return row;
}

export function currentLive(projectId: string): DeploymentRow | undefined {
  return db
    .select()
    .from(deployments)
    .where(and(eq(deployments.projectId, projectId), eq(deployments.status, "live")))
    .orderBy(desc(deployments.finishedAt))
    .get();
}

export function latestDeployment(projectId: string): DeploymentRow | undefined {
  return db
    .select()
    .from(deployments)
    .where(eq(deployments.projectId, projectId))
    .orderBy(desc(deployments.queuedAt), desc(deployments.id))
    .get();
}

/** Image refs (repo:tag) present on a server; used to decide whether a rollback is possible. */
export async function localImageRefs(serverId: string): Promise<Set<string>> {
  const images = await dockerOf(serverId).listImages();
  return new Set(images.flatMap((i) => i.RepoTags ?? []));
}

export function deploymentDto(row: DeploymentRow, currentId: string | null, images: Set<string> | null): DeploymentDto {
  const tags = Object.values(row.imageTags ?? {});
  const current = row.id === currentId;
  return {
    id: row.id,
    projectId: row.projectId,
    commitSha: row.commitSha,
    commitMessage: row.commitMessage,
    commitAuthor: row.commitAuthor,
    trigger: row.trigger,
    mode: row.mode,
    status: row.status,
    failedStep: (row.failedStep as DeploymentDto["failedStep"]) ?? null,
    rollbackOfId: row.rollbackOfId,
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    current,
    canRollback:
      row.status === "live" &&
      !current &&
      !!row.envResolvedEnc &&
      !!row.commitSha &&
      (images === null || tags.every((t) => images.has(t))),
  };
}

function isDoneOneOff(c: Docker.ContainerInfo) {
  return c.State === "exited" && /^Exited \(0\)/.test(c.Status);
}

function services(containers: Docker.ContainerInfo[]): ServiceState[] {
  return containers
    .map((c) => ({
      service: c.Labels?.[COMPOSE_SERVICE_LABEL] ?? "?",
      containerId: c.Id,
      name: (c.Names?.[0] ?? "").replace(/^\//, ""),
      state: c.State,
      status: c.Status,
      image: c.Image,
    }))
    .sort((a, b) => a.service.localeCompare(b.service));
}

export function computeHealth(latest: DeploymentRow | undefined, containers: Docker.ContainerInfo[]) {
  const relevant = containers.filter((c) => !isDoneOneOff(c));
  const running = relevant.filter((c) => c.State === "running").length;
  const total = relevant.length;
  let health: ProjectHealth;
  if (latest && ["queued", "building", "deploying"].includes(latest.status)) health = "building";
  else if (latest?.status === "failed") health = "failed";
  else if (!total) health = latest ? "stopped" : "new";
  else if (running === total) health = "live";
  else if (running === 0) health = "stopped";
  else health = "partial";
  return { health, running, total };
}

export async function projectDtos(rows: ProjectRow[]): Promise<ProjectDto[]> {
  // Containers and images of every server that hosts one of these projects (one Docker call each).
  const serverIds = [...new Set(rows.map((p) => p.serverId))];
  const perServer = new Map(
    await Promise.all(
      serverIds.map(
        async (id) =>
          [
            id,
            await Promise.all([
              // Local Docker down = a real error (as before). A remote server offline = status "unknown".
              id === LOCAL_SERVER_ID ? listAllContainers(id) : listAllContainers(id).catch(() => null),
              localImageRefs(id).catch(() => null),
            ]),
          ] as const,
      ),
    ),
  );
  return rows.map((p) => {
    const [all, images] = perServer.get(p.serverId)!;
    const latest = latestDeployment(p.id);
    const live = currentLive(p.id);
    const containers = all ? containersOfProject(all, p.slug) : [];
    const h = all ? computeHealth(latest, containers) : { health: "unknown" as const, running: 0, total: 0 };
    const shown = live ?? latest;
    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      serverId: p.serverId,
      health: h.health,
      servicesRunning: h.running,
      servicesTotal: h.total,
      branch: p.branch,
      shortSha: shown?.commitSha?.slice(0, 7) ?? null,
      lastDeployAt: (latest?.finishedAt ?? latest?.queuedAt)?.toISOString() ?? null,
      cpuPct: containerStats.for(p.serverId).projectCpu(p.slug).pct,
      cpuSpark: containerStats.for(p.serverId).projectCpu(p.slug).spark,
      repoUrl: p.repoUrl,
      repoWebUrl: repoWebUrl(p.repoUrl),
      composePath: p.composePath,
      rootDir: p.rootDir,
      authType: p.authType,
      deployKeyPublic: p.deployKeyPublic,
      autoDeploy: p.autoDeploy,
      cancelQueuedOnNewTrigger: p.cancelQueuedOnNewTrigger,
      healthTimeoutSec: p.healthTimeoutSec,
      createdAt: p.createdAt.toISOString(),
      latestDeployment: latest ? deploymentDto(latest, live?.id ?? null, images) : null,
      services: services(containers),
    };
  });
}

export async function projectDto(row: ProjectRow): Promise<ProjectDto> {
  return (await projectDtos([row]))[0]!;
}
