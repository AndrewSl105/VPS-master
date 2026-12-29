import { asc, desc, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { domainOptionsSchema, ENV_KEY_RE, looksSecret, S3_DOMAIN_PRESET, projectBackupPolicySchema, type ApiTokenScope, type BackupRunDto, type DomainDto } from "@panel/shared";
import { db } from "../../db/client";
import { backupRuns, deployments, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { COMPOSE_PROJECT_LABEL, containerLogTail, dockerOf, invalidateContainerCache, listAllContainers, SYSTEM_LABEL } from "../../lib/docker";
import { nodes, type ServerRow } from "../../nodes/registry";
import { checkServer, rekeyServer, serverDto } from "../servers/service";
import { restartDocker, updateAgent } from "../servers/agent-ops";
import { createJoinToken, installCommand, panelPublicUrl } from "../agents/tokens";
import { syncCaddy } from "../domains/caddy";
import { serverWithIp } from "../domains/dns";
import { planCleanup, runCleanup } from "../cleanup/service";
import { readLogEvents, maskText } from "../deploy/log";
import { listPreviousLogs, readPreviousLog } from "../deploy/previous-logs";
import { deployQueue } from "../deploy/queue";
import { containerDto, domainServiceKeys, secretValuesFor } from "../docker/routes";
import { exposureWarnings } from "../docker/exposure";
import { addDomain, checkHostname, composeServices, listDomains, removeDomain, syncProxy, updateDomain, type Actor } from "../domains/service";
import { managedFile, managedFiles } from "../env/files";
import { listVars, replaceVars, attachedGroupIds } from "../env/service";
import { hostSamplers } from "../host/sampler";
import { openAlerts } from "../metrics/store";
import { serverInfo } from "../overview/routes";
import { currentLive, deploymentDto, getProject, imageRefsQuick, latestDeployment, projectDtos } from "../projects/service";
import { isBusy, listRuns, runDto, projectPolicy, projectsWithBackups, projectSnapshots, projectTargets, runPanelBackup, runProjectBackup, saveProjectPolicy } from "../backups/service";
import { backupRecipient, backupSettings, storageConfig } from "../backups/settings";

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

const serverArg = z
  .string()
  .min(1)
  .optional()
  .describe("Server name or id (see list_servers). May be omitted when the panel has a single server.");

/**
 * The server a tool acts on: by name or id; without one, the only set-up server. With several servers
 * and no argument, an error lists them (the model must pick).
 */
function resolveServer(ref?: string): ServerRow {
  const ready = nodes.readyIds().map((id) => nodes.server(id));
  if (ref) {
    const all = nodes.ids().map((id) => nodes.server(id));
    const found = all.find((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase());
    if (!found) throw new Error(`Server "${ref}" not found. Servers: ${all.map((s) => s.name).join(", ")}`);
    return found;
  }
  if (ready.length === 1) return ready[0]!;
  throw new Error(`This panel has ${ready.length} servers; pass "server" (one of: ${ready.map((s) => s.name).join(", ")})`);
}

const serverName = (id: string) => {
  try {
    return nodes.server(id).name;
  } catch {
    return id;
  }
};

async function findContainer(ref: string, serverId: string) {
  const list = await listAllContainers(serverId, true);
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

/** Compact server view for models. */
const serverView = (s: ReturnType<typeof serverDto>) => {
  const pct = (u: number, t: number) => Math.round((u / (t || 1)) * 100);
  return {
    id: s.id,
    name: s.name,
    transport: s.transport,
    status: s.status,
    publicIpv4: s.publicIpv4,
    publicIpv6: s.publicIpv6,
    os: s.os,
    now: s.kpi && { cpuPct: s.kpi.cpu.pct, ramPct: pct(s.kpi.mem.used, s.kpi.mem.total), diskPct: pct(s.kpi.disk.used, s.kpi.disk.total) },
    projects: s.projectCount,
    agentVersion: s.agentVersion,
    agentUpdateAvailable: s.agentUpdate,
    lastSeenAt: s.lastSeenAt,
  };
};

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

/** Compact backup run view; the log only via get_backup_run. */
const runView = (r: BackupRunDto) => ({
  id: r.id,
  kind: r.kind,
  project: r.projectId ? (db.select({ name: projects.name }).from(projects).where(eq(projects.id, r.projectId)).get()?.name ?? r.projectId) : null,
  server: r.serverId ? serverName(r.serverId) : null,
  trigger: r.trigger,
  status: r.status,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
  bytes: r.bytes,
  objectKey: r.objectKey,
  results: r.results,
  error: r.error,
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
        server: serverName(p.serverId),
        autoDeploy: p.autoDeploy,
        repo: p.repoWebUrl ?? p.repoUrl,
      })),
  }),
  tool({
    name: "list_servers",
    title: "List servers",
    description:
      "Servers the panel deploys to: name, id, transport (local / ssh / agent), status (online / offline / onboarding / error / host_key_mismatch), public IPs, CPU/RAM/disk now, project count and last contact.",
    scope: "read",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    run: async () => nodes.ids().map((id) => serverView(serverDto(nodes.server(id)))),
  }),
  tool({
    name: "get_server",
    title: "Get server",
    description: "One server in detail: facts (OS, Docker, CPU, RAM), status with the reason, host key fingerprint, its projects and open alerts.",
    scope: "read",
    input: z.object({ server: z.string().min(1).describe("Server name or id") }),
    annotations: { readOnlyHint: true },
    run: async ({ server }) => {
      const row = resolveServer(server);
      const dto = serverDto(row);
      return {
        ...serverView(dto),
        statusMessage: dto.statusMessage,
        ssh: row.transport === "ssh" ? { user: row.username, port: row.port, sudo: row.useSudo, hostKey: row.hostKeyFingerprint } : null,
        docker: row.dockerVersion,
        arch: row.arch,
        projects: db.select({ name: projects.name, slug: projects.slug }).from(projects).where(eq(projects.serverId, row.id)).all(),
        alerts: openAlerts().filter((a) => a.serverId === row.id),
        setup: dto.onboarding && { status: dto.onboarding.status, failedStep: dto.onboarding.failedStep, error: dto.onboarding.error },
      };
    },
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
      const images = await imageRefsQuick(p.serverId);
      const live = currentLive(p.id)?.id ?? null;
      const recent = db.select().from(deployments).where(eq(deployments.projectId, p.id)).orderBy(desc(deployments.queuedAt)).limit(5).all();
      const containers = (await listAllContainers(p.serverId, true)).filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === p.slug);
      return {
        ...dto,
        server: serverName(p.serverId),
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
      const images = await imageRefsQuick(p.serverId);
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
    input: z.object({ project: projectArg.optional(), server: serverArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project, server }) => {
      const p = project ? findProject(project) : null;
      const serverId = p?.serverId ?? resolveServer(server).id;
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
    description: "Recent stdout/stderr of a container. Values of known secrets are masked. For containers a deploy already replaced, use get_previous_container_logs.",
    scope: "read",
    input: z.object({ container: containerArg, tail: z.number().int().min(1).max(2000).default(200), server: serverArg }),
    annotations: { readOnlyHint: true },
    run: async ({ container, tail, server }) => {
      const serverId = resolveServer(server).id;
      const c = await findContainer(container, serverId);
      const info = await dockerOf(serverId).getContainer(c.Id).inspect();
      const secrets = secretValuesFor(info);
      const lines = await containerLogTail(serverId, c.Id, tail);
      return { container: info.Name.replace(/^\//, ""), state: info.State.Status, logs: lines.map((l) => maskText(l, secrets)).join("\n") };
    },
  }),
  tool({
    name: "get_previous_container_logs",
    title: "Get logs of replaced containers",
    description:
      "Last log lines of containers a deploy replaced (Docker deletes a container's log with it, so get_container_logs only shows the current one). " +
      "Without service: the saved snapshots, newest first (up to 3 per service). With service: the newest snapshot of that service, or the one given by id. Secrets were masked when saved.",
    scope: "read",
    input: z.object({
      project: projectArg,
      service: z.string().min(1).optional().describe("Compose service name"),
      id: z.string().min(1).optional().describe("Snapshot id from the list"),
      tail: z.number().int().min(1).max(1000).default(200),
    }),
    annotations: { readOnlyHint: true },
    run: async ({ project, service, id, tail }) => {
      const p = findProject(project);
      const all = listPreviousLogs(p.slug);
      if (!service && !id) return { project: p.name, snapshots: all };
      const meta = id ? all.find((m) => m.id === id) : all.find((m) => m.service === service);
      if (!meta) throw new Error(id ? `No saved log "${id}"` : `No saved logs for service "${service}" (it was not replaced by a deploy since this feature exists)`);
      const log = readPreviousLog(p.slug, meta.id)!;
      const { lines, ...rest } = log;
      return {
        ...rest,
        logs: lines
          .slice(-tail)
          .map((l) => `${l.t ?? ""} ${l.stream === "err" ? "[err] " : ""}${l.text}`.trim())
          .join("\n"),
      };
    },
  }),
  tool({
    name: "get_server_status",
    title: "Get server status",
    description: "Host info and current CPU, memory, disk, network, plus open alerts (disk > 85%, RAM > 90%).",
    scope: "read",
    input: z.object({ server: serverArg }),
    annotations: { readOnlyHint: true },
    run: async ({ server }) => {
      const row = resolveServer(server);
      const k = hostSamplers.kpi(row.id);
      const gb = (b: number) => Math.round((b / 1024 ** 3) * 10) / 10;
      return {
        server:
          row.transport === "local"
            ? { name: row.name, ...(await serverInfo(row.id)) }
            : { name: row.name, status: row.status, os: row.os, cpuCores: row.cpuCount, memTotalGB: row.memTotal ? gb(row.memTotal) : null, publicIpv4: row.publicIpv4 },
        cpu: k && { pct: k.cpu.pct, load: k.cpu.load },
        memory: k && { usedGB: gb(k.mem.used), totalGB: gb(k.mem.total), pct: Math.round((k.mem.used / k.mem.total) * 100) },
        disk: k && { usedGB: gb(k.disk.used), totalGB: gb(k.disk.total), pct: Math.round((k.disk.used / k.disk.total) * 100) },
        network: k && { rxKBps: Math.round(k.net.rxBps / 1024), txKBps: Math.round(k.net.txBps / 1024) },
        alerts: openAlerts().filter((a) => !a.serverId || a.serverId === row.id),
      };
    },
  }),
  tool({
    name: "list_env_vars",
    title: "List environment variables",
    description: "Variable names of a project (its main .env, attached groups, and the other env files the panel manages) with secret flags. Secret values are never returned.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      const p = findProject(project);
      const show = (v: { key: string; value: string; isSecret: boolean }) => ({ key: v.key, secret: v.isSecret, value: v.isSecret ? "••••••" : v.value });
      return {
        project: listVars({ projectId: p.id }).map(show),
        groups: attachedGroupIds(p.id).map((gid) => ({ groupId: gid, vars: listVars({ envGroupId: gid }).map(show) })),
        files: managedFiles(p.id).map((f) => ({ file: f.path, vars: listVars({ projectId: p.id, file: f.path }).map(show) })),
      };
    },
  }),
  tool({
    name: "cleanup_dry_run",
    title: "Preview cleanup",
    description: "What the cleanup policy would remove right now (images, rollback snapshots, stopped containers, build cache) and the space freed. Removes nothing.",
    scope: "read",
    input: z.object({ server: serverArg }),
    annotations: { readOnlyHint: true },
    run: async ({ server }) => {
      const plan = await planCleanup(resolveServer(server).id);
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
      return {
        ready: r.dns.ok,
        message: r.dns.message,
        createRecords: r.dns.required,
        resolvesTo: { A: r.dns.a, AAAA: r.dns.aaaa },
        // Added domains are checked against their project's server; for others, which panel server the records point to.
        pointsToServer: serverWithIp([...r.dns.a, ...r.dns.aaaa]),
        domain: r.domain && domainView(r.domain),
        activatedNow: r.activated,
      };
    },
  }),

  tool({
    name: "get_backup_status",
    title: "Get backup status",
    description:
      "Backup setup at a glance: S3 storage (endpoint, bucket, prefix; keys are never returned), whether the backup key exists, the panel backup schedule and its last run, and each project's backup policy with its last run. Backups need both storage and the key.",
    scope: "read",
    input: z.object({}),
    annotations: { readOnlyHint: true },
    run: async () => {
      const s = backupSettings();
      const lastPanel = listRuns({ kind: "panel", limit: 1 })[0];
      const missing = [!s.storage && "S3 storage (Settings → Backups → Storage)", !s.recipient && "backup key (Settings → Backups)"].filter(Boolean);
      return {
        ready: missing.length === 0,
        missing,
        storage: s.storage && { endpoint: s.storage.endpoint, region: s.storage.region, bucket: s.storage.bucket, prefix: s.storage.prefix, pathStyle: s.storage.pathStyle, hasSecret: s.storage.hasSecret },
        backupKey: s.recipient ? { exists: true, recipient: s.recipient } : { exists: false },
        panel: { schedule: s.panel.schedule, keep: s.panel.keep, running: isBusy("panel"), lastRun: lastPanel ? runView(lastPanel) : null },
        projects: projectsWithBackups().map((p) => ({
          name: p.name,
          slug: p.slug,
          server: serverName(p.serverId),
          enabled: p.policy.enabled,
          schedule: p.policy.schedule,
          targets: p.policy.targets,
          keep: { daily: p.policy.keepDaily, weekly: p.policy.keepWeekly, monthly: p.policy.keepMonthly },
          lastRun: p.lastRun ? runView(p.lastRun) : null,
        })),
      };
    },
  }),
  tool({
    name: "list_backup_runs",
    title: "List backup runs",
    description: "Backup and restore runs, newest first: kind (panel / project / restore), status (running / ok / failed), size, per-target results and the error. Use get_backup_run for the log.",
    scope: "read",
    input: z.object({
      project: projectArg.optional(),
      kind: z.enum(["panel", "project", "restore"]).optional(),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    annotations: { readOnlyHint: true },
    run: async ({ project, kind, limit }) => listRuns({ projectId: project ? findProject(project).id : undefined, kind, limit }).map(runView),
  }),
  tool({
    name: "get_backup_run",
    title: "Get backup run",
    description: "One backup or restore run with its log (secrets in it are masked).",
    scope: "read",
    input: z.object({ runId: z.string().min(1), tail: z.number().int().min(1).max(2000).default(200).describe("Last N log lines") }),
    annotations: { readOnlyHint: true },
    run: async ({ runId, tail }) => {
      const row = db.select().from(backupRuns).where(eq(backupRuns.id, runId)).get();
      if (!row) throw new Error("Backup run not found");
      const r = runDto(row);
      return { ...runView(r), log: (r.log ?? "").split("\n").slice(-tail).join("\n") };
    },
  }),
  tool({
    name: "get_project_backup",
    title: "Get project backup settings",
    description:
      "A project's backup policy (enabled, cron schedule, targets, retention) and the targets it can back up: files (the project's repo folder), volume:<name>, postgres:<service>. availableTargets is null when the server can't be reached.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true },
    run: async ({ project }) => {
      const p = findProject(project);
      const targets = await projectTargets(p.id).catch(() => null);
      return {
        project: p.name,
        server: serverName(p.serverId),
        policy: projectPolicy(p.id),
        availableTargets: targets,
        recentRuns: listRuns({ projectId: p.id, limit: 5 }).map(runView),
      };
    },
  }),
  tool({
    name: "list_backup_snapshots",
    title: "List backup snapshots",
    description: "Snapshots of a project in its restic repository (in S3): id, time, target and size. Restoring is done in the panel UI only.",
    scope: "read",
    input: z.object({ project: projectArg }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async ({ project }) => projectSnapshots(findProject(project).id),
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
    input: z.object({ container: containerArg, action: z.enum(["start", "stop", "restart"]), server: serverArg }),
    annotations: { destructiveHint: true },
    run: async ({ container, action, server }, ctx) => {
      const serverId = resolveServer(server).id;
      const c = await findContainer(container, serverId);
      if (c.Labels?.[SYSTEM_LABEL] === "system" && action !== "restart") throw new Error("The panel's own containers can only be restarted");
      const ctr = dockerOf(serverId).getContainer(c.Id);
      try {
        if (action === "start") await ctr.start();
        else if (action === "stop") await ctr.stop({ t: 10 });
        else await ctr.restart({ t: 10 });
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 304) throw err;
      }
      invalidateContainerCache(serverId);
      const name = (c.Names?.[0] ?? c.Id).replace(/^\//, "");
      mcpAudit(ctx, `container.${action}`, "container", c.Id.slice(0, 12), { name });
      return { container: name, action, ok: true };
    },
  }),
  tool({
    name: "run_backup",
    title: "Run backup",
    description:
      "Start a backup now: kind 'project' backs up the project's selected targets (see get_project_backup), 'panel' backs up the panel's own database and keys, encrypted with the backup key. Runs in the background: poll list_backup_runs / get_backup_run.",
    scope: "deploy",
    input: z.object({
      kind: z.enum(["project", "panel"]).default("project"),
      project: projectArg.optional().describe("Required for kind 'project'"),
    }),
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async ({ kind, project }, ctx) => {
      // Fail here with the reason instead of in a background run.
      storageConfig();
      backupRecipient();
      if (kind === "panel") {
        const queued = isBusy("panel");
        void runPanelBackup("manual").catch((e) => ctx.req.log.warn({ err: e }, "panel backup failed"));
        mcpAudit(ctx, "backup.panel_run");
        return { started: true, kind, queuedBehindRunning: queued, next: "Poll list_backup_runs with kind 'panel'." };
      }
      if (!project) throw new Error("Pass project for kind 'project'");
      const p = findProject(project);
      if (!projectPolicy(p.id).targets.length) throw new Error("No backup targets selected for this project; set them with set_project_backup first");
      const queued = isBusy(`server:${p.serverId}`);
      void runProjectBackup(p.id, "manual").catch((e) => ctx.req.log.warn({ err: e, projectId: p.id }, "project backup failed"));
      mcpAudit(ctx, "backup.project_run", "project", p.id);
      return { started: true, kind, project: p.name, queuedBehindRunning: queued, next: `Poll list_backup_runs with project '${p.name}'.` };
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
      file: z.string().max(500).optional().describe("A managed env file from list_env_vars, e.g. server/.env. Default: the main .env"),
      redeploy: z.boolean().default(false),
    }),
    annotations: { destructiveHint: true },
    run: async ({ project, set, remove, file, redeploy }, ctx) => {
      const p = findProject(project);
      if (file) managedFile(p.id, file);
      const scope = { projectId: p.id, file };
      const current = new Map(listVars(scope).map((v) => [v.key, { key: v.key, value: v.value, isSecret: v.isSecret }]));
      for (const k of remove) current.delete(k);
      for (const v of set) current.set(v.key, { key: v.key, value: v.value, isSecret: v.isSecret ?? current.get(v.key)?.isSecret ?? looksSecret(v.key) });
      const { versionId, summary } = replaceVars(scope, [...current.values()]);
      mcpAudit(ctx, "env.update", "project", p.id, { ...summary, versionId, ...(file ? { file } : {}) });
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
    name: "set_project_backup",
    title: "Set project backup policy",
    description:
      "Change a project's backup policy; only the fields you pass change. targets: 'files', 'volume:<name>', 'postgres:<service>' (see get_project_backup for what exists). schedule is a 5-field cron in the panel's time zone, null = manual only. Storage and the backup key are set up in the panel UI.",
    scope: "admin",
    input: z.object({
      project: projectArg,
      enabled: z.boolean().optional(),
      schedule: z.string().nullable().optional().describe("Cron, e.g. '0 2 * * *' (daily 02:00); null = no schedule"),
      targets: z.array(z.string()).max(50).optional(),
      keepDaily: z.number().int().min(0).max(365).optional(),
      keepWeekly: z.number().int().min(0).max(104).optional(),
      keepMonthly: z.number().int().min(0).max(120).optional(),
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
    run: async ({ project, ...patch }, ctx) => {
      const p = findProject(project);
      const next = { ...projectPolicy(p.id), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
      const parsed = projectBackupPolicySchema.safeParse(next);
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".") || "policy"}: ${i.message}`).join("; "));
      const policy = await saveProjectPolicy(p.id, parsed.data);
      mcpAudit(ctx, "backup.project_policy_update", "project", p.id, policy);
      return { project: p.name, policy };
    },
  }),
  tool({
    name: "run_cleanup",
    title: "Run cleanup",
    description: "Run the saved cleanup policy now (never removes volumes or the panel's own containers/images). Call cleanup_dry_run first to see what it removes.",
    scope: "admin",
    input: z.object({ server: serverArg }),
    annotations: { destructiveHint: true },
    run: async ({ server }, ctx) => {
      const row = resolveServer(server);
      const r = await runCleanup(row.id, "manual");
      mcpAudit(ctx, "cleanup.run", "server", row.id, { removed: r?.removed.length ?? 0, bytes: r?.bytesReclaimed ?? 0 });
      return { removed: r?.removed ?? [], freedMB: Math.round((r?.bytesReclaimed ?? 0) / 1048576), errors: r?.errors ?? [] };
    },
  }),
  tool({
    name: "server_action",
    title: "Server action",
    description:
      "check: test the connection and Docker now (updates the status). sync_proxy: push the server's Caddy config again. rekey: install a new panel SSH key, test it, then remove the old one. restart_docker: restart the Docker daemon on the server. update_agent: update the agent to the panel's version. Servers are added in the panel UI or with create_server_join_token (passwords are never sent through MCP).",
    scope: "admin",
    input: z.object({
      server: z.string().min(1).describe("Server name or id"),
      action: z.enum(["check", "sync_proxy", "rekey", "restart_docker", "update_agent"]),
    }),
    annotations: { idempotentHint: true },
    run: async ({ server, action }, ctx) => {
      const row = resolveServer(server);
      const actor = (a: string, id: string, meta?: Record<string, unknown>) => mcpAudit(ctx, a, "server", id, meta);
      if (action === "check") {
        const r = await checkServer(row.id);
        mcpAudit(ctx, "server.check", "server", row.id, { ok: r.ok });
        return { ok: r.ok, latencyMs: r.latencyMs, error: r.error ?? null, status: r.server.status };
      }
      if (action === "sync_proxy") {
        const error = await syncCaddy(row.id, ctx.req.log, true);
        mcpAudit(ctx, "proxy.sync", "server", row.id, { ok: !error });
        return { ok: !error, error };
      }
      if (action === "restart_docker") {
        const d = await restartDocker(row.id);
        mcpAudit(ctx, "server.docker_restart", "server", row.id, { ok: d.ok });
        return d;
      }
      if (action === "update_agent") {
        const r = await updateAgent(row.id);
        mcpAudit(ctx, "server.agent_update", "server", row.id, r);
        return { ok: true, ...r };
      }
      const dto = await rekeyServer(row.id, actor);
      return { ok: true, status: dto.status };
    },
  }),
  tool({
    name: "create_server_join_token",
    title: "Create server join command",
    description:
      "One-time command (valid 1 hour) that adds a server through the agent: the user runs it as root on the new server; it installs Docker, the node stack and the agent, which connects out to the panel (works behind NAT). The server then appears in list_servers.",
    scope: "admin",
    input: z.object({}),
    annotations: {},
    run: async (_a, ctx) => {
      const t = createJoinToken();
      mcpAudit(ctx, "server.join_token.create", "join_token", t.id);
      return { command: installCommand(panelPublicUrl(), t.token), expiresAt: t.expiresAt.toISOString() };
    },
  }),
];
