import { asc, eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import bcrypt from "bcryptjs";
import {
  domainSchema,
  domainUpdateSchema,
  hostnameSchema,
  type ComposeServiceInfo,
  type DnsCheckResult,
  type DomainDto,
  type DomainInput,
  type DomainUpdate,
} from "@panel/shared";
import { db } from "../../db/client";
import { domains, projects } from "../../db/schema";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { composeConfig } from "../deploy/compose";
import { resolveAlertsFor } from "../metrics/store";
import { nodes } from "../../nodes/registry";
import { attachServiceToProxy, syncAllCaddy, syncCaddy } from "./caddy";
import { checkDns, serverIps } from "./dns";

/**
 * Domain operations shared by the HTTP API and the MCP tools. Callers pass an `actor` that writes the
 * audit entry (session user or API token), so both paths audit the same actions.
 */
export type Actor = (action: string, meta: Record<string, unknown>, targetProjectId?: string) => void;

type DomainRow = typeof domains.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type Row = DomainRow & { projectName: string; projectSlug: string; serverId: string };

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

export function toDomainDto(r: Row): DomainDto {
  return {
    id: r.id,
    projectId: r.projectId,
    projectName: r.projectName,
    projectSlug: r.projectSlug,
    serviceName: r.serviceName,
    containerPort: r.containerPort,
    hostname: r.hostname,
    url: `https://${r.hostname}`,
    status: r.status,
    statusMessage: r.statusMessage,
    cert: r.certStatus,
    certIssuer: r.certIssuer,
    certExpiresAt: iso(r.certExpiresAt),
    certError: r.certError,
    dns: (r.dnsDetail as DnsCheckResult | null) ?? null,
    options: {
      maxBodyMb: r.maxBodyMb,
      readTimeoutSec: r.readTimeoutSec,
      writeTimeoutSec: r.writeTimeoutSec,
      redirectWww: r.redirectWww,
      wwwDnsOk: r.wwwDnsOk,
      basicAuthUser: r.basicAuthUser,
    },
    monitor: {
      checkedAt: iso(r.lastCheckAt),
      httpStatus: r.lastHttpStatus,
      responseMs: r.lastResponseMs,
      error: r.lastCheckError,
      failStreak: r.failStreak,
    },
  };
}

export function domainRows(projectId?: string): Row[] {
  const q = db
    .select({ d: domains, projectName: projects.name, projectSlug: projects.slug, serverId: projects.serverId })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .orderBy(asc(domains.hostname));
  return (projectId ? q.where(eq(domains.projectId, projectId)) : q).all().map((x) => ({ ...x.d, projectName: x.projectName, projectSlug: x.projectSlug, serverId: x.serverId }));
}

export const listDomains = (projectId?: string) => domainRows(projectId).map(toDomainDto);

function rowById(id: string): Row {
  const r = domainRows().find((x) => x.id === id);
  if (!r) throw new HttpError(404, "not_found", "Domain not found");
  return r;
}

export function findDomain(idOrHostname: string): Row | undefined {
  const h = idOrHostname.trim().toLowerCase();
  return domainRows().find((x) => x.id === idOrHostname || x.hostname === h);
}

/** Services and their ports from the compose file (`ports` targets and `expose`). */
export async function composeServices(p: ProjectRow): Promise<ComposeServiceInfo[]> {
  const svcs = await composeConfig(p).catch(() => composeConfig(p, false).catch(() => ({})));
  return Object.entries(svcs).map(([service, s]) => ({
    service,
    ports: [
      ...new Set([
        ...(s.ports ?? []).map((x) => Number(x.target)).filter(Boolean),
        ...(s.expose ?? []).map((x) => Number(String(x).split("/")[0])).filter(Boolean),
      ]),
    ].sort((a, b) => a - b),
  }));
}

async function hashBasicAuth(opts: DomainUpdate | DomainInput) {
  if (opts.basicAuth === undefined) return {};
  if (opts.basicAuth === null) return { basicAuthUser: null, basicAuthHash: null };
  return { basicAuthUser: opts.basicAuth.username, basicAuthHash: await bcrypt.hash(opts.basicAuth.password, 12) };
}

function optionValues(opts: DomainUpdate | DomainInput) {
  const v: Partial<DomainRow> = {};
  if (opts.maxBodyMb !== undefined) v.maxBodyMb = opts.maxBodyMb;
  if (opts.readTimeoutSec !== undefined) v.readTimeoutSec = opts.readTimeoutSec;
  if (opts.writeTimeoutSec !== undefined) v.writeTimeoutSec = opts.writeTimeoutSec;
  if (opts.redirectWww !== undefined) v.redirectWww = opts.redirectWww;
  return v;
}

/** Audit-safe summary of options (never the password or hash). */
const optionMeta = (o: DomainUpdate | DomainInput) => ({
  maxBodyMb: o.maxBodyMb,
  readTimeoutSec: o.readTimeoutSec,
  writeTimeoutSec: o.writeTimeoutSec,
  redirectWww: o.redirectWww,
  basicAuth: o.basicAuth === undefined ? undefined : o.basicAuth === null ? "removed" : `set (${o.basicAuth.username})`,
});

function assertHostnameFree(hostname: string, exceptId?: string) {
  const panel = process.env.PANEL_DOMAIN?.toLowerCase();
  if (hostname === panel || (panel && hostname === `www.${panel}`)) throw new HttpError(409, "exists", "That is the panel’s own domain");
  for (const d of domainRows()) {
    if (d.id === exceptId) continue;
    if (d.hostname === hostname) throw new HttpError(409, "exists", `${hostname} is already used by project ${d.projectName}`);
    if (d.redirectWww && `www.${d.hostname}` === hostname) throw new HttpError(409, "exists", `${hostname} is the www-redirect of ${d.hostname}`);
  }
}

async function assertService(p: ProjectRow, service: string) {
  const svcs = await composeServices(p);
  // Can't read the compose file (not deployed yet)? Accept; the deploy attaches the service later.
  if (svcs.length && !svcs.some((s) => s.service === service)) {
    throw new HttpError(400, "unknown_service", `Service "${service}" is not in the compose file. Services: ${svcs.map((s) => s.service).join(", ")}`);
  }
}

/**
 * Re-check DNS for a domain (and www when redirecting) and move it along pending_dns → active.
 * Returns whether the Caddy config needs a sync.
 */
export async function refreshDomainDns(r: DomainRow): Promise<{ dns: DnsCheckResult; changed: boolean }> {
  // DNS must point to the node the project runs on.
  const expected = await serverIps(nodes.serverIdOf(r.projectId));
  const dns = await checkDns(r.hostname, expected);
  let wwwOk = r.wwwDnsOk;
  if (r.redirectWww) wwwOk = (await checkDns(`www.${r.hostname}`, expected)).ok;
  const patch: Partial<DomainRow> = { dnsCheckedAt: new Date(), dnsOk: dns.ok, dnsDetail: dns as unknown as Record<string, unknown>, wwwDnsOk: wwwOk };
  let changed = wwwOk !== r.wwwDnsOk;
  if (r.status === "pending_dns") {
    if (dns.ok) {
      patch.status = "active";
      patch.statusMessage = "DNS verified — requesting certificate";
      changed = true;
    } else {
      patch.statusMessage = dns.message;
    }
  }
  db.update(domains).set(patch).where(eq(domains.id, r.id)).run();
  return { dns, changed };
}

export async function addDomain(p: ProjectRow, input: unknown, actor: Actor, log?: FastifyBaseLogger) {
  const body = domainSchema.parse(input);
  assertHostnameFree(body.hostname);
  if (body.redirectWww) assertHostnameFree(`www.${body.hostname}`);
  await assertService(p, body.serviceName);
  const id = ulid();
  db.insert(domains)
    .values({
      id,
      projectId: p.id,
      serviceName: body.serviceName,
      containerPort: body.containerPort,
      hostname: body.hostname,
      status: "pending_dns",
      ...optionValues(body),
      ...(await hashBasicAuth(body)),
      updatedAt: new Date(),
    })
    .run();
  await attachServiceToProxy(p.serverId, p.slug, body.serviceName);
  const { dns, changed } = await refreshDomainDns(rowById(id));
  const proxyError = changed ? await syncCaddy(p.serverId, log, true) : null;
  actor("domain.add", { hostname: body.hostname, service: body.serviceName, port: body.containerPort, ...optionMeta(body), dnsOk: dns.ok }, p.id);
  return { domain: toDomainDto(rowById(id)), dns, proxyError };
}

export async function updateDomain(idOrHostname: string, input: unknown, actor: Actor, log?: FastifyBaseLogger) {
  const cur = findDomain(idOrHostname);
  if (!cur) throw new HttpError(404, "not_found", "Domain not found");
  const body = domainUpdateSchema.parse(input);
  const p = db.select().from(projects).where(eq(projects.id, cur.projectId)).get()!;
  if (body.serviceName && body.serviceName !== cur.serviceName) await assertService(p, body.serviceName);
  if (body.redirectWww && !cur.redirectWww) assertHostnameFree(`www.${cur.hostname}`, cur.id);

  const patch: Partial<DomainRow> = { ...optionValues(body), ...(await hashBasicAuth(body)), updatedAt: new Date() };
  if (body.serviceName) patch.serviceName = body.serviceName;
  if (body.containerPort) patch.containerPort = body.containerPort;
  if (body.enabled === false) Object.assign(patch, { status: "disabled", statusMessage: "Disabled" });
  if (body.enabled === true && cur.status === "disabled") Object.assign(patch, { status: "pending_dns", statusMessage: null });
  if (body.redirectWww === false) patch.wwwDnsOk = false;
  db.update(domains).set(patch).where(eq(domains.id, cur.id)).run();

  if (body.serviceName) await attachServiceToProxy(p.serverId, p.slug, body.serviceName);
  const after = rowById(cur.id);
  if (after.status === "pending_dns" || (body.redirectWww && !after.wwwDnsOk)) await refreshDomainDns(after);
  if (after.status === "disabled") resolveAlertsFor(after.hostname);
  const proxyError = await syncCaddy(p.serverId, log, true);
  const { basicAuth: _secret, ...plain } = body;
  actor("domain.update", { hostname: cur.hostname, ...plain, ...optionMeta(body) }, cur.projectId);
  return { domain: toDomainDto(rowById(cur.id)), proxyError };
}

export async function removeDomain(idOrHostname: string, actor: Actor, log?: FastifyBaseLogger) {
  const cur = findDomain(idOrHostname);
  if (!cur) throw new HttpError(404, "not_found", "Domain not found");
  db.delete(domains).where(eq(domains.id, cur.id)).run();
  resolveAlertsFor(cur.hostname);
  const proxyError = await syncCaddy(cur.serverId, log, true);
  actor("domain.remove", { hostname: cur.hostname }, cur.projectId);
  return { removed: cur.hostname, proxyError };
}

/** DNS for any hostname; if it is a configured domain, also advance its state (activate when ready). */
export async function checkHostname(hostnameInput: string, log?: FastifyBaseLogger) {
  const hostname = hostnameSchema.parse(hostnameInput);
  const existing = findDomain(hostname);
  if (!existing) return { dns: await checkDns(hostname), domain: null, activated: false };
  const before = existing.status;
  const { dns, changed } = await refreshDomainDns(existing);
  if (changed) await syncCaddy(existing.serverId, log, true);
  const after = rowById(existing.id);
  return { dns, domain: toDomainDto(after), activated: before === "pending_dns" && after.status === "active" };
}

export async function syncProxy(actor: Actor, log?: FastifyBaseLogger) {
  const error = await syncAllCaddy(log, true);
  actor("proxy.sync", { ok: !error, error });
  return { ok: !error, error };
}
