import { asc, desc, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { ENV_KEY_RE, looksSecret, type ApiTokenScope } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { COMPOSE_PROJECT_LABEL, containerLogTail, docker, invalidateContainerCache, listAllContainers, SYSTEM_LABEL } from "../../lib/docker";
import { planCleanup, runCleanup } from "../cleanup/service";
import { readLogEvents, maskText } from "../deploy/log";
import { deployQueue } from "../deploy/queue";
import { containerDto, secretValuesFor } from "../docker/routes";
import { listVars, replaceVars, attachedGroupIds } from "../env/service";
import { hostSampler } from "../host/sampler";
import { openAlerts } from "../metrics/store";
import { serverInfo } from "../overview/routes";
import { currentLive, deploymentDto, getProject, latestDeployment, localImageRefs, projectDtos } from "../projects/service";

export interface ToolContext {
  req: FastifyRequest;
  tokenName: string;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  scope: ApiTokenScope;
  input: S;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

const tool = <S extends z.ZodType>(t: Tool<S>) => t as unknown as Tool;

const projectArg = z.string().min(1).describe("Project name, slug or id");
const containerArg = z.string().min(1).describe("Container name or id");

function findProject(ref: string) {
  const all = db.select().from(projects).all();
  const byName = all.find((p) => p.name.toLowerCase() === ref.toLowerCase());
  return byName ?? getProject(ref);
}

async function findContainer(ref: string) {
  const list = await listAllContainers(true);
  const c = list.find((x) => x.Id === ref || x.Id.startsWith(ref) || (x.Names ?? []).some((n) => n.replace(/^\//, "") === ref));
  if (!c) throw new Error(`Container "${ref}" not found`);
  return c;
}

function bySlug() {
  return new Map(db.select({ id: projects.id, name: projects.name, slug: projects.slug }).from(projects).all().map((p) => [p.slug, p]));
}

function mcpAudit(ctx: ToolContext, action: string, targetType?: string, targetId?: string, meta: Record<string, unknown> = {}) {
  audit(ctx.req, { action, targetType, targetId, userId: null, meta: { ...meta, via: "mcp", token: ctx.tokenName } });
}

export const TOOLS: Tool[] = [
  // ───────────── read ─────────────
  tool({
    name: "list_projects",
    title: "List projects",
    description: "All projects with health (live / deploying / failed / partial / stopped), running containers, branch and the deployed commit.",
    scope: "read",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    run: async () =>
      (await projectDtos(db.select().from(projects).orderBy(asc(projects.name)).all())).map((p) => ({
        name: p.name,
        slug: p.slug,
        health: p.health,
        running: `${p.servicesRunning}/${p.servicesTotal}`,
        branch: p.branch,
        commit: p.shortSha,
        lastDeployAt: p.lastDeployAt,
        autoDeploy: p.autoDeploy,
        repo: p.repoWebUrl ?? p.repoUrl,
      })),
  }),
  tool({
    name: "get_project",
    title: "Get project",
    description: "Project configuration, its services/containers and the 5 most recent deployments.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      const p = findProject(project);
      const [dto] = await projectDtos([p]);
      const images = await localImageRefs().catch(() => null);
      const live = currentLive(p.id)?.id ?? null;
      const recent = db.select().from(deployments).where(eq(deployments.projectId, p.id)).orderBy(desc(deployments.queuedAt)).limit(5).all();
      return {
        ...dto,
        deployKeyPublic: undefined,
        recentDeployments: recent.map((d) => deploymentDto(d, live, images)),
      };
    },
  }),
  tool({
    name: "list_deployments",
    title: "List deployments",
    description: "Deployment history of a project, newest first: status, commit, trigger, timing, whether it can be rolled back to.",
    scope: "read",
    input: z.object({ project: projectArg, limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true },
    run: async ({ project, limit }) => {
      const p = findProject(project);
      const live = currentLive(p.id)?.id ?? null;
      const images = await localImageRefs().catch(() => null);
      return db
        .select()
        .from(deployments)
        .where(eq(deployments.projectId, p.id))
        .orderBy(desc(deployments.queuedAt))
        .limit(limit)
        .all()
        .map((d) => deploymentDto(d, live, images));
    },
  }),
  tool({
    name: "get_deployment_log",
    title: "Get deployment log",
    description: "Build/deploy log of a deployment (steps, command output, failure reason). Secret values are already masked.",
    scope: "read",
    input: z.object({ deploymentId: z.string().min(1), tail: z.number().int().min(1).max(2000).default(200).describe("Last N lines") }),
    annotations: { readOnlyHint: true },
    run: async ({ deploymentId, tail }) => {
      const d = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      if (!d) throw new Error("Deployment not found");
      const lines = readLogEvents(d.logPath).map((e) => {
        const t = new Date(e.t).toISOString().slice(11, 19);
        if (e.type === "line") return `${t} ${e.stream === "err" ? "!" : e.stream === "info" ? "»" : " "} ${e.text}`;
        if (e.type === "step") return `${t} == ${e.step} ${e.phase === "start" ? "started" : e.ok ? `ok (${Math.round(e.durationMs / 1000)}s)` : "FAILED"}`;
        return `${t} == status: ${e.status}`;
      });
      return { status: d.status, failedStep: d.failedStep, commit: d.commitSha?.slice(0, 7) ?? null, log: lines.slice(-tail).join("\n") };
    },
  }),
  tool({
    name: "list_containers",
    title: "List containers",
    description: "Containers with state, health, image, ports, live CPU/RAM and restart count. Optionally only one project's.",
    scope: "read",
    input: z.object({ project: projectArg.optional() }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      let list = await listAllContainers(true);
      if (project) {
        const p = findProject(project);
        list = list.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === p.slug);
      }
      const map = bySlug();
      return list.map((c) => {
        const d = containerDto(c, map);
        return {
          id: d.id.slice(0, 12),
          name: d.name,
          project: d.project?.name ?? d.composeProject,
          service: d.service,
          state: d.state,
          status: d.status,
          health: d.health,
          image: d.image,
          ports: d.ports.map((x) => (x.public ? `${x.public}->${x.private}/${x.type}` : `${x.private}/${x.type}`)),
          cpuPct: d.cpuPct,
          memMB: d.memUsage !== null ? Math.round(d.memUsage / 1048576) : null,
          restarts: d.restartCount,
          protected: d.protected,
        };
      });
    },
  }),
  tool({
    name: "get_container_logs",
    title: "Get container logs",
    description: "Recent stdout/stderr of a container. Values of known secrets are masked.",
    scope: "read",
    input: z.object({ container: containerArg, tail: z.number().int().min(1).max(2000).default(200) }),
    annotations: { readOnlyHint: true },
    run: async ({ container, tail }) => {
      const c = await findContainer(container);
      const info = await docker.getContainer(c.Id).inspect();
      const secrets = secretValuesFor(info);
      const lines = await containerLogTail(c.Id, tail);
      return { container: info.Name.replace(/^\//, ""), state: info.State.Status, logs: lines.map((l) => maskText(l, secrets)).join("\n") };
    },
  }),
  tool({
    name: "get_server_status",
    title: "Get server status",
    description: "Host info and current CPU, memory, disk, network, plus open alerts (disk > 85%, RAM > 90%).",
    scope: "read",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    run: async () => {
      const k = hostSampler.kpi();
      const gb = (b: number) => Math.round((b / 1024 ** 3) * 10) / 10;
      return {
        server: serverInfo(),
        cpu: k && { pct: k.cpu.pct, load: k.cpu.load },
        memory: k && { usedGB: gb(k.mem.used), totalGB: gb(k.mem.total), pct: Math.round((k.mem.used / k.mem.total) * 100) },
        disk: k && { usedGB: gb(k.disk.used), totalGB: gb(k.disk.total), pct: Math.round((k.disk.used / k.disk.total) * 100) },
        network: k && { rxKBps: Math.round(k.net.rxBps / 1024), txKBps: Math.round(k.net.txBps / 1024) },
        alerts: openAlerts(),
      };
    },
  }),
  tool({
    name: "list_env_vars",
    title: "List environment variables",
    description: "Variable names of a project (and attached groups) with secret flags. Secret values are never returned.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      const p = findProject(project);
      const show = (v: { key: string; value: string; isSecret: boolean }) => ({ key: v.key, secret: v.isSecret, value: v.isSecret ? "••••••" : v.value });
      return {
        project: listVars({ projectId: p.id }).map(show),
        groups: attachedGroupIds(p.id).map((gid) => ({ groupId: gid, vars: listVars({ envGroupId: gid }).map(show) })),
      };
    },
  }),
  tool({
    name: "cleanup_dry_run",
    title: "Preview cleanup",
    description: "What the cleanup policy would remove right now (images, rollback snapshots, stopped containers, build cache) and the space freed. Removes nothing.",
    scope: "read",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    run: async () => {
      const plan = await planCleanup();
      return { items: plan.items.map((i) => ({ kind: i.kind, item: i.label, reason: i.reason, mb: Math.round(i.bytes / 1048576) })), totalMB: Math.round(plan.totalBytes / 1048576) };
    },
  }),

  // ───────────── deploy ─────────────
  tool({
    name: "deploy_project",
    title: "Deploy project",
    description: "Queue a deploy. mode 'latest' pulls the newest commit of the branch; 'redeploy' rebuilds the current commit. Returns the deployment id (poll list_deployments / get_deployment_log).",
    scope: "deploy",
    input: z.object({ project: projectArg, mode: z.enum(["latest", "redeploy"]).default("latest") }),
    annotations: { destructiveHint: false, idempotentHint: false },
    run: async ({ project, mode }, ctx) => {
      const p = findProject(project);
      let commitSha: string | null = null;
      if (mode === "redeploy") {
        commitSha = currentLive(p.id)?.commitSha ?? latestDeployment(p.id)?.commitSha ?? null;
        if (!commitSha) throw new Error("Nothing deployed yet; use mode 'latest'");
      }
      const d = deployQueue.enqueue({ projectId: p.id, trigger: "manual", mode, commitSha });
      mcpAudit(ctx, "deploy", "project", p.id, { mode, deploymentId: d.id });
      return { deploymentId: d.id, status: d.status, project: p.name, mode };
    },
  }),
  tool({
    name: "rollback_project",
    title: "Roll back project",
    description: "Roll back to a previous successful deployment: restarts its snapshot images with the env it had, without rebuilding.",
    scope: "deploy",
    input: z.object({ project: projectArg, deploymentId: z.string().min(1).describe("A deployment with status 'live' from list_deployments") }),
    annotations: { destructiveHint: true },
    run: async ({ project, deploymentId }, ctx) => {
      const p = findProject(project);
      const t = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      if (!t || t.projectId !== p.id) throw new Error("Deployment not found in this project");
      if (t.status !== "live" || !t.envResolvedEnc || !t.commitSha) throw new Error("Only successful deployments can be rolled back to");
      const d = deployQueue.enqueue({
        projectId: p.id,
        trigger: "rollback",
        mode: "rollback",
        commitSha: t.commitSha,
        commitMessage: t.commitMessage,
        commitAuthor: t.commitAuthor,
        rollbackOfId: t.id,
      });
      mcpAudit(ctx, "rollback", "project", p.id, { to: t.id });
      return { deploymentId: d.id, rollingBackTo: t.commitSha.slice(0, 7) };
    },
  }),
  tool({
    name: "cancel_deployment",
    title: "Cancel deployment",
    description: "Cancel a queued or running deployment.",
    scope: "deploy",
    input: z.object({ deploymentId: z.string().min(1) }),
    annotations: { destructiveHint: true },
    run: async ({ deploymentId }, ctx) => {
      const d = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      if (!d) throw new Error("Deployment not found");
      if (!deployQueue.cancel(d.id)) throw new Error(`Deployment is ${d.status}; nothing to cancel`);
      mcpAudit(ctx, "deploy.cancel", "project", d.projectId, { deploymentId });
      return { cancelled: true };
    },
  }),
  tool({
    name: "project_action",
    title: "Start / stop / restart project",
    description: "Start, stop or restart all containers of a project (no rebuild).",
    scope: "deploy",
    input: z.object({ project: projectArg, action: z.enum(["start", "stop", "restart"]) }),
    annotations: { destructiveHint: true },
    run: async ({ project, action }, ctx) => {
      const p = findProject(project);
      const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${p.slug}`] } });
      const results = await Promise.allSettled(
        list.map((c) => {
          const ctr = docker.getContainer(c.Id);
          if (action === "stop") return c.State === "running" ? ctr.stop({ t: 10 }) : Promise.resolve();
          if (action === "start") return c.State !== "running" ? ctr.start() : Promise.resolve();
          return ctr.restart({ t: 10 });
        }),
      );
      invalidateContainerCache();
      const failed = results.filter((r) => r.status === "rejected").length;
      mcpAudit(ctx, `project.${action}`, "project", p.id, { containers: list.length, failed });
      return { containers: list.length, failed };
    },
  }),
  tool({
    name: "container_action",
    title: "Start / stop / restart container",
    description: "Start, stop or restart one container. The panel's own containers can only be restarted.",
    scope: "deploy",
    input: z.object({ container: containerArg, action: z.enum(["start", "stop", "restart"]) }),
    annotations: { destructiveHint: true },
    run: async ({ container, action }, ctx) => {
      const c = await findContainer(container);
      if (c.Labels?.[SYSTEM_LABEL] === "system" && action !== "restart") throw new Error("The panel's own containers can only be restarted");
      const ctr = docker.getContainer(c.Id);
      try {
        if (action === "start") await ctr.start();
        else if (action === "stop") await ctr.stop({ t: 10 });
        else await ctr.restart({ t: 10 });
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 304) throw err;
      }
      invalidateContainerCache();
      const name = (c.Names?.[0] ?? c.Id).replace(/^\//, "");
      mcpAudit(ctx, `container.${action}`, "container", c.Id.slice(0, 12), { name });
      return { container: name, action, ok: true };
    },
  }),

  // ───────────── admin ─────────────
  tool({
    name: "set_env_vars",
    title: "Set environment variables",
    description:
      "Add or update a project's variables and/or remove some; other variables are kept. Takes effect on the next deploy, or immediately with redeploy=true. Names that look like secrets are stored as secrets unless isSecret is given.",
    scope: "admin",
    input: z.object({
      project: projectArg,
      set: z
        .array(z.object({ key: z.string().regex(ENV_KEY_RE), value: z.string().max(64 * 1024), isSecret: z.boolean().optional() }))
        .max(200)
        .default([]),
      remove: z.array(z.string().regex(ENV_KEY_RE)).max(200).default([]),
      redeploy: z.boolean().default(false),
    }),
    annotations: { destructiveHint: true },
    run: async ({ project, set, remove, redeploy }, ctx) => {
      const p = findProject(project);
      const current = new Map(listVars({ projectId: p.id }).map((v) => [v.key, { key: v.key, value: v.value, isSecret: v.isSecret }]));
      for (const k of remove) current.delete(k);
      for (const v of set) current.set(v.key, { key: v.key, value: v.value, isSecret: v.isSecret ?? current.get(v.key)?.isSecret ?? looksSecret(v.key) });
      const { versionId, summary } = replaceVars({ projectId: p.id }, [...current.values()]);
      mcpAudit(ctx, "env.update", "project", p.id, { ...summary, versionId });
      let deploymentId: string | null = null;
      if (redeploy) {
        const sha = currentLive(p.id)?.commitSha ?? latestDeployment(p.id)?.commitSha ?? null;
        deploymentId = deployQueue.enqueue({ projectId: p.id, trigger: "env_change", mode: sha ? "redeploy" : "latest", commitSha: sha }).id;
      }
      return { changed: summary, deploymentId };
    },
  }),
  tool({
    name: "run_cleanup",
    title: "Run cleanup",
    description: "Run the saved cleanup policy now (never removes volumes or the panel's own containers/images). Call cleanup_dry_run first to see what it removes.",
    scope: "admin",
    input: z.object({}),
    annotations: { destructiveHint: true },
    run: async (_args, ctx) => {
      const r = await runCleanup("manual");
      mcpAudit(ctx, "cleanup.run", undefined, undefined, { removed: r?.removed.length ?? 0, bytes: r?.bytesReclaimed ?? 0 });
      return { removed: r?.removed ?? [], freedMB: Math.round((r?.bytesReclaimed ?? 0) / 1048576), errors: r?.errors ?? [] };
    },
  }),
];
