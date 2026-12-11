import http from "node:http";
import fs from "node:fs";
import tls from "node:tls";
import { asc, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client";
import { domains, projects } from "../../db/schema";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, docker, SYSTEM_LABEL } from "../../lib/docker";

export const CADDY_SOCKET = process.env.CADDY_ADMIN_SOCKET ?? "/run/caddy-admin/admin.sock";
/** The panel's own network (panel + Caddy). Projects used to share it; now each has its own, below. */
export const PROXY_NETWORK = "panel_proxy";
const CADDY_HOST = process.env.CADDY_HOST ?? "caddy";
const CADDY_CONTAINER = process.env.CADDY_CONTAINER ?? "panel-caddy";

/** Network alias a service gets on its project's proxy network; Caddy dials `<alias>:<port>`. */
export const proxyAlias = (slug: string, service: string) => `p-${slug}-${service}`.toLowerCase().replace(/[^a-z0-9.-]/g, "-");

/**
 * Network between Caddy and one project's services that have a domain. Per project, not shared: on a
 * shared network every project's `be`, `web`, `db`… answer to the same service name, so a container
 * could reach another project's service with the same name (Docker DNS returns all of them).
 */
export const projectProxyNetwork = (slug: string) => `${PROXY_NETWORK}_${slug}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");

/** The panel's network or a project proxy network: managed by the panel, not removable from the UI. */
export const isProxyNetwork = (name: string) => name === PROXY_NETWORK || name.startsWith(`${PROXY_NETWORK}_`);

const alreadyThere = (err: unknown) => /already exists|already attached|endpoint with name/i.test((err as Error)?.message ?? "");

/**
 * Create the project's proxy network if needed and connect Caddy to it. Throws if the network cannot be
 * created (a deploy that needs it cannot start); returns an error message if Caddy could not be connected
 * (routes to this project fail until it is; every syncCaddy retries).
 */
export async function ensureProjectProxyNetwork(slug: string): Promise<{ name: string; caddyError: string | null }> {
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
  if (containers.some((c) => c.Name === CADDY_CONTAINER)) return { name, caddyError: null };
  const caddyError = await docker
    .getNetwork(name)
    .connect({ Container: CADDY_CONTAINER })
    .then(
      () => null,
      (err) => (alreadyThere(err) ? null : `Could not connect ${CADDY_CONTAINER} to ${name}: ${(err as Error).message}`),
    );
  return { name, caddyError };
}

/** Make sure Caddy is on the proxy network of every project with a domain (e.g. after Caddy was recreated). */
export async function ensureProxyNetworks(log?: FastifyBaseLogger) {
  const slugs = db
    .selectDistinct({ slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .all()
    .map((r) => r.slug);
  for (const slug of slugs) {
    const res = await ensureProjectProxyNetwork(slug).catch((err: Error) => ({ name: projectProxyNetwork(slug), caddyError: err.message }));
    if (res.caddyError) log?.warn(res.caddyError);
  }
}

/** Disconnect Caddy from a project's proxy network and remove it (project deleted). Best effort. */
export async function removeProjectProxyNetwork(slug: string) {
  const net = docker.getNetwork(projectProxyNetwork(slug));
  await net.disconnect({ Container: CADDY_CONTAINER, Force: true }).catch(() => undefined);
  await net.remove().catch(() => undefined);
}

function admin(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: CADDY_SOCKET,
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

export const caddyAvailable = () => fs.existsSync(CADDY_SOCKET);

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
export function buildCaddyConfigFrom(input: { panelDomain?: string | null; email?: string | null; domains: RouteDomain[] }) {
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
    admin: { listen: `unix/${CADDY_SOCKET}` },
    apps: {
      http: { servers: { srv0: { listen: [":443"], routes } } },
      tls: { automation: { policies: [{ issuers: [{ module: "acme", ...(email ? { email } : {}) }] }] } },
    },
  };
}

/** Config from the database: only domains whose DNS is ready (active) or already routed (error). */
export function buildCaddyConfig() {
  const rows = db
    .select({ d: domains, slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .where(inArray(domains.status, ["active", "error"]))
    .orderBy(asc(domains.hostname))
    .all();
  return buildCaddyConfigFrom({
    panelDomain: process.env.PANEL_DOMAIN,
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

let lastPushed = "";

/** Push config to Caddy if it differs from what Caddy runs now. Returns null on success or an error message. */
export async function syncCaddy(log?: FastifyBaseLogger, force = false): Promise<string | null> {
  if (!caddyAvailable()) return "Caddy admin socket not found (is the caddy container running with the panel's compose file?)";
  // A recreated Caddy container (install.sh --update) has lost its project networks: reconnect first.
  await ensureProxyNetworks(log);
  const desired = buildCaddyConfig();
  const desiredText = JSON.stringify(desired);
  try {
    if (!force) {
      const cur = await admin("GET", "/config/");
      if (cur.status === 200 && lastPushed === desiredText && cur.text.trim() === lastPushed) return null;
    }
    const res = await admin("POST", "/load", desired);
    if (res.status >= 300) {
      const msg = `Caddy rejected the config (${res.status}): ${res.text.slice(0, 300)}`;
      log?.error(msg);
      return msg;
    }
    const after = await admin("GET", "/config/");
    lastPushed = after.text.trim();
    log?.info({ routes: desired.apps.http.servers.srv0.routes.length }, "caddy config synced");
    return null;
  } catch (err) {
    const msg = `Caddy admin API unreachable: ${(err as Error).message}`;
    log?.warn(msg);
    return msg;
  }
}

export function startCaddySync(log: FastifyBaseLogger) {
  // Caddy starts after the panel is healthy; try soon, then keep it converged.
  setTimeout(() => void syncCaddy(log, true), 5_000).unref();
  setInterval(() => void syncCaddy(log), 5 * 60_000).unref();
}

/** Connect running containers of a service to its project's proxy network (with its alias) right away. */
export async function attachServiceToProxy(slug: string, service: string) {
  // Best effort throughout: the next deploy attaches it via the compose override anyway.
  const ensured = await ensureProjectProxyNetwork(slug).catch(() => null);
  if (!ensured) return;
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

/** Ask Caddy (via TLS with SNI) which certificate it serves for a hostname. */
export function certStatus(hostname: string): Promise<CertInfo> {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: CADDY_HOST, port: 443, servername: hostname, rejectUnauthorized: false, timeout: 4000 }, () => {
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
