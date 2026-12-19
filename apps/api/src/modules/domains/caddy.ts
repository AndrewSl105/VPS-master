import http from "node:http";
import fs from "node:fs";
import tls from "node:tls";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client";
import { domains, projects } from "../../db/schema";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, dockerOf, SYSTEM_LABEL } from "../../lib/docker";
import { CADDY_SOCKET } from "../../nodes/local";
import { LOCAL_SERVER_ID, nodes } from "../../nodes/registry";
import { isSameMachine } from "../servers/same-machine";

/**
 * Two different socket paths, never to be mixed up:
 * - CADDY_SOCKET: where Caddy listens for its admin API *inside its own container* (`admin.listen`
 *   in the pushed config). Pushing another path there would move the admin API out of reach.
 * - nodes.caddyAdminSocket(serverId): the path the panel dials to reach that node's admin API
 *   (for local both are the same file).
 */
export { CADDY_SOCKET };
/** The node's own network (Caddy, and on the panel's server the panel). Projects used to share it; now each has its own, below. */
export const PROXY_NETWORK = "panel_proxy";
const CADDY_HOST = process.env.CADDY_HOST ?? "caddy";
/** Caddy's container on a node: the panel's own stack locally, the panel-node stack elsewhere. */
const caddyContainerOf = (serverId: string) => (serverId === LOCAL_SERVER_ID ? (process.env.CADDY_CONTAINER ?? "panel-caddy") : "panel-node-caddy");

/** Admin socket inside a remote node's Caddy container (panel-node stack); on the host: /run/panel-node/caddy/admin.sock. */
export const NODE_CADDY_SOCKET = "/run/caddy-admin/admin.sock";

/** The node whose Caddy also serves the panel's own domain. */
export const PANEL_SERVER_ID = LOCAL_SERVER_ID;

/** Network alias a service gets on its project's proxy network; Caddy dials `<alias>:<port>`. */
export const proxyAlias = (slug: string, service: string) => `p-${slug}-${service}`.toLowerCase().replace(/[^a-z0-9.-]/g, "-");

/**
 * Network between Caddy and one project's services that have a domain, on the project's server. Per
 * project, not shared: on a shared network every project's `be`, `web`, `db`… answer to the same
 * service name, so a container could reach another project's service with the same name (Docker DNS
 * returns all of them).
 */
export const projectProxyNetwork = (slug: string) => `${PROXY_NETWORK}_${slug}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");

/** The node's network or a project proxy network: managed by the panel, not removable from the UI. */
export const isProxyNetwork = (name: string) => name === PROXY_NETWORK || name.startsWith(`${PROXY_NETWORK}_`);

const alreadyThere = (err: unknown) => /already exists|already attached|endpoint with name/i.test((err as Error)?.message ?? "");

/**
 * Create the project's proxy network on its server if needed and connect that server's Caddy to it.
 * Throws if the network cannot be created (a deploy that needs it cannot start); returns an error
 * message if Caddy could not be connected (routes to this project fail until it is; every syncCaddy retries).
 */
export async function ensureProjectProxyNetwork(serverId: string, slug: string): Promise<{ name: string; caddyError: string | null }> {
  const docker = dockerOf(serverId);
  const caddy = caddyContainerOf(serverId);
  const name = projectProxyNetwork(slug);
  let info = await docker
    .getNetwork(name)
    .inspect()
    .catch(() => null);
  if (!info) {
    await docker
      .createNetwork({ Name: name, Driver: "bridge", CheckDuplicate: true, Labels: { [SYSTEM_LABEL]: "system", "panel.project": slug } })
      .catch((err) => {
        if (!alreadyThere(err)) throw err;
      });
    info = await docker.getNetwork(name).inspect();
  }
  const containers = Object.values((info.Containers ?? {}) as Record<string, { Name?: string }>);
  if (containers.some((c) => c.Name === caddy)) return { name, caddyError: null };
  const caddyError = await docker
    .getNetwork(name)
    .connect({ Container: caddy })
    .then(
      () => null,
      (err) => (alreadyThere(err) ? null : `Could not connect ${caddy} to ${name}: ${(err as Error).message}`),
    );
  return { name, caddyError };
}

/** Make sure a node's Caddy is on the proxy network of every project there with a domain (e.g. after Caddy was recreated). */
export async function ensureProxyNetworks(serverId: string, log?: FastifyBaseLogger) {
  const slugs = db
    .selectDistinct({ slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .where(eq(projects.serverId, serverId))
    .all()
    .map((r) => r.slug);
  for (const slug of slugs) {
    const res = await ensureProjectProxyNetwork(serverId, slug).catch((err: Error) => ({ name: projectProxyNetwork(slug), caddyError: err.message }));
    if (res.caddyError) log?.warn({ serverId }, res.caddyError);
  }
}

/** Disconnect Caddy from a project's proxy network and remove it (project deleted). Best effort. */
export async function removeProjectProxyNetwork(serverId: string, slug: string) {
  const net = dockerOf(serverId).getNetwork(projectProxyNetwork(slug));
  await net.disconnect({ Container: caddyContainerOf(serverId), Force: true }).catch(() => undefined);
  await net.remove().catch(() => undefined);
}

function admin(serverId: string, method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: nodes.caddyAdminSocket(serverId),
        path,
        method,
        // Caddy's admin API checks Host/Origin; for a unix socket any fixed host works.
        headers: { host: "caddy-admin", "content-type": "application/json", ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}) },
        timeout: 15_000,
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Caddy admin API timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function caddyAvailable(serverId: string): boolean {
  try {
    return fs.existsSync(nodes.caddyAdminSocket(serverId));
  } catch {
    return false;
  }
}

export interface RouteDomain {
  hostname: string;
  /** host:port Caddy proxies to. */
  dial: string;
  maxBodyMb?: number | null;
  readTimeoutSec?: number | null;
  writeTimeoutSec?: number | null;
  redirectWww?: boolean;
  /** www.<host> passed its own DNS check (only then is it routed and certified). */
  wwwDnsOk?: boolean;
  basicAuthUser?: string | null;
  basicAuthHash?: string | null;
}

const NS = 1_000_000_000;

/**
 * Pure: full Caddy JSON config. The panel's own site is always the first route; only the domains passed
 * in get routes (callers pass active ones), so Caddy requests certificates only for those hostnames.
 * reverse_proxy keeps the original Host and adds X-Forwarded-For/Proto/Host (Caddy defaults) — S3
 * presigned URLs depend on Host, so no header rewriting here.
 */
export function buildCaddyConfigFrom(input: {
  panelDomain?: string | null;
  email?: string | null;
  domains: RouteDomain[];
  /** Caddy's admin socket inside its container (default: the panel stack's). */
  adminSocket?: string;
}) {
  const { panelDomain, email } = input;
  const securityHeaders = { handler: "headers", response: { set: { "Strict-Transport-Security": ["max-age=31536000"] }, delete: ["Server"] } };
  const encode = { handler: "encode", encodings: { zstd: {}, gzip: {} } };
  const site = (host: string, handle: unknown[]) => ({ match: [{ host: [host] }], handle: [{ handler: "subroute", routes: [{ handle }] }], terminal: true });

  const proxy = (d: RouteDomain) => {
    const handle: unknown[] = [securityHeaders, encode];
    if (d.maxBodyMb) handle.push({ handler: "request_body", max_size: Math.round(d.maxBodyMb * 1_000_000) });
    if (d.basicAuthUser && d.basicAuthHash) {
      handle.push({
        handler: "authentication",
        providers: { http_basic: { accounts: [{ username: d.basicAuthUser, password: d.basicAuthHash }], hash: { algorithm: "bcrypt" }, hash_cache: {} } },
      });
    }
    const rp: Record<string, unknown> = { handler: "reverse_proxy", upstreams: [{ dial: d.dial }] };
    if (d.readTimeoutSec || d.writeTimeoutSec) {
      rp.transport = {
        protocol: "http",
        ...(d.readTimeoutSec ? { read_timeout: d.readTimeoutSec * NS } : {}),
        ...(d.writeTimeoutSec ? { write_timeout: d.writeTimeoutSec * NS } : {}),
      };
    }
    handle.push(rp);
    return site(d.hostname, handle);
  };
  const wwwRedirect = (d: RouteDomain) =>
    site(`www.${d.hostname}`, [{ handler: "static_response", status_code: 301, headers: { Location: [`https://${d.hostname}{http.request.uri}`] } }]);

  const routes: unknown[] = [];
  if (panelDomain) routes.push(site(panelDomain, [securityHeaders, encode, { handler: "reverse_proxy", upstreams: [{ dial: "panel:8080" }] }]));
  for (const d of [...input.domains].sort((a, b) => a.hostname.localeCompare(b.hostname))) {
    if (d.hostname === panelDomain) continue;
    if (d.redirectWww && d.wwwDnsOk) routes.push(wwwRedirect(d));
    routes.push(proxy(d));
  }

  return {
    admin: { listen: `unix/${input.adminSocket ?? CADDY_SOCKET}` },
    apps: {
      http: { servers: { srv0: { listen: [":443"], routes } } },
      tls: { automation: { policies: [{ issuers: [{ module: "acme", ...(email ? { email } : {}) }] }] } },
    },
  };
}

/**
 * Config for one node from the database: only domains of projects on that node whose DNS is ready
 * (active) or already routed (error). The panel's own domain only goes to the panel's node.
 */
export function buildCaddyConfig(serverId: string = LOCAL_SERVER_ID) {
  const rows = db
    .select({ d: domains, slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .where(and(inArray(domains.status, ["active", "error"]), eq(projects.serverId, serverId)))
    .orderBy(asc(domains.hostname))
    .all();
  return buildCaddyConfigFrom({
    panelDomain: serverId === PANEL_SERVER_ID ? process.env.PANEL_DOMAIN : null,
    adminSocket: nodes.server(serverId).transport === "local" ? CADDY_SOCKET : NODE_CADDY_SOCKET,
    email: process.env.ACME_EMAIL,
    domains: rows.map(({ d, slug }) => ({
      hostname: d.hostname,
      dial: `${proxyAlias(slug, d.serviceName)}:${d.containerPort}`,
      maxBodyMb: d.maxBodyMb,
      readTimeoutSec: d.readTimeoutSec,
      writeTimeoutSec: d.writeTimeoutSec,
      redirectWww: d.redirectWww,
      wwwDnsOk: d.wwwDnsOk,
      basicAuthUser: d.basicAuthUser,
      basicAuthHash: d.basicAuthHash,
    })),
  });
}

/** Pure: the hostnames a Caddy JSON config routes (every `match.host` of every HTTP server). */
export function routedHostnames(config: unknown): string[] {
  const out = new Set<string>();
  const httpServers = (config as { apps?: { http?: { servers?: Record<string, { routes?: unknown[] }> } } } | null)?.apps?.http?.servers ?? {};
  for (const srv of Object.values(httpServers)) {
    for (const route of srv?.routes ?? []) {
      for (const m of (route as { match?: { host?: unknown }[] })?.match ?? []) {
        if (Array.isArray(m?.host)) for (const h of m.host) if (typeof h === "string") out.add(h.toLowerCase());
      }
    }
  }
  return [...out];
}

/**
 * Hostnames this node's Caddy routes now that belong to projects of ANOTHER server record on the same
 * machine. Such a Caddy is shared by two records: pushing this record's config would drop the other's
 * routes (an SSH record and an agent record of one VPS once wiped every domain this way).
 */
export function foreignRoutesOnSharedCaddy(serverId: string, routed: string[]): { hostname: string; server: string }[] {
  if (!routed.length) return [];
  const me = nodes.server(serverId);
  const owners = db
    .select({ hostname: domains.hostname, serverId: projects.serverId })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .where(inArray(domains.hostname, routed))
    .all()
    .filter((r) => r.serverId !== serverId);
  const out: { hostname: string; server: string }[] = [];
  for (const o of owners) {
    const other = nodes.server(o.serverId);
    if (isSameMachine(me, other)) out.push({ hostname: o.hostname, server: other.name });
  }
  return out;
}

/** Per node: the config text Caddy reported after our last push. */
const lastPushed = new Map<string, string>();

/**
 * Push a node's config to its Caddy if it differs from what Caddy runs now. Returns null on success or
 * an error message.
 */
export async function syncCaddy(serverId: string, log?: FastifyBaseLogger, force = false): Promise<string | null> {
  if (!caddyAvailable(serverId)) return "Caddy admin socket not found (is the caddy container running with the panel's compose file?)";
  // A recreated Caddy container (install.sh --update, node stack update) has lost its project networks: reconnect first.
  await ensureProxyNetworks(serverId, log);
  const desired = buildCaddyConfig(serverId);
  const desiredText = JSON.stringify(desired);
  try {
    const cur = await admin(serverId, "GET", "/config/");
    if (!force) {
      const last = lastPushed.get(serverId);
      if (cur.status === 200 && last === desiredText && cur.text.trim() === last) return null;
    }
    if (cur.status === 200) {
      let running: unknown = null;
      try {
        running = JSON.parse(cur.text);
      } catch {
        // Unreadable config: nothing to protect, push ours.
      }
      const foreign = foreignRoutesOnSharedCaddy(serverId, routedHostnames(running));
      if (foreign.length) {
        const servers = [...new Set(foreign.map((f) => `"${f.server}"`))].join(", ");
        const msg =
          `Not updating Caddy: it also serves ${foreign.map((f) => f.hostname).join(", ")} of ${servers}, the same machine added twice. ` +
          `Remove the duplicate server record with "Only detach".`;
        log?.error({ serverId, foreign }, msg);
        return msg;
      }
    }
    const res = await admin(serverId, "POST", "/load", desired);
    if (res.status >= 300) {
      const msg = `Caddy rejected the config (${res.status}): ${res.text.slice(0, 300)}`;
      log?.error({ serverId }, msg);
      return msg;
    }
    const after = await admin(serverId, "GET", "/config/");
    lastPushed.set(serverId, after.text.trim());
    log?.info({ serverId, routes: desired.apps.http.servers.srv0.routes.length }, "caddy config synced");
    return null;
  } catch (err) {
    const msg = `Caddy admin API unreachable: ${(err as Error).message}`;
    log?.warn({ serverId }, msg);
    return msg;
  }
}

/** Sync every node one after another. Returns the first error (prefixed with the server) or null. */
export async function syncAllCaddy(log?: FastifyBaseLogger, force = false): Promise<string | null> {
  let first: string | null = null;
  const ids = nodes.readyIds();
  const many = ids.length > 1;
  for (const id of ids) {
    const err = await syncCaddy(id, log, force);
    if (err && !first) first = many ? `${nodes.server(id).name}: ${err}` : err;
  }
  return first;
}

export function startCaddySync(log: FastifyBaseLogger) {
  // Caddy starts after the panel is healthy; try soon, then keep it converged.
  setTimeout(() => void syncAllCaddy(log, true), 5_000).unref();
  setInterval(() => void syncAllCaddy(log), 5 * 60_000).unref();
  // A node that comes back gets its config right away.
  nodes.onStatusChange((serverId, status, prev) => {
    if (status === "online" && prev !== "online" && prev !== "connecting") void syncCaddy(serverId, log, true);
  });
}

/** Connect running containers of a service to its project's proxy network (with its alias) right away. */
export async function attachServiceToProxy(serverId: string, slug: string, service: string) {
  // Best effort throughout: the next deploy attaches it via the compose override anyway.
  const ensured = await ensureProjectProxyNetwork(serverId, slug).catch(() => null);
  if (!ensured) return;
  const docker = dockerOf(serverId);
  const list = await docker
    .listContainers({
      all: true,
      filters: { label: [`${COMPOSE_PROJECT_LABEL}=${slug}`, `${COMPOSE_SERVICE_LABEL}=${service}`] },
    })
    .catch(() => []);
  const net = docker.getNetwork(ensured.name);
  for (const c of list) {
    if (c.NetworkSettings?.Networks?.[ensured.name]) continue;
    await net.connect({ Container: c.Id, EndpointConfig: { Aliases: [proxyAlias(slug, service)] } }).catch(() => undefined);
  }
}

export interface CertInfo {
  status: "issued" | "pending" | "error" | "unknown";
  issuer: string | null;
  expiresAt: string | null;
}

/**
 * Address to reach a node's Caddy on :443. Local: the caddy container on the shared network.
 * Other nodes: their public IP.
 */
export function caddyHostOf(serverId: string): string {
  if (serverId === LOCAL_SERVER_ID) return CADDY_HOST;
  const s = nodes.server(serverId);
  return s.publicIpv4 ?? s.publicIpv6 ?? s.host ?? CADDY_HOST;
}

/** Ask a node's Caddy (via TLS with SNI) which certificate it serves for a hostname. */
export function certStatus(serverId: string, hostname: string): Promise<CertInfo> {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: caddyHostOf(serverId), port: 443, servername: hostname, rejectUnauthorized: false, timeout: 4000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      if (!cert || !cert.subject) return resolve({ status: "pending", issuer: null, expiresAt: null });
      const names = [cert.subject.CN, ...(cert.subjectaltname ?? "").split(", ").map((s) => s.replace(/^DNS:/, ""))];
      const issuer = [cert.issuer?.O, cert.issuer?.CN].filter(Boolean).join(" ") || null;
      const matches = names.includes(hostname);
      const local = /Caddy Local Authority/i.test(issuer ?? "");
      resolve({
        status: matches && !local ? "issued" : "pending",
        issuer,
        expiresAt: cert.valid_to ? new Date(cert.valid_to).toISOString() : null,
      });
    });
    sock.on("error", () => resolve({ status: "pending", issuer: null, expiresAt: null }));
    sock.on("timeout", () => {
      sock.destroy();
      resolve({ status: "unknown", issuer: null, expiresAt: null });
    });
  });
}

/** Is the node's Caddy admin API answering? Null on success, or the error. */
export async function caddyPing(serverId: string): Promise<string | null> {
  try {
    const r = await admin(serverId, "GET", "/config/");
    return r.status === 200 ? null : `Caddy admin API answered ${r.status}`;
  } catch (err) {
    return `Caddy admin API unreachable: ${(err as Error).message}`;
  }
}
