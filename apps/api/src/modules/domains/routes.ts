import dns from "node:dns/promises";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { domainSchema, type ComposeServiceInfo, type DomainDto } from "@panel/shared";
import { db } from "../../db/client";
import { domains, projects } from "../../db/schema";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { ulid } from "../../lib/ids";
import { composeConfig } from "../deploy/compose";
import { getPublicIp } from "../overview/routes";
import { getProject } from "../projects/service";
import { attachServiceToProxy, certStatus, syncCaddy } from "./caddy";

type Row = typeof domains.$inferSelect & { projectName: string; projectSlug: string };

async function toDto(r: Row): Promise<DomainDto> {
  const [cert, resolved, expected] = await Promise.all([
    certStatus(r.hostname),
    dns.resolve4(r.hostname).catch(() => [] as string[]),
    getPublicIp(),
  ]);
  if (cert.status !== r.certStatus && cert.status !== "unknown") {
    db.update(domains).set({ certStatus: cert.status === "issued" ? "issued" : "pending" }).where(eq(domains.id, r.id)).run();
  }
  return {
    id: r.id,
    projectId: r.projectId,
    projectName: r.projectName,
    projectSlug: r.projectSlug,
    serviceName: r.serviceName,
    containerPort: r.containerPort,
    hostname: r.hostname,
    url: `https://${r.hostname}`,
    cert: cert.status,
    certIssuer: cert.issuer,
    certExpiresAt: cert.expiresAt,
    dns: { ok: !!expected && resolved.includes(expected), resolved, expected },
  };
}

function rows(projectId?: string): Row[] {
  const q = db
    .select({ d: domains, projectName: projects.name, projectSlug: projects.slug })
    .from(domains)
    .innerJoin(projects, eq(projects.id, domains.projectId))
    .orderBy(asc(domains.hostname));
  return (projectId ? q.where(eq(domains.projectId, projectId)) : q).all().map((x) => ({ ...x.d, projectName: x.projectName, projectSlug: x.projectSlug }));
}

export async function domainRoutes(app: FastifyInstance) {
  app.get("/domains", async () => ({
    panelDomain: process.env.PANEL_DOMAIN ?? null,
    publicIp: await getPublicIp(),
    domains: await Promise.all(rows().map(toDto)),
  }));

  app.get<{ Params: { id: string } }>("/projects/:id/domains", async (req) => {
    const p = getProject(req.params.id);
    return { publicIp: await getPublicIp(), domains: await Promise.all(rows(p.id).map(toDto)) };
  });

  /** Services and their ports (from `ports`/`expose` in the compose file) for the add-domain form. */
  app.get<{ Params: { id: string } }>("/projects/:id/compose-services", async (req): Promise<ComposeServiceInfo[]> => {
    const p = getProject(req.params.id);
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
  });

  app.post<{ Params: { id: string } }>("/projects/:id/domains", async (req) => {
    const p = getProject(req.params.id);
    const body = domainSchema.parse(req.body);
    if (body.hostname === process.env.PANEL_DOMAIN) throw new HttpError(409, "exists", "That is the panel’s own domain");
    if (db.select().from(domains).where(eq(domains.hostname, body.hostname)).get()) {
      throw new HttpError(409, "exists", "This hostname is already in use");
    }
    const id = ulid();
    db.insert(domains).values({ id, projectId: p.id, ...body }).run();
    await attachServiceToProxy(p.slug, body.serviceName);
    const proxyError = await syncCaddy(req.log, true);
    audit(req, { action: "domain.add", targetType: "project", targetId: p.id, meta: body });
    return { id, proxyError };
  });

  app.delete<{ Params: { id: string; domainId: string } }>("/projects/:id/domains/:domainId", async (req) => {
    const p = getProject(req.params.id);
    const d = db.select().from(domains).where(eq(domains.id, req.params.domainId)).get();
    if (!d || d.projectId !== p.id) throw new HttpError(404, "not_found", "Domain not found");
    db.delete(domains).where(eq(domains.id, d.id)).run();
    const proxyError = await syncCaddy(req.log, true);
    audit(req, { action: "domain.remove", targetType: "project", targetId: p.id, meta: { hostname: d.hostname } });
    return { ok: true, proxyError };
  });

  app.post("/domains/sync", async (req) => ({ error: await syncCaddy(req.log, true) }));
}
