import { asc, desc, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { domainOptionsSchema, ENV_KEY_RE, looksSecret, S3_DOMAIN_PRESET, type ApiTokenScope, type DomainDto } from "@panel/shared";
import { db } from "../../db/client";
import { deployments, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { COMPOSE_PROJECT_LABEL, containerLogTail, dockerOf, invalidateContainerCache, listAllContainers, SYSTEM_LABEL } from "../../lib/docker";
import { LOCAL_SERVER_ID } from "../../nodes/registry";
import { planCleanup, runCleanup } from "../cleanup/service";
import { readLogEvents, maskText } from "../deploy/log";
import { deployQueue } from "../deploy/queue";
import { containerDto, domainServiceKeys, secretValuesFor } from "../docker/routes";
import { exposureWarnings } from "../docker/exposure";
import { addDomain, checkHostname, composeServices, listDomains, removeDomain, syncProxy, updateDomain, type Actor } from "../domains/service";
import { listVars, replaceVars, attachedGroupIds } from "../env/service";
import { hostSamplers } from "../host/sampler";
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

/** Container tools act on the local node until they get a `server` argument (multi-server phase 4). */
const TOOL_SERVER = LOCAL_SERVER_ID;

async function findContainer(ref: string) {
  const list = await listAllContainers(TOOL_SERVER, true);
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

const toolActor =
  (ctx: ToolContext): Actor =>
  (action, meta, projectId) =>
    mcpAudit(ctx, action, projectId ? "project" : undefined, projectId, meta);

/** Compact domain view for models. */
const domainView = (d: DomainDto) => ({
  id: d.id,
  hostname: d.hostname,
  url: d.url,
  project: d.projectName,
  target: `${d.serviceName}:${d.containerPort}`,
  status: d.status,
  statusMessage: d.statusMessage,
  dns: d.dns && { ok: d.dns.ok, message: d.dns.message, expected: d.dns.expected, a: d.dns.a, aaaa: d.dns.aaaa, checkedAt: d.dns.checkedAt },
  certificate: { status: d.cert, issuer: d.certIssuer, expiresAt: d.certExpiresAt, error: d.certError },
  routeOptions: d.options,
  lastAvailabilityCheck: d.monitor,
});

const routeOptionsInput = domainOptionsSchema.extend({
  preset: z
    .enum(["s3"])
    .optional()
    .describe("'s3' = object storage (MinIO/S3): no body limit and 1 h read/write timeouts for large browser uploads"),
});

const withPreset = <T extends { preset?: "s3" }>(o: T) => {
  const { preset, ...rest } = o;
  return preset === "s3" ? { ...S3_DOMAIN_PRESET, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) } : rest;
};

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
      const images = await localImageRefs(p.serverId).catch(() => null);
      const live = currentLive(p.id)?.id ?? null;
      const recent = db.select().from(deployments).where(eq(deployments.projectId, p.id)).orderBy(desc(deployments.queuedAt)).limit(5).all();
      const containers = (await listAllContainers(p.serverId, true)).filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === p.slug);
      return {
        ...dto,
        deployKeyPublic: undefined,
        domains: listDomains(p.id).map((d) => ({ hostname: d.hostname, target: `${d.serviceName}:${d.containerPort}`, status: d.status })),
        exposureWarnings: exposureWarnings(containers, domainServiceKeys()).map((w) => ({
          severity: w.severity,
          container: w.containerName,
          port: `${w.hostIp}:${w.publicPort}->${w.privatePort}`,
          problem: w.what,
          fix: w.advice,
        })),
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
      const images = await localImageRefs(p.serverId).catch(() => null);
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
      const p = project ? findProject(project) : null;
      const serverId = p?.serverId ?? TOOL_SERVER;
      let list = await listAllContainers(serverId, true);
      if (p) list = list.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === p.slug);
      const map = bySlug();
      return list.map((c) => {
        const d = containerDto(serverId, c, map);
        return {
          id: d.id.slice(0, 12),
          name: d.name,
          project: d.project?.name ?? d.composeProject,
          service: d.service,
          state: d.state,
          status: d.status,
          health: d.health,
          image: d.image,
          ports: d.ports.map((x) => (x.public ? `${x.ip || "0.0.0.0"}:${x.public}->${x.private}/${x.type}` : `${x.private}/${x.type}`)),
          publicPorts: d.ports.filter((x) => x.exposure === "public").map((x) => `${x.public}->${x.private}/${x.type}`),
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
      const info = await dockerOf(TOOL_SERVER).getContainer(c.Id).inspect();
      const secrets = secretValuesFor(info);
      const lines = await containerLogTail(TOOL_SERVER, c.Id, tail);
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
      const k = hostSamplers.kpi(TOOL_SERVER);
      const gb = (b: number) => Math.round((b / 1024 ** 3) * 10) / 10;
      return {
        server: await serverInfo(TOOL_SERVER),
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
      const plan = await planCleanup(TOOL_SERVER);
      return { items: plan.items.map((i) => ({ kind: i.kind, item: i.label, reason: i.reason, mb: Math.round(i.bytes / 1048576) })), totalMB: Math.round(plan.totalBytes / 1048576) };
    },
  }),

  tool({
    name: "list_domains",
    title: "List domains",
    description:
      "Domains routed by the panel's proxy (Caddy), all or one project's: hostname, target service:port, status (pending_dns = waiting for DNS, not routed yet; active = routed with HTTPS; error = routed but the certificate keeps failing; disabled), DNS check result, certificate issuer/expiry/error, route options and the last availability check.",
    scope: "read",
    input: z.object({ project: projectArg.optional() }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => listDomains(project ? findProject(project).id : undefined).map(domainView),
  }),
  tool({
    name: "list_compose_services",
    title: "List compose services",
    description:
      "Services of a project's compose file with the container ports they declare (ports/expose). Call this before add_domain to pick the right service and port instead of guessing. Empty if the project hasn't been deployed yet.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      const p = findProject(project);
      return { project: p.name, services: await composeServices(p) };
    },
  }),
  tool({
    name: "check_domain_dns",
    title: "Check domain DNS",
    description:
      "Check DNS for a hostname via public resolvers (1.1.1.1, 8.8.8.8): which records to create (A → server IPv4, optional AAAA → IPv6), what resolves now, and whether it's ready. Works for hostnames not added yet. For a domain waiting in pending_dns, a passing check activates it right away (route + certificate request).",
    scope: "read",
    input: z.object({ hostname: z.string().min(1).describe("e.g. app.example.com") }),
    annotations: { readOnlyHint: true },
    run: async ({ hostname }, ctx) => {
      const r = await checkHostname(hostname, ctx.req.log);
      return { ready: r.dns.ok, message: r.dns.message, createRecords: r.dns.required, resolvesTo: { A: r.dns.a, AAAA: r.dns.aaaa }, domain: r.domain && domainView(r.domain), activatedNow: r.activated };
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
      const docker = dockerOf(p.serverId);
      const list = await docker.listContainers({ all: true, filters: { label: [`${COMPOSE_PROJECT_LABEL}=${p.slug}`] } });
      const results = await Promise.allSettled(
        list.map((c) => {
          const ctr = docker.getContainer(c.Id);
          if (action === "stop") return c.State === "running" ? ctr.stop({ t: 10 }) : Promise.resolve();
          if (action === "start") return c.State !== "running" ? ctr.start() : Promise.resolve();
          return ctr.restart({ t: 10 });
        }),
      );
      invalidateContainerCache(p.serverId);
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
      const ctr = dockerOf(TOOL_SERVER).getContainer(c.Id);
      try {
        if (action === "start") await ctr.start();
        else if (action === "stop") await ctr.stop({ t: 10 });
        else await ctr.restart({ t: 10 });
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 304) throw err;
      }
      invalidateContainerCache(TOOL_SERVER);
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
    name: "add_domain",
    title: "Add domain",
    description:
      "Route https://<hostname> to a project service port. The domain starts as pending_dns: no route and no certificate request until DNS points to this server (checked every minute, or call check_domain_dns). Once DNS is right it becomes active and Caddy obtains a Let's Encrypt certificate automatically. Returns the DNS records to create. Use list_compose_services first. Use preset 's3' for object storage (large uploads).",
    scope: "admin",
    input: z
      .object({
        project: projectArg,
        hostname: z.string().min(1).describe("Full hostname, e.g. app.example.com"),
        service: z.string().min(1).describe("Compose service name"),
        port: z.number().int().min(1).max(65535).describe("Port the service listens on inside its container"),
      })
      .extend(routeOptionsInput.shape),
    annotations: { destructiveHint: false },
    run: async ({ project, hostname, service, port, ...opts }, ctx) => {
      const r = await addDomain(findProject(project), { hostname, serviceName: service, containerPort: port, ...withPreset(opts) }, toolActor(ctx), ctx.req.log);
      return {
        domain: domainView(r.domain),
        dnsReady: r.dns.ok,
        next: r.dns.ok
          ? "DNS is ready: the route is live and the certificate is being requested (usually under a minute)."
          : `Create the DNS record(s), then call check_domain_dns. ${r.dns.message}`,
        createRecords: r.dns.required,
        proxyError: r.proxyError,
      };
    },
  }),
  tool({
    name: "update_domain",
    title: "Update domain",
    description:
      "Change a domain's target service/port or route options, or enable/disable it (disabled = route removed, settings kept). Only the fields you pass change. basicAuth: {username, password} sets protection, null removes it.",
    scope: "admin",
    input: z
      .object({
        domain: z.string().min(1).describe("Hostname or domain id"),
        service: z.string().min(1).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        enabled: z.boolean().optional(),
      })
      .extend(routeOptionsInput.shape),
    annotations: { destructiveHint: false, idempotentHint: true },
    run: async ({ domain, service, port, enabled, ...opts }, ctx) => {
      const r = await updateDomain(domain, { serviceName: service, containerPort: port, enabled, ...withPreset(opts) }, toolActor(ctx), ctx.req.log);
      return { domain: domainView(r.domain), proxyError: r.proxyError };
    },
  }),
  tool({
    name: "remove_domain",
    title: "Remove domain",
    description: "Delete a domain. Its route is removed from the proxy immediately (the hostname stops serving); the service itself keeps running.",
    scope: "admin",
    input: z.object({ domain: z.string().min(1).describe("Hostname or domain id") }),
    annotations: { destructiveHint: true },
    run: async ({ domain }, ctx) => removeDomain(domain, toolActor(ctx), ctx.req.log),
  }),
  tool({
    name: "sync_proxy",
    title: "Sync proxy",
    description: "Regenerate the full Caddy config from the panel's domains and apply it now. Normally automatic; use it if a domain doesn't route as expected. Returns Caddy's error if it rejects the config.",
    scope: "admin",
    input: z.object({}),
    annotations: { idempotentHint: true },
    run: async (_a, ctx) => syncProxy(toolActor(ctx), ctx.req.log),
  }),
  tool({
    name: "run_cleanup",
    title: "Run cleanup",
    description: "Run the saved cleanup policy now (never removes volumes or the panel's own containers/images). Call cleanup_dry_run first to see what it removes.",
    scope: "admin",
    input: z.object({}),
    annotations: { destructiveHint: true },
    run: async (_args, ctx) => {
      const r = await runCleanup(TOOL_SERVER, "manual");
      mcpAudit(ctx, "cleanup.run", undefined, undefined, { removed: r?.removed.length ?? 0, bytes: r?.bytesReclaimed ?? 0 });
      return { removed: r?.removed ?? [], freedMB: Math.round((r?.bytesReclaimed ?? 0) / 1048576), errors: r?.errors ?? [] };
    },
  }),
];
