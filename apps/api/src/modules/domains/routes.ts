import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { getProject } from "../projects/service";
import { serverIps } from "./dns";
import { addDomain, checkHostname, composeServices, findDomain, listDomains, removeDomain, syncProxy, updateDomain, type Actor } from "./service";

const sessionActor =
  (req: FastifyRequest): Actor =>
  (action, meta, projectId) =>
    audit(req, { action, targetType: projectId ? "project" : undefined, targetId: projectId, meta });

export async function domainRoutes(app: FastifyInstance) {
  const ips = async () => {
    const { ipv4, ipv6 } = await serverIps();
    return { publicIp: ipv4, publicIpv6: ipv6 };
  };

  app.get("/domains", async () => ({ panelDomain: process.env.PANEL_DOMAIN ?? null, ...(await ips()), domains: listDomains() }));

  app.get<{ Params: { id: string } }>("/projects/:id/domains", async (req) => {
    const p = getProject(req.params.id);
    return { ...(await ips()), domains: listDomains(p.id) };
  });

  /** Services and their ports (from `ports`/`expose` in the compose file) for the add-domain form. */
  app.get<{ Params: { id: string } }>("/projects/:id/compose-services", async (req) => composeServices(getProject(req.params.id)));

  app.post<{ Params: { id: string } }>("/projects/:id/domains", async (req) => {
    const r = await addDomain(getProject(req.params.id), req.body, sessionActor(req), req.log);
    return { id: r.domain.id, domain: r.domain, dns: r.dns, proxyError: r.proxyError };
  });

  app.patch<{ Params: { domainId: string } }>("/domains/:domainId", async (req) => updateDomain(req.params.domainId, req.body, sessionActor(req), req.log));

  const remove = async (req: FastifyRequest<{ Params: { domainId: string; id?: string } }>) => {
    const d = findDomain(req.params.domainId);
    if (!d || (req.params.id && getProject(req.params.id).id !== d.projectId)) throw new HttpError(404, "not_found", "Domain not found");
    return { ok: true, ...(await removeDomain(d.id, sessionActor(req), req.log)) };
  };
  app.delete<{ Params: { id: string; domainId: string } }>("/projects/:id/domains/:domainId", remove);
  app.delete<{ Params: { domainId: string } }>("/domains/:domainId", remove);

  /** "Check now": re-run DNS (and activate if ready). */
  app.post<{ Params: { domainId: string } }>("/domains/:domainId/check", async (req) => {
    const d = findDomain(req.params.domainId);
    if (!d) throw new HttpError(404, "not_found", "Domain not found");
    return checkHostname(d.hostname, req.log);
  });

  /** DNS check for any hostname (also before adding it). */
  app.post("/dns/check", async (req) => {
    const { hostname } = z.object({ hostname: z.string() }).parse(req.body);
    return checkHostname(hostname, req.log);
  });

  app.post("/domains/sync", async (req) => syncProxy(sessionActor(req), req.log));
}
