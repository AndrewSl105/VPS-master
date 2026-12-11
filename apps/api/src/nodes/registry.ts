import path from "node:path";
import Docker from "dockerode";
import { eq, or } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../db/client";
import { projects, servers } from "../db/schema";
import { decrypt } from "../lib/crypto";
import { HttpError } from "../lib/errors";
import { CADDY_SOCKET, DOCKER_SOCKET, LocalTransport } from "./local";
import { panelRunDir, SocketProxy } from "./socket-proxy";
import { HostKeyMismatchError, SshTransport } from "./ssh";
import { AgentTransport } from "./agent/transport";
import type { NodeStatus, NodeTransport } from "./types";

/** Id of the node the panel runs on (created by migration 0005). */
export const LOCAL_SERVER_ID = "local";

export type ServerRow = typeof servers.$inferSelect;

type StatusListener = (serverId: string, status: NodeStatus, prev: NodeStatus) => void;

/** A remote server is provisioned once onboarding finished (it records the Docker version last). */
export const isProvisioned = (row: ServerRow) => row.transport === "local" || (!!row.dockerVersion && row.status !== "onboarding");

/**
 * Lazily created transports, Docker clients and socket proxies, one per server.
 * Remote nodes get local unix-socket proxies (Docker, Caddy admin) so dockerode and the Caddy client
 * work the same for every transport.
 */
class NodeRegistry {
  private transports = new Map<string, NodeTransport>();
  private dockers = new Map<string, Docker>();
  private proxies = new Map<string, SocketProxy>();
  private statuses = new Map<string, NodeStatus>();
  private listeners = new Set<StatusListener>();
  private resetListeners = new Set<(serverId: string) => void>();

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

  /** Ids of servers that finished onboarding (samplers, Caddy sync, cleanup walk these). */
  readyIds(): string[] {
    return this.ids().filter((id) => isProvisioned(this.server(id)));
  }

  get(serverId: string): NodeTransport {
    const cached = this.transports.get(serverId);
    if (cached) return cached;
    const row = this.server(serverId);
    let t: NodeTransport;
    if (row.transport === "local") t = new LocalTransport(row.id, this.docker(row.id));
    else if (row.transport === "ssh") {
      if (!row.sshPrivateKeyEnc || !row.hostKeyFingerprint || !row.host || !row.username) {
        throw new HttpError(409, "server_not_ready", `Server "${row.name}" is not set up yet`);
      }
      t = new SshTransport({
        serverId: row.id,
        target: {
          host: row.host,
          port: row.port ?? 22,
          username: row.username,
          auth: { privateKey: decrypt(row.sshPrivateKeyEnc) },
          hostKeyFingerprint: row.hostKeyFingerprint,
        },
        useSudo: row.useSudo,
        dataDir: row.dataDir,
        onStatus: (status, message) => this.setStatus(row.id, status, message),
      });
    } else if (row.transport === "agent") {
      if (!row.agentPublicKey) throw new HttpError(409, "server_not_ready", `Server "${row.name}" has no enrolled agent yet`);
      t = new AgentTransport(row.id, row.dataDir);
    } else throw new HttpError(501, "transport_unsupported", `The "${row.transport}" transport is not supported`);
    this.transports.set(serverId, t);
    return t;
  }

  private proxy(serverId: string, target: "docker" | "caddy-admin"): string {
    const key = `${serverId}/${target}`;
    const existing = this.proxies.get(key);
    if (existing) return existing.socketPath;
    const transport = this.get(serverId);
    const p = new SocketProxy(path.join(panelRunDir(), `${serverId}-${target === "docker" ? "d" : "c"}.sock`), () => transport.openSocket(target));
    this.proxies.set(key, p);
    return p.socketPath;
  }

  /** dockerode for a node. Local: the Docker socket itself; remote: the local proxy socket. */
  docker(serverId: string): Docker {
    const cached = this.dockers.get(serverId);
    if (cached) return cached;
    const row = this.server(serverId);
    const socketPath = row.transport === "local" ? DOCKER_SOCKET : this.proxy(serverId, "docker");
    const d = new Docker({ socketPath });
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
    return row.transport === "local" ? CADDY_SOCKET : this.proxy(serverId, "caddy-admin");
  }

  /**
   * Forget everything cached for a server (after a new key, a new host key, removal). The next use
   * builds a fresh transport from the database.
   */
  async reset(serverId: string) {
    const t = this.transports.get(serverId);
    this.transports.delete(serverId);
    this.dockers.delete(serverId);
    for (const [key, p] of this.proxies) {
      if (key.startsWith(`${serverId}/`)) {
        p.close();
        this.proxies.delete(key);
      }
    }
    this.statuses.delete(serverId);
    for (const fn of this.resetListeners) fn(serverId);
    await t?.close().catch(() => undefined);
  }

  onReset(fn: (serverId: string) => void) {
    this.resetListeners.add(fn);
    return () => this.resetListeners.delete(fn);
  }

  status(serverId: string): NodeStatus {
    return this.statuses.get(serverId) ?? "connecting";
  }

  onStatusChange(fn: StatusListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setStatus(serverId: string, status: NodeStatus, message: string | null = null) {
    const prev = this.status(serverId);
    this.statuses.set(serverId, status);
    const row = db.select({ status: servers.status, dockerVersion: servers.dockerVersion, transport: servers.transport }).from(servers).where(eq(servers.id, serverId)).get();
    if (!row) return;
    // While onboarding runs (or after it failed) the onboarding job owns servers.status.
    if (row.transport !== "local" && (row.status === "onboarding" || !row.dockerVersion)) return;
    const dbStatus = status === "connecting" ? "offline" : status;
    db.update(servers)
      .set({ status: dbStatus, statusMessage: message, ...(status === "online" ? { lastSeenAt: new Date() } : {}), updatedAt: new Date() })
      .where(eq(servers.id, serverId))
      .run();
    if (prev !== status) for (const fn of this.listeners) fn(serverId, status, prev);
  }

  /** Ping one node; updates its status. */
  async check(serverId: string, log?: FastifyBaseLogger): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    try {
      const r = (await this.get(serverId).ping()) as { ok: boolean; latencyMs: number; error?: string; docker?: { ok: boolean; error?: string } };
      // An agent can be online while Docker is stopped: online, with the reason as the message.
      const dockerDown = r.ok && r.docker && !r.docker.ok ? (r.docker.error ?? "Docker is not running") : null;
      this.setStatus(serverId, r.ok ? "online" : "offline", r.ok ? dockerDown : (r.error ?? "Docker is not reachable"));
      return { ...r, error: r.error ?? dockerDown ?? undefined };
    } catch (err) {
      if (err instanceof HostKeyMismatchError) this.setStatus(serverId, "host_key_mismatch", err.message);
      else {
        log?.warn({ err, serverId }, "node check failed");
        this.setStatus(serverId, "error", (err as Error).message);
      }
      return { ok: false, latencyMs: 0, error: (err as Error).message };
    }
  }

  private checking = new Set<string>();

  /** Ping every provisioned node in parallel; a node whose last check is still running is skipped. */
  async checkAll(log?: FastifyBaseLogger) {
    await Promise.all(
      this.readyIds()
        .filter((id) => !this.checking.has(id))
        .map(async (id) => {
          this.checking.add(id);
          try {
            await this.check(id, log);
          } finally {
            this.checking.delete(id);
          }
        }),
    );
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
