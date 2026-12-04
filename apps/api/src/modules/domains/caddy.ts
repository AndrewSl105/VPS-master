import http from "node:http";
import fs from "node:fs";
import tls from "node:tls";
import { asc, eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../../db/client";
import { domains, projects } from "../../db/schema";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL, docker } from "../../lib/docker";

export const CADDY_SOCKET = process.env.CADDY_ADMIN_SOCKET ?? "/run/caddy-admin/admin.sock";
export const PROXY_NETWORK = "panel_proxy";
const CADDY_HOST = process.env.CADDY_HOST ?? "caddy";

/** Network alias a service gets on panel_proxy; Caddy dials `<alias>:<port>`. */
export const proxyAlias = (slug: string, service: string) => `p-${slug}-${service}`.toLowerCase().replace(/[^a-z0-9.-]/g, "-");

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

/** Full Caddy JSON config: the panel itself + every project domain. */
export function buildCaddyConfig() {
  const panelDomain = process.env.PANEL_DOMAIN;
  const email = process.env.ACME_EMAIL;
  const rows = db
    .select({ hostname: domains.hostname, service: domains.serviceName, port: domains.containerPort, slug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .orderBy(asc(domains.hostname))
    .all();

  const securityHeaders = { handler: "headers", response: { set: { "Strict-Transport-Security": ["max-age=31536000"] }, delete: ["Server"] } };
  const encode = { handler: "encode", encodings: { zstd: {}, gzip: {} } };
  const route = (host: string, dial: string) => ({
    match: [{ host: [host] }],
    handle: [{ handler: "subroute", routes: [{ handle: [securityHeaders, encode, { handler: "reverse_proxy", upstreams: [{ dial }] }] }] }],
    terminal: true,
  });

  const routes = [
    ...(panelDomain ? [route(panelDomain, "panel:8080")] : []),
    ...rows.filter((r) => r.hostname !== panelDomain).map((r) => route(r.hostname, `${proxyAlias(r.slug, r.service)}:${r.port}`)),
  ];

  return {
    admin: { listen: `unix/${CADDY_SOCKET}` },
    apps: {
      http: { servers: { srv0: { listen: [":443"], routes } } },
      tls: {
        automation: {
          policies: [{ issuers: [{ module: "acme", ...(email ? { email } : {}) }] }],
        },
      },
    },
  };
}

let lastPushed = "";

/** Push config to Caddy if it differs from what Caddy runs now. Returns null on success or an error message. */
export async function syncCaddy(log?: FastifyBaseLogger, force = false): Promise<string | null> {
  if (!caddyAvailable()) return "Caddy admin socket not found (is the caddy container running with the panel's compose file?)";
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

/** Connect running containers of a service to panel_proxy (with its alias) right away. */
export async function attachServiceToProxy(slug: string, service: string) {
  const list = await docker.listContainers({
    all: true,
    filters: { label: [`${COMPOSE_PROJECT_LABEL}=${slug}`, `${COMPOSE_SERVICE_LABEL}=${service}`] },
  });
  const net = docker.getNetwork(PROXY_NETWORK);
  for (const c of list) {
    if (c.NetworkSettings?.Networks?.[PROXY_NETWORK]) continue;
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
