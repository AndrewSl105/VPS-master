import type Docker from "dockerode";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  containerActionSchema,
  looksSecret,
  pruneSchema,
  type ContainerDto,
  type DiskUsageDto,
  type ImageDto,
  type ImagesResponse,
  type NetworkDto,
  type PortDto,
  type VolumeDto,
  type ExposureReport,
} from "@panel/shared";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, dockerOf, invalidateContainerCache, listAllContainers, SYSTEM_LABEL } from "../../lib/docker";
import { serverIdParam } from "../../nodes/registry";
import { HttpError } from "../../lib/errors";
import { MIN_SECRET_MASK_LEN } from "../deploy/log";
import { resolveEnv } from "../env/service";
import { containerStats } from "./stats";
import { exposureWarnings, portExposure, ufwStatus } from "./exposure";
import { domains } from "../../db/schema";
import { isProxyNetwork } from "../domains/caddy";

const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);
const isBuiltinNetwork = (name: string) => BUILTIN_NETWORKS.has(name) || isProxyNetwork(name);
const SNAPSHOT_TAG = /^(.+)-([a-zA-Z0-9_.-]+):([0-9a-f]{7})$/;

type ProjectRef = { id: string; name: string; slug: string };
const projectsBySlug = () => new Map(db.select({ id: projects.id, name: projects.name, slug: projects.slug }).from(projects).all().map((p) => [p.slug, p as ProjectRef]));

const isSystem = (labels?: Record<string, string>) => labels?.[SYSTEM_LABEL] === "system";

function ports(c: Docker.ContainerInfo): PortDto[] {
  const seen = new Set<string>();
  return (c.Ports ?? [])
    .map((p) => ({ private: p.PrivatePort, public: p.PublicPort ?? null, type: p.Type, ip: p.IP ?? null, exposure: portExposure(p.IP, p.PublicPort) }))
    .filter((p) => {
      const k = `${p.private}/${p.type}->${p.public ?? ""}`;
      if (seen.has(k)) return false; // IPv4 + IPv6 duplicates
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.private - b.private);
}

function health(status: string): ContainerDto["health"] {
  if (status.includes("(healthy)")) return "healthy";
  if (status.includes("(unhealthy)")) return "unhealthy";
  if (status.includes("(health: starting)")) return "starting";
  return null;
}

/** "<slug>/<service>" of every service that has a domain. */
export function domainServiceKeys(): Set<string> {
  const slugById = new Map(db.select({ id: projects.id, slug: projects.slug }).from(projects).all().map((p) => [p.id, p.slug]));
  return new Set(db.select().from(domains).all().map((d) => `${slugById.get(d.projectId)}/${d.serviceName}`));
}

export function containerDto(serverId: string, c: Docker.ContainerInfo, bySlug: Map<string, ProjectRef>): ContainerDto {
  const composeProject = c.Labels?.[COMPOSE_PROJECT_LABEL] ?? null;
  const project = composeProject ? (bySlug.get(composeProject) ?? null) : null;
  const system = isSystem(c.Labels);
  const stats = containerStats.for(serverId);
  const s = stats.get(c.Id);
  const r = stats.restartInfo(c.Id);
  return {
    id: c.Id,
    name: (c.Names?.[0] ?? "").replace(/^\//, ""),
    service: c.Labels?.[COMPOSE_SERVICE_LABEL] ?? null,
    composeProject,
    project,
    group: system ? "system" : project ? "project" : "unmanaged",
    state: c.State,
    status: c.Status,
    health: health(c.Status),
    image: c.Image,
    imageId: c.ImageID,
    ports: ports(c),
    createdAt: new Date(c.Created * 1000).toISOString(),
    startedAt: r?.startedAt ?? null,
    restartCount: r?.restartCount ?? null,
    cpuPct: c.State === "running" ? (s?.cpuPct ?? null) : null,
    memUsage: c.State === "running" ? (s?.memUsage ?? null) : null,
    memLimit: s?.memLimit ?? null,
    netRxBps: s?.netRxBps ?? null,
    netTxBps: s?.netTxBps ?? null,
    protected: system,
  };
}

async function getContainerInfo(serverId: string, id: string): Promise<Docker.ContainerInspectInfo> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id)) throw new HttpError(400, "bad_id", "Invalid container id");
  try {
    return await dockerOf(serverId).getContainer(id).inspect();
  } catch {
    throw new HttpError(404, "not_found", "Container not found");
  }
}

/** Values of env vars that must not leave the server: panel-known secrets + anything that looks secret. */
export function secretValuesFor(info: Docker.ContainerInspectInfo): string[] {
  const slug = info.Config.Labels?.[COMPOSE_PROJECT_LABEL];
  const out: string[] = [];
  if (slug) {
    const p = db.select({ id: projects.id, slug: projects.slug }).from(projects).all().find((x) => x.slug === slug);
    if (p) out.push(...resolveEnv(p.id).secrets);
  }
  for (const e of info.Config.Env ?? []) {
    const i = e.indexOf("=");
    if (i > 0 && looksSecret(e.slice(0, i)) && e.length - i - 1 >= MIN_SECRET_MASK_LEN) out.push(e.slice(i + 1));
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/**
 * Docker pages of one server. Registered twice: under /api/servers/:serverId/… and, for the local
 * node, under the pre-0.11 paths (/api/containers …; deprecated aliases).
 */
export async function dockerRoutes(app: FastifyInstance) {
  // ── Containers ──
  app.get<{ Querystring: { project?: string } }>("/containers", async (req): Promise<ContainerDto[]> => {
    const serverId = serverIdParam(req);
    const bySlug = projectsBySlug();
    let list = await listAllContainers(serverId, true);
    if (req.query.project) {
      const p = [...bySlug.values()].find((x) => x.id === req.query.project || x.slug === req.query.project);
      const slug = p?.slug ?? req.query.project;
      list = list.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === slug);
    }
    return list.map((c) => containerDto(serverId, c, bySlug)).sort((a, b) => (a.composeProject ?? "~").localeCompare(b.composeProject ?? "~") || a.name.localeCompare(b.name));
  });

  app.post<{ Params: { id: string; action: string } }>("/containers/:id/:action", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const action = containerActionSchema.parse(req.params.action);
    const info = await getContainerInfo(serverId, req.params.id);
    if (isSystem(info.Config.Labels) && action !== "restart") {
      throw new HttpError(403, "protected", "The panel’s own containers can only be restarted here");
    }
    const c = docker.getContainer(info.Id);
    try {
      if (action === "start") await c.start();
      else if (action === "stop") await c.stop({ t: 10 });
      else if (action === "restart") await c.restart({ t: 10 });
      else if (action === "kill") await c.kill();
      else await c.remove({ force: true });
    } catch (err) {
      const e = err as { statusCode?: number; json?: { message?: string }; message: string };
      if (e.statusCode === 304) return { ok: true }; // already in that state
      throw new HttpError(400, "docker_error", e.json?.message ?? e.message);
    }
    invalidateContainerCache(serverId);
    audit(req, { action: `container.${action}`, targetType: "container", targetId: info.Id.slice(0, 12), meta: { name: info.Name.replace(/^\//, "") } });
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/containers/:id/inspect", async (req) => {
    const serverId = serverIdParam(req);
    const info = await getContainerInfo(serverId, req.params.id);
    const secrets = secretValuesFor(info);
    // Never ship env values that are (or look like) secrets.
    const env = (info.Config.Env ?? []).map((e) => {
      const i = e.indexOf("=");
      if (i < 0) return e;
      const v = e.slice(i + 1);
      return secrets.includes(v) || looksSecret(e.slice(0, i)) ? `${e.slice(0, i)}=••••••` : e;
    });
    return { ...info, Config: { ...info.Config, Env: env } };
  });

  // ── Exposure: risky ports published on all interfaces ──
  app.get<{ Querystring: { project?: string } }>("/security/exposure", async (req): Promise<ExposureReport> => {
    const serverId = serverIdParam(req);
    let list = await listAllContainers(serverId, true);
    if (req.query.project) {
      const p = [...projectsBySlug().values()].find((x) => x.id === req.query.project || x.slug === req.query.project);
      list = list.filter((c) => c.Labels?.[COMPOSE_PROJECT_LABEL] === (p?.slug ?? req.query.project));
    }
    return { warnings: exposureWarnings(list, domainServiceKeys()), ufw: await ufwStatus(serverId) };
  });

  // ── Images ──
  app.get("/images", async (req): Promise<ImagesResponse> => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    // `docker system df` reports per-image unique/shared sizes correctly (listImages returns SharedSize=-1).
    type DfImage = { Id: string; RepoTags?: string[] | null; Created: number; Size: number; SharedSize: number; Containers: number };
    const [df, containers] = await Promise.all([docker.df() as Promise<{ LayersSize?: number; Images?: DfImage[] }>, listAllContainers(serverId, true)]);
    const bySlug = projectsBySlug();
    const usedBy = new Map<string, { id: string; name: string }[]>();
    for (const c of containers) {
      const arr = usedBy.get(c.ImageID) ?? [];
      arr.push({ id: c.Id, name: (c.Names?.[0] ?? "").replace(/^\//, "") });
      usedBy.set(c.ImageID, arr);
    }
    const systemImages = new Set(containers.filter((c) => isSystem(c.Labels)).map((c) => c.ImageID));
    let reclaimable = 0;
    const dtos: ImageDto[] = (df.Images ?? []).map((i) => {
      const tags = (i.RepoTags ?? []).filter((t) => t !== "<none>:<none>");
      let snapshotOf: ImageDto["snapshotOf"] = null;
      for (const t of tags) {
        const m = SNAPSHOT_TAG.exec(t);
        if (!m) continue;
        const p = [...bySlug.values()].find((x) => m[1]!.startsWith(`${x.slug}-`) || m[1] === x.slug);
        if (p) snapshotOf = { projectId: p.id, projectName: p.name, sha: m[3]! };
      }
      const users = usedBy.get(i.Id) ?? [];
      const shared = Math.max(0, i.SharedSize);
      // Only layers unique to an unused image are freed by removing it.
      if (!users.length) reclaimable += Math.max(0, i.Size - shared);
      return {
        id: i.Id,
        tags,
        size: i.Size,
        sharedSize: shared,
        createdAt: new Date(i.Created * 1000).toISOString(),
        usedBy: users,
        dangling: tags.length === 0,
        unused: users.length === 0,
        snapshotOf,
        system: systemImages.has(i.Id),
      };
    });
    return {
      images: dtos.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      totalSize: df.LayersSize ?? dtos.reduce((n, i) => n + i.size - i.sharedSize, 0),
      reclaimable,
    };
  });

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>("/images/:id", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const id = req.params.id;
    if (!/^(sha256:)?[a-f0-9]{12,64}$/.test(id)) throw new HttpError(400, "bad_id", "Invalid image id");
    const containers = await listAllContainers(serverId, true);
    const users = containers.filter((c) => c.ImageID === id || c.ImageID === `sha256:${id}`);
    if (users.some((c) => isSystem(c.Labels))) throw new HttpError(403, "protected", "Image is used by the panel itself");
    if (users.length && req.query.force !== "true") {
      throw new HttpError(409, "in_use", `Used by ${users.map((c) => c.Names?.[0]?.replace(/^\//, "")).join(", ")}`);
    }
    try {
      await docker.getImage(id).remove({ force: req.query.force === "true" });
    } catch (err) {
      const e = err as { json?: { message?: string }; message: string };
      throw new HttpError(400, "docker_error", e.json?.message ?? e.message);
    }
    audit(req, { action: "image.remove", targetType: "image", targetId: id.replace(/^sha256:/, "").slice(0, 12) });
    return { ok: true };
  });

  app.post("/images/pull", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const { ref } = z.object({ ref: z.string().trim().min(1).max(300).regex(/^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/) }).parse(req.body);
    await new Promise<void>((resolve, reject) => {
      docker.pull(ref, (err: Error | null, stream: NodeJS.ReadableStream) => {
        if (err) return reject(new HttpError(400, "pull_failed", err.message));
        docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(new HttpError(400, "pull_failed", e.message)) : resolve()));
      });
    });
    audit(req, { action: "image.pull", targetType: "image", meta: { ref } });
    return { ok: true };
  });

  // ── Volumes ──
  app.get("/volumes", async (req): Promise<VolumeDto[]> => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const [df, containers] = await Promise.all([
      docker.df() as Promise<{ Volumes?: { Name: string; Driver: string; CreatedAt?: string; Labels?: Record<string, string> | null; UsageData?: { Size: number; RefCount: number } }[] }>,
      listAllContainers(serverId, true),
    ]);
    return (df.Volumes ?? [])
      .map((v) => {
        const usedBy = containers
          .filter((c) => (c.Mounts ?? []).some((m) => m.Type === "volume" && m.Name === v.Name))
          .map((c) => ({ id: c.Id, name: (c.Names?.[0] ?? "").replace(/^\//, "") }));
        return {
          name: v.Name,
          driver: v.Driver,
          size: v.UsageData && v.UsageData.Size >= 0 ? v.UsageData.Size : null,
          createdAt: v.CreatedAt ?? null,
          composeProject: v.Labels?.[COMPOSE_PROJECT_LABEL] ?? null,
          usedBy,
          unused: usedBy.length === 0,
        };
      })
      .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
  });

  app.delete<{ Params: { name: string } }>("/volumes/:name", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const name = req.params.name;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) throw new HttpError(400, "bad_name", "Invalid volume name");
    if (name.startsWith("panel_caddy")) throw new HttpError(403, "protected", "Caddy’s certificate volume can’t be removed here");
    const containers = await listAllContainers(serverId, true);
    const users = containers.filter((c) => (c.Mounts ?? []).some((m) => m.Name === name));
    if (users.length) throw new HttpError(409, "in_use", `Attached to ${users.map((c) => c.Names?.[0]?.replace(/^\//, "")).join(", ")}`);
    try {
      await docker.getVolume(name).remove();
    } catch (err) {
      const e = err as { json?: { message?: string }; message: string };
      throw new HttpError(400, "docker_error", e.json?.message ?? e.message);
    }
    audit(req, { action: "volume.remove", targetType: "volume", targetId: name });
    return { ok: true };
  });

  // ── Networks ──
  app.get("/networks", async (req): Promise<NetworkDto[]> => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const nets = await docker.listNetworks();
    const detailed = await Promise.all(nets.map((n) => docker.getNetwork(n.Id).inspect().catch(() => n)));
    return detailed
      .map((n: Docker.NetworkInspectInfo) => ({
        id: n.Id,
        name: n.Name,
        driver: n.Driver,
        scope: n.Scope,
        builtin: isBuiltinNetwork(n.Name),
        createdAt: n.Created,
        containers: Object.entries(n.Containers ?? {}).map(([id, c]) => ({ id, name: c.Name, ipv4: c.IPv4Address?.split("/")[0] || null })),
      }))
      .sort((a, b) => Number(a.builtin) - Number(b.builtin) || a.name.localeCompare(b.name));
  });

  app.delete<{ Params: { id: string } }>("/networks/:id", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const net = await docker
      .getNetwork(req.params.id)
      .inspect()
      .catch(() => {
        throw new HttpError(404, "not_found", "Network not found");
      });
    if (isBuiltinNetwork(net.Name)) throw new HttpError(403, "protected", "Built-in network");
    if (Object.keys(net.Containers ?? {}).length) throw new HttpError(409, "in_use", "Network has connected containers");
    await docker.getNetwork(net.Id).remove();
    audit(req, { action: "network.remove", targetType: "network", targetId: net.Name });
    return { ok: true };
  });

  // ── Disk usage ──
  app.get("/system/df", async (req): Promise<DiskUsageDto> => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    type DF = {
      LayersSize?: number;
      Images?: { Size: number; SharedSize: number; Containers: number }[];
      Containers?: { SizeRw?: number; State: string }[];
      Volumes?: { UsageData?: { Size: number; RefCount: number } }[];
      BuildCache?: { Size: number; InUse: boolean; Shared: boolean }[];
    };
    const df = (await docker.df()) as DF;
    const images = df.Images ?? [];
    const containers = df.Containers ?? [];
    const volumes = df.Volumes ?? [];
    const cache = df.BuildCache ?? [];
    return {
      images: {
        count: images.length,
        active: images.filter((i) => i.Containers > 0).length,
        size: df.LayersSize ?? 0,
        reclaimable: images.filter((i) => i.Containers === 0).reduce((n, i) => n + Math.max(0, i.Size - Math.max(0, i.SharedSize)), 0),
      },
      containers: {
        count: containers.length,
        active: containers.filter((c) => c.State === "running").length,
        size: containers.reduce((n, c) => n + (c.SizeRw ?? 0), 0),
        reclaimable: containers.filter((c) => c.State !== "running").reduce((n, c) => n + (c.SizeRw ?? 0), 0),
      },
      volumes: {
        count: volumes.length,
        active: volumes.filter((v) => (v.UsageData?.RefCount ?? 0) > 0).length,
        size: volumes.reduce((n, v) => n + Math.max(0, v.UsageData?.Size ?? 0), 0),
        reclaimable: volumes.filter((v) => (v.UsageData?.RefCount ?? 0) === 0).reduce((n, v) => n + Math.max(0, v.UsageData?.Size ?? 0), 0),
      },
      buildCache: {
        count: cache.length,
        active: cache.filter((b) => b.InUse).length,
        size: cache.filter((b) => !b.Shared).reduce((n, b) => n + b.Size, 0),
        reclaimable: cache.filter((b) => !b.InUse && !b.Shared).reduce((n, b) => n + b.Size, 0),
      },
    };
  });

  app.post("/system/prune", async (req) => {
    const serverId = serverIdParam(req);
    const docker = dockerOf(serverId);
    const { category } = pruneSchema.parse(req.body);
    let reclaimed = 0;
    let removed = 0;
    // Never touch the panel's own containers/images.
    const notSystem = { label: [`${SYSTEM_LABEL}!=system`] };
    if (category === "dangling-images") {
      const r = await docker.pruneImages({ filters: { dangling: ["true"] } });
      reclaimed = r.SpaceReclaimed ?? 0;
      removed = r.ImagesDeleted?.length ?? 0;
    } else if (category === "stopped-containers") {
      // Like `docker container prune`, but spares system containers and containers of panel projects.
      const bySlug = projectsBySlug();
      const list = await docker.listContainers({ all: true, size: true, filters: notSystem });
      const victims = list.filter(
        (c) => ["exited", "created", "dead"].includes(c.State) && !bySlug.has(c.Labels?.[COMPOSE_PROJECT_LABEL] ?? ""),
      );
      for (const c of victims) {
        await docker.getContainer(c.Id).remove({ v: false }).catch(() => undefined);
        reclaimed += (c as { SizeRw?: number }).SizeRw ?? 0;
        removed++;
      }
    } else if (category === "build-cache") {
      const r = (await docker.pruneBuilder()) as { SpaceReclaimed?: number; CachesDeleted?: string[] };
      reclaimed = r.SpaceReclaimed ?? 0;
      removed = r.CachesDeleted?.length ?? 0;
    } else {
      // Named + anonymous volumes not used by any container. Caddy certs are always in use.
      const r = await docker.pruneVolumes({ filters: { all: ["true"] } });
      reclaimed = r.SpaceReclaimed ?? 0;
      removed = r.VolumesDeleted?.length ?? 0;
    }
    invalidateContainerCache(serverId);
    audit(req, { action: "system.prune", meta: { category, removed, reclaimed } });
    return { ok: true, removed, reclaimed };
  });
}
