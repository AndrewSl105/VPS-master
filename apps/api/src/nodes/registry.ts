import Docker from "dockerode";
import { eq, or } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../db/client";
import { projects, servers } from "../db/schema";
import { HttpError } from "../lib/errors";
import { CADDY_SOCKET, DOCKER_SOCKET, LocalTransport } from "./local";
import type { NodeStatus, NodeTransport } from "./types";

/** Id of the node the panel runs on (created by migration 0005). */
export const LOCAL_SERVER_ID = "local";

export type ServerRow = typeof servers.$inferSelect;

type StatusListener = (serverId: string, status: NodeStatus, prev: NodeStatus) => void;

/**
 * Lazily created transports and Docker clients, one per server. Phase 1 only knows the `local`
 * transport; ssh/agent nodes come in later phases.
 */
class NodeRegistry {
  private transports = new Map<string, NodeTransport>();
  private dockers = new Map<string, Docker>();
  private statuses = new Map<string, NodeStatus>();
  private listeners = new Set<StatusListener>();

  server(serverId: string): ServerRow {
    const row = db.select().from(servers).where(eq(servers.id, serverId)).get();
    if (!row) throw new HttpError(404, "server_not_found", `Server "${serverId}" not found`);
    return row;
  }

  /** Ids of all servers, local first. */
  ids(): string[] {
    const ids = db.select({ id: servers.id }).from(servers).all().map((s) => s.id);
    return ids.sort((a, b) => (a === LOCAL_SERVER_ID ? -1 : b === LOCAL_SERVER_ID ? 1 : a.localeCompare(b)));
  }

  get(serverId: string): NodeTransport {
    const cached = this.transports.get(serverId);
    if (cached) return cached;
    const row = this.server(serverId);
    let t: NodeTransport;
    if (row.transport === "local") t = new LocalTransport(row.id, this.docker(row.id));
    else throw new HttpError(501, "transport_unsupported", `The "${row.transport}" transport is not supported in this version yet`);
    this.transports.set(serverId, t);
    return t;
  }

  /** dockerode for a node. Local: the Docker socket itself. */
  docker(serverId: string): Docker {
    const cached = this.dockers.get(serverId);
    if (cached) return cached;
    const row = this.server(serverId);
    if (row.transport !== "local") {
      throw new HttpError(501, "transport_unsupported", `The "${row.transport}" transport is not supported in this version yet`);
    }
    const d = new Docker({ socketPath: DOCKER_SOCKET });
    this.dockers.set(serverId, d);
    return d;
  }

  /** Server id of a project (by id or slug). */
  serverIdOf(projectIdOrSlug: string): string {
    const row = db
      .select({ serverId: projects.serverId })
      .from(projects)
      .where(or(eq(projects.id, projectIdOrSlug), eq(projects.slug, projectIdOrSlug)))
      .get();
    if (!row) throw new HttpError(404, "not_found", "Project not found");
    return row.serverId;
  }

  forProject(projectIdOrSlug: string): NodeTransport {
    return this.get(this.serverIdOf(projectIdOrSlug));
  }

  /** Path of the unix socket the panel dials to reach this node's Caddy admin API. */
  caddyAdminSocket(serverId: string): string {
    const row = this.server(serverId);
    if (row.transport !== "local") {
      throw new HttpError(501, "transport_unsupported", `The "${row.transport}" transport is not supported in this version yet`);
    }
    return CADDY_SOCKET;
  }

  status(serverId: string): NodeStatus {
    return this.statuses.get(serverId) ?? "connecting";
  }

  onStatusChange(fn: StatusListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private setStatus(serverId: string, status: NodeStatus, message: string | null = null) {
    const prev = this.status(serverId);
    this.statuses.set(serverId, status);
    const dbStatus = status === "connecting" ? "offline" : status;
    db.update(servers)
      .set({ status: dbStatus, statusMessage: message, ...(status === "online" ? { lastSeenAt: new Date() } : {}), updatedAt: new Date() })
      .where(eq(servers.id, serverId))
      .run();
    if (prev !== status) for (const fn of this.listeners) fn(serverId, status, prev);
  }

  /** Ping every node; updates status, servers.status/last_seen_at and notifies listeners. */
  async checkAll(log?: FastifyBaseLogger) {
    for (const id of this.ids()) {
      try {
        const { ok } = await this.get(id).ping();
        this.setStatus(id, ok ? "online" : "offline", ok ? null : "Docker is not reachable");
      } catch (err) {
        log?.warn({ err, serverId: id }, "node check failed");
        this.setStatus(id, "error", (err as Error).message);
      }
    }
  }

  startHealthLoop(log?: FastifyBaseLogger, intervalMs = 30_000) {
    void this.checkAll(log);
    setInterval(() => void this.checkAll(log), intervalMs).unref();
  }
}

export const nodes = new NodeRegistry();

/**
 * Server id from a request's `:serverId` route param (validated, 404 if unknown); routes mounted
 * without the param (the pre-0.11 paths) act on the local node.
 */
export function serverIdParam(req: { params: unknown }): string {
  const sid = (req.params as { serverId?: string } | undefined)?.serverId;
  return sid ? nodes.server(sid).id : LOCAL_SERVER_ID;
}
