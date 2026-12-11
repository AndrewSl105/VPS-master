import type { FastifyInstance, FastifyRequest } from "fastify";
import { acceptHostKeySchema, confirmHostKeySchema, switchTransportSchema, type OnboardingEvent } from "@panel/shared";
import { restartDocker, switchTransport, updateAgent } from "./agent-ops";
import { reprovisionServer } from "./reprovision";
import { audit } from "../../lib/audit";
import { HttpError } from "../../lib/errors";
import { nodes } from "../../nodes/registry";
import { hasSudo } from "../auth/sudo";
import { onboardingJob } from "./onboarding";
import { readSetupLog } from "./setup-log";
import {
  acceptHostKey,
  addServer,
  checkServer,
  confirmHostKey,
  listServers,
  probeServerHostKey,
  rekeyServer,
  removeServer,
  retryOnboarding,
  serverDto,
  updateServer,
  type ServerActor,
} from "./service";

type P = { Params: { serverId: string } };

const sessionActor =
  (req: FastifyRequest): ServerActor =>
  (action, serverId, meta) =>
    audit(req, { action, targetType: "server", targetId: serverId, meta });

function requireSudo(req: FastifyRequest, why: string) {
  if (!req.auth || !hasSudo(req.auth.session.id)) throw new HttpError(403, "sudo_required", why);
}

export async function serverRoutes(app: FastifyInstance) {
  app.get("/servers", async () => listServers());

  app.post("/servers", async (req, reply) => {
    const dto = addServer(req.body, sessionActor(req), req.log);
    return reply.status(201).send(dto);
  });

  app.get<P>("/servers/:serverId", async (req) => serverDto(nodes.server(req.params.serverId)));

  app.patch<P>("/servers/:serverId", async (req) => updateServer(req.params.serverId, req.body, sessionActor(req)));

  app.delete<P>("/servers/:serverId", async (req) => {
    requireSudo(req, "Confirm your password to remove a server");
    return removeServer(req.params.serverId, req.body, sessionActor(req), req.log);
  });

  app.post<P>("/servers/:serverId/check", async (req) => checkServer(req.params.serverId));

  // ── onboarding ──
  app.get<P>("/servers/:serverId/onboarding", async (req) => {
    nodes.server(req.params.serverId);
    return onboardingJob(req.params.serverId)?.snapshot() ?? null;
  });

  /** Setup runs saved on disk (newest first), readable after setup and after a panel restart. */
  app.get<P>("/servers/:serverId/setup-log", async (req) => {
    nodes.server(req.params.serverId); // 404 for an unknown server
    return readSetupLog(req.params.serverId);
  });

  app.post<P>("/servers/:serverId/onboarding/confirm", async (req) => {
    const { fingerprint, accept } = confirmHostKeySchema.parse(req.body);
    confirmHostKey(req.params.serverId, fingerprint, accept, sessionActor(req));
    return { ok: true };
  });

  app.post<P>("/servers/:serverId/onboarding/retry", async (req) => retryOnboarding(req.params.serverId, req.body, sessionActor(req), req.log));

  // ── keys ──
  app.post<P>("/servers/:serverId/rekey", async (req) => {
    requireSudo(req, "Confirm your password to rotate the server key");
    return rekeyServer(req.params.serverId, sessionActor(req));
  });

  app.get<P>("/servers/:serverId/host-key", async (req) => probeServerHostKey(req.params.serverId));

  // ── transport, agent, docker ──
  app.post<P>("/servers/:serverId/transport", async (req) => {
    requireSudo(req, "Confirm your password to change how the panel connects to this server");
    const body = switchTransportSchema.parse(req.body);
    const from = nodes.server(req.params.serverId).transport;
    const r = await switchTransport(req.params.serverId, body.transport, { removeAgent: body.removeAgent });
    if (r.changed) audit(req, { action: "server.transport_change", targetType: "server", targetId: req.params.serverId, meta: { from, to: body.transport, removeAgent: body.removeAgent } });
    return serverDto(nodes.server(req.params.serverId));
  });

  app.post<P>("/servers/:serverId/docker/restart", async (req) => {
    requireSudo(req, "Confirm your password to restart Docker on the server");
    const status = await restartDocker(req.params.serverId);
    audit(req, { action: "server.docker_restart", targetType: "server", targetId: req.params.serverId, meta: { ok: status.ok } });
    return status;
  });

  /** Rebuild a reinstalled server: set it up again and redeploy all its projects. */
  app.post<P>("/servers/:serverId/reprovision", async (req) => {
    requireSudo(req, "Confirm your password to rebuild the server");
    const r = reprovisionServer(req.params.serverId, req.body, req.log);
    audit(req, { action: "server.reprovision", targetType: "server", targetId: req.params.serverId, meta: { via: r.via } });
    return r;
  });

  app.post<P>("/servers/:serverId/agent/update", async (req) => {
    const r = await updateAgent(req.params.serverId);
    audit(req, { action: "server.agent_update", targetType: "server", targetId: req.params.serverId, meta: r });
    return r;
  });

  app.post<P>("/servers/:serverId/host-key/accept", async (req) => {
    requireSudo(req, "Confirm your password to accept a new host key");
    const { fingerprint } = acceptHostKeySchema.parse(req.body);
    return acceptHostKey(req.params.serverId, fingerprint, sessionActor(req));
  });
}

export async function serverWsRoutes(app: FastifyInstance) {
  /** Live onboarding log: backlog, then every step change and output line. */
  app.get<P>("/ws/servers/:serverId/onboarding", { websocket: true }, (socket, req) => {
    const job = onboardingJob(req.params.serverId);
    if (!job) {
      socket.close(4404, "no setup running");
      return;
    }
    const send = (ev: OnboardingEvent) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(ev));
    const off = job.subscribe(send);
    socket.on("close", off);
    for (const ev of job.backlog()) send(ev);
  });
}
